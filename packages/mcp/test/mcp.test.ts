import { expect, test } from "bun:test";
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { z } from "zod";
import {
  defineMcpServer,
  createMcpHttpHandlers,
  MCP_HOST,
  McpDefinitionError,
  McpErrorCode,
  McpModule,
  McpPrompt,
  McpRegistry,
  McpResource,
  McpServer,
  McpSessionTracker,
  McpTestClient,
  McpTool,
  runMcpStdio,
  type McpCallContext,
} from "../index.ts";

@Injectable()
class MathService {
  add(a: number, b: number) {
    return a + b;
  }
}

@Injectable(MathService)
@McpServer({ name: "MathMcp" })
class MathMcpServer {
  constructor(private readonly math: MathService) {}

  @McpTool({
    description: "Add two numbers",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
  })
  add(args: { a: number; b: number }) {
    return { sum: this.math.add(args.a, args.b) };
  }

  @McpResource({ uri: "math://about", mimeType: "text/plain" })
  about() {
    return "Sunx math server";
  }

  @McpResource({ uri: "math://constants/{name}", mimeType: "application/json" })
  constant(params: Record<string, string>) {
    if (params.name === "pi") return { value: 3.14159 };
    return { value: 0 };
  }

  @McpResource({ uri: "orgs://{org}/items/{item}", mimeType: "application/json" })
  orgItem(params: Record<string, string>) {
    return { org: params.org, item: params.item };
  }

  @McpResource({ uri: "bin://raw", mimeType: "application/octet-stream" })
  binary() {
    return { uri: "bin://raw", mimeType: "application/octet-stream", blob: "AQID" };
  }

  @McpPrompt({ description: "Explain a sum", arguments: [{ name: "a", required: true }] })
  explain(args: Record<string, string>) {
    return `Explain why ${args.a} matters.`;
  }
}

test("decorator @McpServer supports DI, Zod validation, URI templates, prompts, and Streamable HTTP", async () => {
  const mathMod = defineModule({
    name: "MathMod",
    providers: [MathService, MathMcpServer],
  });
  const root = defineModule({
    name: "McpRoot",
    imports: [
      mathMod,
      HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
      McpModule.forRoot({
        path: "/mcp",
        serverInfo: { name: "sunx-demo", version: "0.0.4" },
        modules: [mathMod],
      }),
    ],
  });

  await using app = await HttpFactory.create(root, { logger: false });
  await app.bootstrap();

  const client = new McpTestClient(app.get(MCP_HOST));
  const init = await client.initialize();
  expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("sunx-demo");

  const tools = (await client.listTools()).result as { tools: { name: string }[] };
  expect(tools.tools.map((t) => t.name)).toContain("add");

  const ok = await client.callTool("add", { a: 2, b: 3 });
  expect((ok.result as { structuredContent: { sum: number } }).structuredContent).toEqual({
    sum: 5,
  });

  // Resource list vs template list separation
  const resources = (await client.listResources()).result as { resources: { uri: string }[] };
  expect(resources.resources.map((r) => r.uri)).toEqual(["math://about", "bin://raw"]);
  const templates = (await client.listResourceTemplates()).result as {
    resourceTemplates: { uriTemplate: string }[];
  };
  expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual([
    "math://constants/{name}",
    "orgs://{org}/items/{item}",
  ]);

  // Multi-param URL-encoded URI template
  const orgItem = await client.readResource("orgs://acme%20corp/items/hello%2Fworld");
  const orgText = (orgItem.result as { contents: { text: string }[] }).contents[0]?.text;
  expect(JSON.parse(orgText!)).toEqual({ org: "acme corp", item: "hello/world" });

  // Binary blob resource
  const binRes = await client.readResource("bin://raw");
  expect((binRes.result as { contents: { blob: string }[] }).contents[0]?.blob).toBe("AQID");

  const prompt = await client.getPrompt("explain", { a: "42" });
  expect(
    (prompt.result as { messages: { content: { text: string } }[] }).messages[0]?.content.text,
  ).toContain("42");

  // Streamable HTTP POST single + batch
  const httpRes = await app.inject({
    method: "POST",
    path: "/mcp",
    json: [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "add", arguments: { a: 10, b: 5 } },
      },
    ],
  });
  expect(httpRes.status).toBe(200);
  const sessionId = httpRes.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  const batch = (await httpRes.json()) as {
    id: number;
    result: { structuredContent?: { sum: number } };
  }[];
  expect(batch.length).toBe(2);
  expect(batch[1]?.result.structuredContent).toEqual({ sum: 15 });

  // Notification-only POST returns 202
  const notifyRes = await app.inject({
    method: "POST",
    path: "/mcp",
    headers: { "mcp-session-id": sessionId! },
    json: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  expect(notifyRes.status).toBe(202);

  // GET /mcp opens SSE stream with initial endpoint event
  const ac = new AbortController();
  const sseRes = await app.inject({
    method: "GET",
    path: "/mcp",
    headers: { "mcp-session-id": sessionId! },
    signal: ac.signal,
  });
  expect(sseRes.status).toBe(200);
  expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
  expect(sseRes.headers.get("mcp-session-id")).toBe(sessionId);
  const reader = sseRes.body!.getReader();
  const dec = new TextDecoder();
  let sseText = "";
  for (let i = 0; i < 4 && !sseText.includes("event: endpoint"); i++) {
    const next = await reader.read();
    if (next.done) break;
    sseText += dec.decode(next.value, { stream: true });
  }
  expect(sseText).toContain("event: endpoint");
  expect(sseText).toContain(sessionId!);
  ac.abort();
  await reader.cancel();

  // DELETE /mcp closes session cleanly
  const delRes = await app.inject({
    method: "DELETE",
    path: "/mcp",
    headers: { "mcp-session-id": sessionId! },
  });
  expect(delRes.status).toBe(204);

  // McpHttpController routes must carry cross-package OpenAPI exclusion symbol
  const mcpRoutes = app.server.routes.filter((r) => r.path === "/mcp");
  expect(mcpRoutes.length).toBe(3);
  for (const r of mcpRoutes) {
    expect(
      (r.metadata as ReadonlyMap<symbol, unknown>).get(Symbol.for("sunx:openapi:exclude")),
    ).toBe(true);
  }
});

test("JSON-RPC error codes, tool exceptions, duplicate guards, and malformed HTTP payloads", async () => {
  const ErrorServer = defineMcpServer({ name: "ErrMcp" }, (b) => {
    b.tool(
      "boom",
      { inputSchema: z.object({ mode: z.enum(["throw", "ok"]) }) },
      (args: { mode: string }) => {
        if (args.mode === "throw") throw new Error("tool-failure");
        return "ok";
      },
    );
  });

  await using app = await HttpFactory.create(
    defineModule({
      name: "ErrMcpRoot",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        McpModule.forRoot({
          path: "/mcp",
          serverInfo: { name: "err-mcp", version: "0.0.4" },
          servers: [ErrorServer],
        }),
      ],
      providers: [ErrorServer],
    }),
    { logger: false },
  );
  await app.bootstrap();
  const client = new McpTestClient(app.get(MCP_HOST));

  // Malformed JSON over HTTP -> -32700
  const parseErr = await app.inject(
    new Request("http://sunx.local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    }),
  );
  expect(parseErr.status).toBe(400);
  expect(((await parseErr.json()) as { error: { code: number } }).error.code).toBe(
    McpErrorCode.ParseError,
  );

  // Invalid requests -> -32600
  for (const bad of [null, "str", [], { jsonrpc: "1.0", id: 1, method: "ping" }]) {
    const res = await app.inject({ method: "POST", path: "/mcp", json: bad });
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
      McpErrorCode.InvalidRequest,
    );
  }

  // Method & tool not found -> -32601
  expect((await client.request("unknown/method")).error?.code).toBe(McpErrorCode.MethodNotFound);
  expect((await client.callTool("nope")).error?.code).toBe(McpErrorCode.MethodNotFound);

  // Invalid params -> -32602
  expect((await client.request("tools/call", {})).error?.code).toBe(McpErrorCode.InvalidParams);
  expect((await client.request("resources/read", {})).error?.code).toBe(McpErrorCode.InvalidParams);
  expect((await client.readResource("missing://x")).error?.code).toBe(McpErrorCode.InvalidParams);
  expect((await client.request("prompts/get", {})).error?.code).toBe(McpErrorCode.InvalidParams);
  expect((await client.getPrompt("missing")).error?.code).toBe(McpErrorCode.InvalidParams);
  expect((await client.callTool("boom", { mode: "bad" })).error?.code).toBe(
    McpErrorCode.InvalidParams,
  );

  // Tool runtime exception returns isError: true without JSON-RPC error wrapper
  const thrown = await client.callTool("boom", { mode: "throw" });
  expect(thrown.error).toBeUndefined();
  expect((thrown.result as { isError: boolean; content: { text: string }[] }).isError).toBe(true);
  expect((thrown.result as { content: { text: string }[] }).content[0]?.text).toBe("tool-failure");

  // Definition error guards
  const reg = new McpRegistry();
  reg.registerTool({ name: "dup", jsonSchema: { type: "object" }, invoke: () => 1 });
  expect(() =>
    reg.registerTool({ name: "dup", jsonSchema: { type: "object" }, invoke: () => 2 }),
  ).toThrow(McpDefinitionError);
  reg.registerPrompt({ name: "p", get: () => "hi" });
  expect(() => reg.registerPrompt({ name: "p", get: () => "hi2" })).toThrow(McpDefinitionError);
  expect(() => McpResource({ uri: "" })).toThrow(McpDefinitionError);
});

test("per-call ScopeContext is created and disposed on both success and failure", async () => {
  const REQ_TOKEN = Symbol("req-scoped");
  let created = 0;
  let disposed = 0;

  const ScopedServer = defineMcpServer({ name: "ScopedMcp" }, (b) => {
    b.tool("work", {}, async (args: { fail?: boolean }, ctx: McpCallContext) => {
      const resource = await ctx.scope.resolve<{ id: number }>(REQ_TOKEN);
      if (args.fail) throw new Error(`fail-${resource.id}`);
      return { id: resource.id };
    });
  });

  const scopedMod = defineModule({
    name: "ScopedMod",
    providers: [
      {
        provide: REQ_TOKEN,
        scope: "scoped",
        useFactory: () => {
          const id = ++created;
          return {
            id,
            dispose() {
              disposed++;
            },
          };
        },
      },
      ScopedServer,
    ],
    exports: [REQ_TOKEN, ScopedServer],
  });

  const app = createApp(
    defineModule({
      name: "ScopedRoot",
      imports: [
        scopedMod,
        McpModule.forRoot({
          http: false,
          imports: [scopedMod],
          serverInfo: { name: "scope-test", version: "0.0.4" },
          servers: [ScopedServer],
        }),
      ],
    }),
  );
  await app.init();
  try {
    const client = new McpTestClient(app.get(MCP_HOST));
    const r1 = await client.callTool("work", { fail: false });
    expect((r1.result as { structuredContent: { id: number } }).structuredContent.id).toBe(1);
    const r2 = await client.callTool("work", { fail: true });
    expect((r2.result as { isError: boolean }).isError).toBe(true);
    expect(created).toBe(2);
    expect(disposed).toBe(2);
  } finally {
    await app.close();
  }
});

test("Streamable HTTP enforces auth middleware before reaching MCP handlers", async () => {
  const ProtectedServer = defineMcpServer({ name: "ProtectedMcp" }, (b) => {
    b.tool("secret", {}, () => "top-secret");
  });
  const bearerGuard = {
    sync: true as const,
    handle(ctx: { headers: Headers }, next: () => Response | Promise<Response>) {
      if (ctx.headers.get("authorization") !== "Bearer ok") {
        return new Response("unauthorized", { status: 401 });
      }
      return next();
    },
  };

  await using app = await HttpFactory.create(
    defineModule({
      name: "AuthMcpRoot",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        McpModule.forRoot({
          path: "/mcp",
          serverInfo: { name: "auth-mcp", version: "0.0.4" },
          servers: [ProtectedServer],
          middleware: [bearerGuard],
        }),
      ],
      providers: [ProtectedServer],
    }),
    { logger: false },
  );
  await app.bootstrap();

  const unauth = await app.inject({
    method: "POST",
    path: "/mcp",
    json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  expect(unauth.status).toBe(401);

  const auth = await app.inject({
    method: "POST",
    path: "/mcp",
    headers: { authorization: "Bearer ok" },
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "secret" } },
  });
  expect(auth.status).toBe(200);
  expect(
    ((await auth.json()) as { result: { content: { text: string }[] } }).result.content[0]?.text,
  ).toBe("top-secret");
});

test("stdio transport handles split UTF-8 chunks, blank lines, notifications, and error recovery", async () => {
  const EchoServer = defineMcpServer({ name: "EchoMcp" }, (b) => {
    b.tool("echo", { description: "Echo text" }, (args: { text: string }) => args.text);
  });

  const app = createApp(
    defineModule({
      name: "StdioMod",
      providers: [EchoServer],
      imports: [
        McpModule.forRoot({
          http: false,
          serverInfo: { name: "stdio-demo", version: "0.0.4" },
          servers: [EchoServer],
        }),
      ],
    }),
  );
  await app.init();
  try {
    const enc = new TextEncoder();
    const full =
      "\n   \n" +
      "{broken-json\n" +
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
      "\n" +
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "你好-chunked" } },
      });
    const bytes = enc.encode(full);
    const out: string[] = [];
    const input = new ReadableStream<Uint8Array>({
      start(c) {
        // Split every 7 bytes (guaranteed mid-line and mid-UTF-8 multibyte character!)
        for (let i = 0; i < bytes.length; i += 7) {
          c.enqueue(bytes.slice(i, i + 7));
        }
        c.close();
      },
    });
    await runMcpStdio(app.get(MCP_HOST), {
      input,
      write: (line) => {
        out.push(line);
      },
    });
    expect(out.length).toBe(2);
    expect(JSON.parse(out[0]!).error.code).toBe(McpErrorCode.ParseError);
    expect(JSON.parse(out[1]!).id).toBe(7);
    expect(JSON.parse(out[1]!).result.content[0].text).toBe("你好-chunked");
  } finally {
    await app.close();
  }
});

test("H05: MCP sessions enforce maxSessions LRU, lazy sessionTtlMs, unified multi-SSE ownership, shutdown cleanup, and preserve concurrent dedup", async () => {
  let toolExecutions = 0;
  let now = 10_000;

  const SlowServer = defineMcpServer({ name: "H05Server" }, (s) => {
    s.tool(
      "work",
      {
        description: "Async work for dedup test",
        inputSchema: z.object({ tag: z.string() }),
      },
      async ({ tag }) => {
        toolExecutions++;
        await Bun.sleep(15);
        return { tag, execution: toolExecutions };
      },
    );
  });

  // 1. Unit-level McpSessionTracker: maxSessions LRU eviction + lazy TTL + multi-SSE ownership
  const removedIds: string[] = [];
  const tracker = new McpSessionTracker({
    maxSessions: 2,
    sessionTtlMs: 1_000,
    now: () => now,
    onRemove: (id) => removedIds.push(id),
  });

  const makeMockStream = () => {
    let closed = false;
    const listeners: Array<() => void> = [];
    return {
      stream: {
        send: () => true,
        close: () => {
          if (closed) return;
          closed = true;
          for (const fn of [...listeners]) fn();
        },
        onClose: (fn: () => void) => {
          if (closed) {
            fn();
            return () => {};
          }
          listeners.push(fn);
          return () => {
            const i = listeners.indexOf(fn);
            if (i >= 0) listeners.splice(i, 1);
          };
        },
        get closed() {
          return closed;
        },
      },
      isClosed: () => closed,
    };
  };

  tracker.ensure("s1");
  const s1a = makeMockStream();
  const s1b = makeMockStream();
  let s1aCleaned = 0;
  let s1bCleaned = 0;
  tracker.attachStream("s1", s1a.stream as never, () => s1aCleaned++);
  tracker.attachStream("s1", s1b.stream as never, () => s1bCleaned++);
  expect(tracker.get("s1")?.streams.size).toBe(2);

  // Closing one SSE stream detaches only that stream and runs its disconnect cleanup.
  s1a.stream.close();
  expect(s1aCleaned).toBe(1);
  expect(s1b.isClosed()).toBe(false);
  expect(tracker.get("s1")?.streams.size).toBe(1);

  tracker.ensure("s2");
  const s2a = makeMockStream();
  tracker.attachStream("s2", s2a.stream as never);

  // Touch s1 so s2 becomes LRU; adding s3 evicts s2 and closes s2's SSE stream.
  now += 100;
  tracker.ensure("s1");
  tracker.ensure("s3");
  expect(tracker.size()).toBe(2);
  expect(tracker.get("s2")).toBeUndefined();
  expect(s2a.isClosed()).toBe(true);
  expect(removedIds).toContain("s2");

  // Lazy TTL expiration: advance beyond 1000ms -> s1 and s3 expire on next access, closing s1b.
  now += 2_000;
  expect(tracker.get("s1")).toBeUndefined();
  expect(s1b.isClosed()).toBe(true);
  expect(s1bCleaned).toBe(1);
  expect(tracker.size()).toBe(0);

  // 2. Full HTTP integration: multi-SSE on GET /mcp, DELETE closes all SSE streams,
  //    concurrent tools/call dedup preserved, DELETE clears dedup cache, and app.close() cleans up.
  const app = await HttpFactory.create(
    defineModule({
      name: "H05HttpApp",
      providers: [SlowServer],
      imports: [
        HttpModule.forRoot(),
        McpModule.forRoot({
          path: "/mcp",
          serverInfo: { name: "h05-http", version: "0.0.1" },
          maxSessions: 2,
          sessionTtlMs: 60_000,
          servers: [SlowServer],
        }),
      ],
    }),
    { logger: false },
  );
  await app.bootstrap();
  try {
    // Concurrent tools/call dedup on same session + id executes tool once
    const rpc = {
      jsonrpc: "2.0",
      id: "dedup-1",
      method: "tools/call",
      params: { name: "work", arguments: { tag: "alpha" } },
    };
    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        path: "/mcp",
        headers: { "mcp-session-id": "sess-dedup" },
        json: rpc,
      }),
      app.inject({
        method: "POST",
        path: "/mcp",
        headers: { "mcp-session-id": "sess-dedup" },
        json: rpc,
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(toolExecutions).toBe(1);
    const body1 = (await r1.json()) as { result: unknown };
    const body2 = (await r2.json()) as { result: unknown };
    expect(body1.result).toEqual(body2.result);

    // Attach 2 SSE streams to sess-dedup
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const sse1 = await app.inject(
      new Request("http://localhost/mcp", {
        method: "GET",
        headers: { "mcp-session-id": "sess-dedup" },
        signal: ac1.signal,
      }),
    );
    const sse2 = await app.inject(
      new Request("http://localhost/mcp", {
        method: "GET",
        headers: { "mcp-session-id": "sess-dedup" },
        signal: ac2.signal,
      }),
    );
    expect(sse1.status).toBe(200);
    expect(sse2.status).toBe(200);

    // Abort SSE 1 -> SSE 1 ends; SSE 2 stays open until DELETE /mcp
    const reader1 = sse1.body!.getReader();
    const reader2 = sse2.body!.getReader();
    // Drain initial comment + endpoint event from both streams
    expect((await reader1.read()).done).toBe(false);
    expect((await reader1.read()).done).toBe(false);
    expect((await reader2.read()).done).toBe(false);
    expect((await reader2.read()).done).toBe(false);

    ac1.abort();
    expect((await reader1.read()).done).toBe(true);

    // DELETE /mcp must close SSE 2 AND clear dedup cache for sess-dedup
    const delRes = await app.inject({
      method: "DELETE",
      path: "/mcp",
      headers: { "mcp-session-id": "sess-dedup" },
    });
    expect(delRes.status).toBe(204);
    expect((await reader2.read()).done).toBe(true);

    // After DELETE, same id executes again (dedup cache was cleared)
    const r3 = await app.inject({
      method: "POST",
      path: "/mcp",
      headers: { "mcp-session-id": "sess-dedup" },
      json: rpc,
    });
    expect(r3.status).toBe(200);
    expect(toolExecutions).toBe(2);

    // Open a fresh SSE stream and verify app.close() closes it cleanly
    const sseShutdown = await app.inject({
      method: "GET",
      path: "/mcp",
      headers: { "mcp-session-id": "sess-shutdown" },
    });
    const shutdownReader = sseShutdown.body!.getReader();
    expect((await shutdownReader.read()).done).toBe(false);
    expect((await shutdownReader.read()).done).toBe(false);
    await app.close();
    expect((await shutdownReader.read()).done).toBe(true);
  } finally {
    await app.close();
  }

  // Option validation
  expect(() => new McpSessionTracker({ maxSessions: 0 })).toThrow(McpDefinitionError);
  expect(() => new McpSessionTracker({ sessionTtlMs: -1 })).toThrow(McpDefinitionError);
  expect(typeof createMcpHttpHandlers).toBe("function");

  // Blank sessionId in attachStream must use the ensured UUID record.id instead of crashing
  const blankTracker = new McpSessionTracker();
  const blankStream = makeMockStream();
  blankTracker.attachStream("   ", blankStream.stream as never);
  expect(blankTracker.size()).toBe(1);
  blankTracker.close();
  expect(blankStream.isClosed()).toBe(true);
});

test("H05 review: binds in-flight & completed dedup to session record lifecycle so late completions never pollute replacement sessions", async () => {
  let now = 1_000;
  let calls = 0;
  const gates: Array<ReturnType<typeof Promise.withResolvers<string>>> = [];

  const GatedServer = defineMcpServer({ name: "GatedDedupServer" }, (s) => {
    s.tool(
      "gated",
      {
        description: "Gated async tool",
        inputSchema: z.object({ tag: z.string() }),
      },
      async ({ tag }) => {
        const callIndex = ++calls;
        const gate = Promise.withResolvers<string>();
        gates.push(gate);
        const value = await gate.promise;
        return { callIndex, tag, value };
      },
    );
  });

  const app = createApp(
    defineModule({
      name: "H05DedupLifecycleMod",
      providers: [GatedServer],
      imports: [
        McpModule.forRoot({
          http: false,
          serverInfo: { name: "gated-dedup", version: "0.0.1" },
          servers: [GatedServer],
        }),
      ],
    }),
  );
  await app.init();
  try {
    const handlers = createMcpHttpHandlers(app.get(MCP_HOST), {
      maxSessions: 2,
      sessionTtlMs: 1_000,
      now: () => now,
    });

    const makeCtx = (sessionId: string, body?: unknown) => {
      const headers = new Headers({ "mcp-session-id": sessionId });
      const request = new Request("http://localhost/mcp", {
        method: body === undefined ? "DELETE" : "POST",
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        request,
        headers,
        signal: request.signal,
        onAbort: () => () => {},
      } as never;
    };

    const rpc = {
      jsonrpc: "2.0",
      id: "same-id",
      method: "tools/call",
      params: { name: "gated", arguments: { tag: "v" } },
    };

    // 1. Normal lifecycle: concurrent calls within same session coalesce, and completed result replays.
    const p1a = handlers.post(makeCtx("s-normal", rpc));
    const p1b = handlers.post(makeCtx("s-normal", rpc));
    await Bun.sleep(5);
    expect(calls).toBe(1);
    gates[0]!.resolve("first-live");
    const [r1a, r1b] = await Promise.all([p1a, p1b]);
    const j1a = (await r1a.json()) as { result: { content: Array<{ text: string }> } };
    const j1b = (await r1b.json()) as { result: { content: Array<{ text: string }> } };
    expect(j1a.result).toEqual(j1b.result);
    expect(j1a.result.content[0]!.text).toContain("first-live");

    // Replay from completed cache without calling tool again
    const r1c = await handlers.post(makeCtx("s-normal", rpc));
    expect(calls).toBe(1);
    const j1c = (await r1c.json()) as { result: { content: Array<{ text: string }> } };
    expect(j1c.result).toEqual(j1a.result);

    // 2. DELETE while in-flight: replacement session with SAME sessionId does NOT coalesce onto old task,
    //    and old task finishing late MUST NOT overwrite replacement session's completed cache!
    const oldP = handlers.post(makeCtx("s-reused", rpc));
    await Bun.sleep(5);
    expect(calls).toBe(2);
    const oldGate = gates[1]!;

    // Delete s-reused while call #2 is still in-flight
    handlers.del(makeCtx("s-reused"));

    // New call on SAME sessionId + SAME id creates a fresh record and runs call #3 (does not await oldP!)
    const newP = handlers.post(makeCtx("s-reused", rpc));
    await Bun.sleep(5);
    expect(calls).toBe(3);
    const newGate = gates[2]!;

    // Resolve OLD task first (late completion after replacement session exists)
    oldGate.resolve("stale-old-result");
    const oldRes = (await (await oldP).json()) as { result: { content: Array<{ text: string }> } };
    expect(oldRes.result.content[0]!.text).toContain("stale-old-result");

    // Now resolve NEW task and verify subsequent replay returns NEW result, never stale-old-result!
    newGate.resolve("fresh-new-result");
    const newRes = (await (await newP).json()) as { result: { content: Array<{ text: string }> } };
    expect(newRes.result.content[0]!.text).toContain("fresh-new-result");

    const replayNew = (await (await handlers.post(makeCtx("s-reused", rpc))).json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(calls).toBe(3);
    expect(replayNew.result.content[0]!.text).toContain("fresh-new-result");

    // 3. TTL expiration while in-flight: late completion MUST NOT populate replacement record
    const expOldP = handlers.post(makeCtx("s-exp", rpc));
    await Bun.sleep(5);
    expect(calls).toBe(4);
    const expOldGate = gates[3]!;

    now += 2_000; // expires s-exp on next ensure()
    // Ensure replacement session "s-exp" exists BEFORE old task finishes
    const expRec = handlers.sessions.ensure("s-exp");
    expect(expRec.id).toBe("s-exp");

    // Old task finishes late
    expOldGate.resolve("expired-stale");
    await expOldP;

    // A fresh call on replacement s-exp MUST execute (call #5), NOT replay "expired-stale"!
    const expNewP = handlers.post(makeCtx("s-exp", rpc));
    await Bun.sleep(5);
    expect(calls).toBe(5);
    gates[4]!.resolve("post-expiry-fresh");
    const expNewRes = (await (await expNewP).json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(expNewRes.result.content[0]!.text).toContain("post-expiry-fresh");

    handlers.close();
  } finally {
    await app.close();
  }
});
