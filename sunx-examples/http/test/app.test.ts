import { expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";
import { createHttpClient } from "@sunxjs/http/client";
import { MemoryWebSocketPubSub } from "@sunxjs/http/pubsub";
import { createDemoHttpModule, ordersContract } from "../src/index.ts";

test("http covers static routes, TypeBox validation+strip, cookies/session, SSE, WS pubsub, and typed client", async () => {
  const bus = new MemoryWebSocketPubSub();
  await using app = await HttpFactory.create(createDemoHttpModule(bus).mod, { logger: false });
  const srv = await app.listen(0);

  const client = createHttpClient(ordersContract, { baseUrl: srv.url! });
  expect((await client.healthz()).data).toEqual({ ok: true });

  const created = await client.createOrder({ body: { item: "Keyboard", qty: 3 } });
  expect(created.status).toBe(201);
  // `extra` must be stripped by TypeBox response schema JIT serializer
  expect(created.data).toEqual({ id: "o-2", item: "Keyboard", qty: 3 });

  const found = await client.getOrder({ params: { id: "o-2" } });
  expect(found.data.item).toBe("Keyboard");

  // Session + cookies round-trip
  const loginRes = await app.inject({ method: "POST", path: "/session/login" });
  const setCookies = loginRes.headers.getSetCookie();
  expect(setCookies.length).toBeGreaterThanOrEqual(2);
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
  const me = await (
    await app.inject({ path: "/session/me", headers: { cookie: cookieHeader } })
  ).json();
  expect(me).toEqual({ user: "alice", theme: "dark" });

  // SSE stream
  const ac = new AbortController();
  const sseRes = await app.inject({ path: "/events", signal: ac.signal });
  const reader = sseRes.body!.getReader();
  let sseText = "";
  for (let i = 0; i < 4 && !sseText.includes("event: ready"); i++) {
    sseText += new TextDecoder().decode((await reader.read()).value);
  }
  expect(sseText).toContain("event: ready");
  ac.abort();
  await reader.cancel();

  // Route inspection tiers
  const tiers = new Map(app.server.inspectRoutes().map((r) => [r.path, r.tier]));
  expect(tiers.get("/healthz")).toBe("static");

  // Live WS broadcast
  const ws = new globalThis.WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = rej;
  });
  const got: string[] = [];
  ws.onmessage = (e) => got.push(String(e.data));
  await app.server.publishAll("alerts", "order-created");
  await Bun.sleep(30);
  expect(got).toEqual(["order-created"]);
  ws.close();
  bus.close();
});
