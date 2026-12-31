import { expect, test } from "bun:test";
import {
  createGatewayRpcClient,
  createMultiProtocolGateway,
  decodeMsgpack,
  GATEWAY_WEBHOOK_SECRET,
  signWebhookPayload,
} from "../src/index.ts";

test("multi-protocol gateway serves REST, GraphQL, RPC, MCP, OpenAPI, DevTools, SSE, WS, Msgpack, Compress, Webhook, and Proxy on one server", async () => {
  // Tiny upstream server to verify reverse proxy end-to-end
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      return Response.json({ upstreamPath: new URL(req.url).pathname });
    },
  });

  await using app = await createMultiProtocolGateway(`http://127.0.0.1:${upstream.port}`);
  try {
    const srv = await app.listen(0);
    const base = srv.url!.replace(/\/$/, "");

    // 1. REST JSON + gzip compression (response > 256B)
    const restGzip = await fetch(`${base}/api/notes`, {
      headers: { "accept-encoding": "gzip" },
    });
    expect(restGzip.status).toBe(200);
    const restJson = (await restGzip.json()) as { items: { id: string; text: string }[] };
    expect(restJson.items.length).toBe(1);

    // 2. REST MessagePack negotiation
    const restMp = await fetch(`${base}/api/notes`, {
      headers: { accept: "application/msgpack", "accept-encoding": "identity" },
    });
    expect(restMp.status).toBe(200);
    expect(restMp.headers.get("content-type")).toBe("application/msgpack");
    const decoded = decodeMsgpack(new Uint8Array(await restMp.arrayBuffer())) as {
      items: { id: string; text: string }[];
    };
    expect(decoded.items[0]?.text).toBe("Hello Sunx Gateway");

    // 3. GraphQL mutation writes into SharedNoteStore
    const gqlRes = await fetch(`${base}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: 'mutation { addNote(text: "From GraphQL") { id text } }',
      }),
    });
    expect(gqlRes.status).toBe(200);
    const gqlBody = (await gqlRes.json()) as { data: { addNote: { id: string; text: string } } };
    expect(gqlBody.data.addNote).toEqual({ id: "2", text: "From GraphQL" });

    // 4. MCP tool sees GraphQL's write and adds a 3rd note to SharedNoteStore!
    const mcpInit = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_note", arguments: { text: "From MCP" } },
      }),
    });
    expect(mcpInit.status).toBe(200);
    const mcpJson = (await mcpInit.json()) as { result: { content: { text: string }[] } };
    expect(mcpJson.result.content[0]?.text).toContain("From MCP");

    // Verify REST sees all 3 shared notes (initial + GraphQL + MCP)
    const restAll = (await (await fetch(`${base}/api/notes`)).json()) as {
      items: { id: string; text: string }[];
    };
    expect(restAll.items.map((x) => x.text)).toEqual([
      "Hello Sunx Gateway",
      "From GraphQL",
      "From MCP",
    ]);

    // 5. RPC Unary + Streaming on /rpc
    const rpcClient = createGatewayRpcClient(`${base}/rpc`);
    expect(await rpcClient.version.query()).toEqual({ protocol: "sunx-rpc", ok: true });
    const seqs: number[] = [];
    for await (const chunk of rpcClient.ticks.stream({ count: 3 })) {
      seqs.push(chunk.seq);
    }
    expect(seqs).toEqual([1, 2, 3]);

    // 6. Webhook HMAC verification (scoped to /hooks/inbound without breaking GraphQL/MCP bodies)
    const raw = JSON.stringify({ kind: "payment.succeeded" });
    const signed = signWebhookPayload({
      secret: GATEWAY_WEBHOOK_SECRET,
      preset: "stripe",
      payload: raw,
    });
    const whRes = await fetch(`${base}/hooks/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signed.headers },
      body: raw,
    });
    expect(whRes.status).toBe(201);
    expect(await whRes.json()).toEqual({ verified: true, body: { kind: "payment.succeeded" } });

    // 7. Reverse proxy forwards /upstream/ping -> upstream /ping
    const proxied = await fetch(`${base}/upstream/ping`);
    expect(proxied.status).toBe(200);
    expect(await proxied.json()).toEqual({ upstreamPath: "/ping" });

    // 8. OpenAPI JSON & DevTools HTML/API coexist cleanly (internal /__sunx & /mcp excluded in 0.0.6)
    const oapi = await fetch(`${base}/openapi.json`);
    expect(oapi.status).toBe(200);
    const oapiDoc = (await oapi.json()) as { paths: Record<string, unknown> };
    expect(oapiDoc.paths["/api/notes"]).toBeDefined();
    expect(Object.keys(oapiDoc.paths).some((p) => p.startsWith("/__sunx"))).toBe(false);
    expect(Object.keys(oapiDoc.paths).some((p) => p.startsWith("/mcp"))).toBe(false);

    const devtools = await fetch(`${base}/__sunx`);
    expect(devtools.status).toBe(200);
    expect(await devtools.text()).toContain("Sunx");

    // 9. SSE stream (must not be corrupted by compress middleware)
    const sse = await fetch(`${base}/events`);
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(await sse.text()).toContain("multi-protocol");

    // 10. WebSocket echo round-trip
    const wsUrl = base.replace(/^http/, "ws") + "/ws/echo";
    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => ws.send("ping-gw");
      ws.onmessage = (ev) => {
        ws.close();
        resolve(String(ev.data));
      };
      ws.onerror = (err) => reject(err);
    });
    expect(reply).toBe("echo:ping-gw");
  } finally {
    upstream.stop(true);
  }
});
