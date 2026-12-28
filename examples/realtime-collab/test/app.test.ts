import { expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";
import { MemoryWebSocketPubSub } from "@sunxjs/http/pubsub";
import { createRealtimeModule } from "../src/app.module.ts";

test("realtime-collab supports cross-node WS pubsub, echo, SSE events, and session cookies", async () => {
  const bus = new MemoryWebSocketPubSub();
  await using n1 = await HttpFactory.create(createRealtimeModule(bus).module, { logger: false });
  await using n2 = await HttpFactory.create(createRealtimeModule(bus).module, { logger: false });
  const s1 = await n1.listen(0);
  const s2 = await n2.listen(0);

  // Session cookie flow
  const sessRes = await n1.inject({ method: "POST", path: "/api/session" });
  expect(sessRes.status).toBe(201);
  expect(sessRes.headers.get("set-cookie")).toBeTruthy();

  // SSE live feed
  const ac = new AbortController();
  const sseRes = await n1.inject({ method: "GET", path: "/api/events", signal: ac.signal });
  expect(sseRes.status).toBe(200);
  const reader = sseRes.body!.getReader();
  const dec = new TextDecoder();
  let chunk = "";
  for (let i = 0; i < 4 && !chunk.includes("event: connected"); i++) {
    const next = await reader.read();
    if (next.done) break;
    chunk += dec.decode(next.value, { stream: true });
  }
  expect(chunk).toContain("event: connected");
  ac.abort();
  await reader.cancel();

  // WS cross-node pubsub + direct message echo
  const ws1 = new globalThis.WebSocket(`ws://127.0.0.1:${s1.port}/collab`);
  const ws2 = new globalThis.WebSocket(`ws://127.0.0.1:${s2.port}/collab`);
  try {
    await Promise.all([
      new Promise<void>((res, rej) => {
        ws1.onopen = () => res();
        ws1.onerror = rej;
      }),
      new Promise<void>((res, rej) => {
        ws2.onopen = () => res();
        ws2.onerror = rej;
      }),
    ]);

    const got1: string[] = [];
    const got2: string[] = [];
    ws1.onmessage = (e) => got1.push(String(e.data));
    ws2.onmessage = (e) => got2.push(String(e.data));

    await n1.server.publishAll("room:default", "doc-updated");
    ws1.send("ping-echo");
    await Bun.sleep(40);
    expect(got2).toEqual(["doc-updated"]);
    expect(got1).toContain("ping-echo");
  } finally {
    ws1.close();
    ws2.close();
    bus.close();
  }
});
