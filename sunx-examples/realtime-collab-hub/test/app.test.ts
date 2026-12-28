import { describe, expect, test } from "bun:test";
import { createRealtimeCollabHub } from "../src/index.ts";

function extractCookie(res: Response, name: string): string {
  const cookies = res.headers.getSetCookie?.() ?? [];
  for (const raw of cookies) {
    const pair = raw.split(";", 1)[0] ?? "";
    if (pair.startsWith(`${name}=`)) return pair;
  }
  throw new Error(`Cookie "${name}" not found in Set-Cookie`);
}

describe("realtime-collab-hub (WS rooms, SSE abort, Session+CSRF, Multipart+Storage, Cache+ETag, Drain)", () => {
  test("verifies session rotation, CSRF blocking, multipart upload to LocalStorage, static dotfile guard, httpCache+ETag, and BasicAuth ops", async () => {
    const hub = await createRealtimeCollabHub();
    try {
      await hub.app.bootstrap();

      // 1. CSRF blocks cross-origin POST on /api/*
      const csrfBlocked = await hub.app.inject({
        method: "POST",
        path: "/api/session/login",
        headers: { origin: "https://evil.attacker" },
        json: { username: "mallory" },
      });
      expect(csrfBlocked.status).toBe(403);

      // 2. Trusted-origin login rotates session & sets signed cookie
      const loginRes = await hub.app.inject({
        method: "POST",
        path: "/api/session/login",
        headers: { origin: "https://collab.sunx.dev" },
        json: { username: "alice" },
      });
      expect(loginRes.status).toBe(201);
      const sidCookie = extractCookie(loginRes, "hub_sid");

      const meRes = await hub.app.inject({
        method: "GET",
        path: "/api/session/me",
        headers: { cookie: sidCookie },
      });
      expect(meRes.status).toBe(200);
      expect(((await meRes.json()) as { username: string }).username).toBe("alice");

      // Tampered session cookie must NOT restore alice's session
      const tamperedMe = await hub.app.inject({
        method: "GET",
        path: "/api/session/me",
        headers: { cookie: `${sidCookie}tampered` },
      });
      expect(((await tamperedMe.json()) as { username: string | null }).username).toBeNull();

      // Logout destroys session
      const logoutRes = await hub.app.inject({
        method: "POST",
        path: "/api/session/logout",
        headers: { origin: "https://collab.sunx.dev", cookie: sidCookie },
      });
      expect(logoutRes.status).toBe(201);
      const afterLogout = await hub.app.inject({
        method: "GET",
        path: "/api/session/me",
        headers: { cookie: sidCookie },
      });
      expect(((await afterLogout.json()) as { username: string | null }).username).toBeNull();

      // 3. Multipart upload -> LocalStorageDriver -> download -> delete
      const form = new FormData();
      form.append(
        "file",
        new File(["hello-sunx-binary-payload"], "spec.txt", { type: "text/plain" }),
      );
      const uploadRes = await hub.app.inject(
        new Request("http://local/api/files", {
          method: "POST",
          headers: { origin: "https://collab.sunx.dev" },
          body: form,
        }),
      );
      expect(uploadRes.status).toBe(201);
      expect(((await uploadRes.json()) as { size: number }).size).toBe(25);

      const dlRes = await hub.app.inject("/api/files/spec.txt");
      expect(dlRes.status).toBe(200);
      expect(await dlRes.text()).toBe("hello-sunx-binary-payload");

      const delRes = await hub.app.inject({
        method: "DELETE",
        path: "/api/files/spec.txt",
        headers: { origin: "https://collab.sunx.dev" },
      });
      expect(delRes.status).toBe(200);
      expect((await hub.app.inject("/api/files/spec.txt")).status).toBe(404);

      // 4. Static asset serving + dotfile / path-traversal protection
      const assetRes = await hub.app.inject("/assets/banner.txt");
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toBe("Sunx Collab Hub v1");
      expect((await hub.app.inject("/assets/../.env")).status).toBe(404);
      expect((await hub.app.inject("/assets/%2e%2e/package.json")).status).toBe(404);

      // 5. httpCache + ETag on /api/catalog
      const cat1 = await hub.app.inject("/api/catalog");
      expect(cat1.status).toBe(200);
      expect(hub.metrics.catalogHits).toBe(1);
      const tag = cat1.headers.get("etag");
      expect(tag).toBeTruthy();

      const cat2 = await hub.app.inject("/api/catalog");
      expect(cat2.status).toBe(200);
      expect(hub.metrics.catalogHits).toBe(1); // served from httpCache

      const cat304 = await hub.app.inject({
        method: "GET",
        path: "/api/catalog",
        headers: { "if-none-match": tag! },
      });
      expect(cat304.status).toBe(304);

      // 6. BasicAuth on /ops/stats
      const unauthOps = await hub.app.inject("/ops/stats");
      expect(unauthOps.status).toBe(401);
      expect(unauthOps.headers.get("www-authenticate")).toContain('Basic realm="Ops"');

      const creds = Buffer.from("ops:ops-pass-2026").toString("base64");
      const authOps = await hub.app.inject({
        method: "GET",
        path: "/ops/stats",
        headers: { authorization: `Basic ${creds}` },
      });
      expect(authOps.status).toBe(200);
      expect(((await authOps.json()) as { operator: string }).operator).toBe("ops");

      // 7. Health & readiness checks toggle cleanly (default paths: /livez and /readyz)
      expect((await hub.app.inject("/livez")).status).toBe(200);
      expect((await hub.app.inject("/readyz")).status).toBe(200);
      hub.setReady(false);
      expect((await hub.app.inject("/readyz")).status).toBe(503);
      hub.setReady(true);
    } finally {
      await hub.app.close();
      hub.cleanup();
    }
  });

  test("verifies live multi-room WebSocket isolation, SSE streaming + abort cleanup, and graceful drain", async () => {
    const hub = await createRealtimeCollabHub();
    const srv = await hub.app.listen(0);
    const httpBase = srv.url!.replace(/\/$/, "");
    const wsBase = httpBase.replace(/^http/, "ws");

    try {
      // 1. Multi-room WebSocket isolation (2 clients in alpha, 1 client in beta)
      const connectWs = (room: string) =>
        new Promise<{ ws: WebSocket; msgs: string[] }>((resolve, reject) => {
          const msgs: string[] = [];
          const ws = new WebSocket(`${wsBase}/ws/rooms?room=${encodeURIComponent(room)}`);
          ws.addEventListener("message", (ev) => {
            msgs.push(String(ev.data));
            if (msgs.length === 1) resolve({ ws, msgs });
          });
          ws.addEventListener("error", (err) => reject(err));
        });

      const a1 = await connectWs("alpha");
      const a2 = await connectWs("alpha");
      const b1 = await connectWs("beta");

      expect(JSON.parse(a1.msgs[0]!)).toEqual({ type: "joined", room: "alpha" });
      expect(JSON.parse(b1.msgs[0]!)).toEqual({ type: "joined", room: "beta" });

      // Client a1 sends to alpha -> a2 receives, b1 does NOT receive
      a1.ws.send("hello-alpha");
      await Bun.sleep(40);
      expect(a2.msgs.some((m) => m.includes("hello-alpha"))).toBe(true);
      expect(b1.msgs.some((m) => m.includes("hello-alpha"))).toBe(false);

      // Server-side PubSub broadcast to beta reaches b1 only
      hub.pubsub.publish({
        origin: "external-node",
        topic: "room:beta",
        payload: JSON.stringify({ type: "system", text: "beta-alert" }),
      });
      await Bun.sleep(40);
      expect(b1.msgs.some((m) => m.includes("beta-alert"))).toBe(true);
      expect(a2.msgs.some((m) => m.includes("beta-alert"))).toBe(false);

      a1.ws.close();
      a2.ws.close();
      b1.ws.close();
      await Bun.sleep(30);
      expect(hub.metrics.wsConnections).toBe(3);

      // 2. Live SSE streaming + backpressure drop + client abort cleanup
      const ac = new AbortController();
      const sseRes = await fetch(`${httpBase}/api/feed`, {
        headers: { "last-event-id": "evt-0" },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();

      // Read initial connected event
      const firstChunk = await reader.read();
      const firstText = dec.decode(firstChunk.value);
      expect(firstText).toContain("event: connected");
      expect(firstText).toContain("evt-0");

      // Push live event
      hub.broadcastFeed("update", { doc: "doc-1", rev: 2 });
      const secondChunk = await reader.read();
      expect(dec.decode(secondChunk.value)).toContain('"rev":2');

      // Client aborts -> server onAbort cleans up stream
      ac.abort();
      await reader.cancel().catch(() => {});
      await Bun.sleep(40);
      expect(hub.metrics.sseAborts).toBeGreaterThanOrEqual(1);
      expect(hub.activeSseStreams.size).toBe(0);

      // 3. Graceful drain: in-flight slow request finishes 200 while new requests during drain get 503
      const inFlight = fetch(`${httpBase}/api/slow?ms=150`);
      await Bun.sleep(25);
      const closing = hub.app.close();
      await Bun.sleep(15);

      const duringDrain = await fetch(`${httpBase}/api/catalog`);
      expect(duringDrain.status).toBe(503);
      const liveDuringDrain = await fetch(`${httpBase}/livez`);
      expect(liveDuringDrain.status).toBe(200);

      const inFlightRes = await inFlight;
      expect(inFlightRes.status).toBe(200);
      expect(((await inFlightRes.json()) as { completed: boolean }).completed).toBe(true);
      await closing;
    } finally {
      await hub.app.close().catch(() => {});
      hub.cleanup();
    }
  });
});
