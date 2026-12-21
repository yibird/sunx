import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { Type } from "@sinclair/typebox";
import {
  Controller,
  csrf,
  Get,
  HttpFactory,
  HttpModule,
  HttpServer,
  OnClose,
  OnMessage,
  OnOpen,
  Post,
  rateLimit,
  SseStream,
  WebSocket,
  type HttpContext,
  type HttpMiddleware,
  type Input,
  type SocketContext,
} from "../index.ts";
import { CookieJar } from "../src/cookies.ts";
import { discoverGateway } from "../src/realtime.ts";
import { RequestTracker } from "../src/server.ts";
import { typebox } from "../src/validation/typebox.ts";
import { validateRouteInput } from "../src/validation.ts";
import { closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

test("RequestTracker unlinks cancelled coarse wheel slots immediately and ignores identical-callback cross-cancels", () => {
  let now = 0;
  const tracker = new RequestTracker(() => now);
  let fires = 0;
  const shared = () => {
    fires++;
  };
  const c1 = tracker.scheduleTimeout(2_000, shared);
  const c2 = tracker.scheduleTimeout(2_000, shared);
  const c3 = tracker.scheduleTimeout(2_000, shared);
  // Cancel middle, head, and repeat-cancel without touching c2
  c1();
  c1();
  c3();
  now = 2_500;
  tracker.tick();
  expect(fires).toBe(1);
  c2();
  now = 5_000;
  tracker.tick();
  expect(fires).toBe(1);
  tracker.clear();
});

test("RequestTracker timeout defers scope disposal and activeRequests decrement until handler settles", async () => {
  let scopeDisposed = false;
  let releaseHandler!: () => void;
  const gate = new Promise<void>((r) => {
    releaseHandler = r;
  });

  class ScopedResource {
    static inject = [] as const;
    dispose() {
      scopeDisposed = true;
    }
  }

  @Controller("/timeout-defer")
  class SlowController {
    @Get("/slow")
    async slow(ctx: HttpContext) {
      await ctx.scope.resolve(ScopedResource);
      await gate;
      // Scope must still be usable after timeout fired before work settled
      const again = await ctx.scope.resolve(ScopedResource);
      return { ok: again !== undefined };
    }
  }
  localMetadata(SlowController);
  const feature = defineModule({
    name: "TimeoutDefer",
    providers: [
      { provide: ScopedResource, useClass: ScopedResource, scope: "scoped" },
      SlowController,
    ],
  });
  const app = await HttpFactory.create(
    defineModule({
      name: "TimeoutDeferRoot",
      imports: [feature, HttpModule.forRoot({ timeout: 25, controllers: [SlowController] })],
    }),
  );
  const server = app.get(HttpServer);
  const res = await server.fetch("/timeout-defer/slow");
  expect(res.status).toBe(504);
  expect(scopeDisposed).toBe(false);
  expect(server.activeRequests).toBe(1);

  releaseHandler();
  // Wait for deferred work + disposal to settle
  const deadline = Date.now() + 1_000;
  while (server.activeRequests > 0 && Date.now() < deadline) await Bun.sleep(5);
  expect(server.activeRequests).toBe(0);
  expect(scopeDisposed).toBe(true);
  await app.close();
});

test("MemoryRateLimitStore refreshes LRU order on hit and evicts least-recently-used key instead of global 429", async () => {
  @Controller("/rl")
  class RlController {
    @Get("/ping")
    ping() {
      return { ok: true };
    }
  }
  localMetadata(RlController);
  const feature = defineModule({ name: "RlLru", providers: [RlController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "RlRoot",
      imports: [
        feature,
        HttpModule.forRoot({
          controllers: [RlController],
          middleware: [rateLimit({ limit: 2, windowMs: 60_000, maxEntries: 2 })],
        }),
      ],
    }),
  );
  // Insert A, B
  expect((await app.inject({ path: "/rl/ping", remoteAddress: "10.0.0.1" })).status).toBe(200);
  expect((await app.inject({ path: "/rl/ping", remoteAddress: "10.0.0.2" })).status).toBe(200);
  // Touch A so B becomes oldest LRU
  expect((await app.inject({ path: "/rl/ping", remoteAddress: "10.0.0.1" })).status).toBe(200);
  // Insert C -> evicts B, NOT A, and returns 200 (no global lockout)
  expect((await app.inject({ path: "/rl/ping", remoteAddress: "10.0.0.3" })).status).toBe(200);
  // A still has count=2 -> next call is 429
  expect((await app.inject({ path: "/rl/ping", remoteAddress: "10.0.0.1" })).status).toBe(429);
  // B was evicted -> starts fresh at count=1 -> 200
  expect((await app.inject({ path: "/rl/ping", remoteAddress: "10.0.0.2" })).status).toBe(200);
  await app.close();
});

test("csrf validates explicit Origin before Sec-Fetch-Site: none and rejects Origin: null even with same-origin Referer", async () => {
  @Controller("/csrf-check")
  class CsrfController {
    @Post("/mutate")
    mutate() {
      return { ok: true };
    }
  }
  localMetadata(CsrfController);
  const feature = defineModule({ name: "CsrfCheck", providers: [CsrfController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "CsrfRoot",
      imports: [
        feature,
        HttpModule.forRoot({
          controllers: [CsrfController],
          middleware: [csrf()],
        }),
      ],
    }),
  );

  expect(
    (
      await app.inject({
        method: "POST",
        path: "/csrf-check/mutate",
        headers: {
          host: "app.test",
          "sec-fetch-site": "none",
          origin: "https://attacker.test",
        },
      })
    ).status,
  ).toBe(403);

  expect(
    (
      await app.inject({
        method: "POST",
        path: "/csrf-check/mutate",
        headers: {
          host: "app.test",
          origin: "null",
          referer: "http://app.test/form",
        },
      })
    ).status,
  ).toBe(403);

  expect(
    (
      await app.inject({
        method: "POST",
        path: "/csrf-check/mutate",
        headers: {
          host: "app.test:80",
          origin: "http://app.test",
        },
      })
    ).status,
  ).toBe(201);

  await app.close();
});

test("CookieJar.apply appends set-cookie in-place when headers are mutable and clones when immutable", () => {
  const req = new Request("http://localhost/") as unknown as Bun.BunRequest;
  const jar = new CookieJar(req);
  jar.set("a", "1");
  const mutable = new Response("ok");
  const applied = jar.apply(mutable);
  expect(applied).toBe(mutable);
  expect(applied.headers.getSetCookie().some((c) => c.startsWith("a=1"))).toBe(true);

  const immutable = new Response("locked", { status: 302 });
  Object.defineProperty(immutable.headers, "append", {
    value() {
      throw new TypeError("Headers are immutable");
    },
  });
  const cloned = jar.apply(immutable);
  expect(cloned).not.toBe(immutable);
  expect(cloned.status).toBe(302);
  expect(cloned.headers.getSetCookie().some((c) => c.startsWith("a=1"))).toBe(true);
});

test("sync validateRouteInput returns synchronously without Promise tick and typebox fast-paths valid values", () => {
  const schema = typebox(Type.Object({ id: Type.String() }));
  const ctx = {
    params: { id: "abc" },
    query: new URLSearchParams(),
    headers: new Headers(),
    request: new Request("http://localhost/users/abc") as unknown as Bun.BunRequest,
    route: {
      method: "GET" as const,
      path: "/users/:id",
      controller: "C",
      handler: "h",
      module: "M",
      metadata: new Map() as never,
      sse: false,
    },
  } as unknown as HttpContext;

  const result = validateRouteInput({ params: schema }, ctx);
  expect(result instanceof Promise).toBe(false);
  expect(result).toEqual({ params: { id: "abc" } });

  const raw = { id: "same-ref" };
  const checkRes = schema.validate(raw, { source: "body", request: ctx.request, route: ctx.route });
  expect("value" in checkRes && checkRes.value === raw).toBe(true);
});

test("RouteInfo copies limits and response schemas and prefix-scoped middleware preserves fast routes", async () => {
  const limits = { maxFileSize: 1024, maxFiles: 2, allowedMimeTypes: ["image/png"] };
  const responseSchema = typebox(Type.Object({ ok: Type.Boolean() }));
  const calls: string[] = [];

  const rpcOnly: HttpMiddleware = {
    pathPrefix: "/rpc",
    async handle(ctx, next) {
      calls.push(ctx.path);
      return next();
    },
  };

  @Controller("/api")
  class ApiController {
    @Get("/fast")
    fast() {
      return { ok: true };
    }

    @Post("/upload", { limits, response: responseSchema })
    upload(_input: Input<{ limits: typeof limits; response: typeof responseSchema }, "/upload">) {
      return { ok: true };
    }
  }
  @Controller("/rpc")
  class RpcDummyController {
    @Get("/call")
    call() {
      return { ok: true };
    }
  }
  localMetadata(ApiController);
  localMetadata(RpcDummyController);
  const feature = defineModule({
    name: "PrefixMw",
    providers: [ApiController, RpcDummyController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [ApiController, RpcDummyController],
    middleware: [rpcOnly],
  });

  const uploadRoute = server.routes.find((r) => r.path === "/api/upload")!;
  expect(uploadRoute.limits).toEqual(limits);
  expect(uploadRoute.response).toBe(responseSchema);

  expect((await server.fetch("/api/fast")).status).toBe(200);
  expect(calls).toEqual([]);
  expect((await server.fetch("/rpc/call")).status).toBe(200);
  expect(calls).toEqual(["/rpc/call"]);
});

test("discoverGateway walks prototype chain for inherited lifecycle handlers", () => {
  class BaseGateway {
    @OnOpen()
    onOpen(_ctx: SocketContext) {}

    @OnClose()
    onClose(_ctx: SocketContext) {}
  }

  @WebSocket("/ws/inherited")
  class ChildGateway extends BaseGateway {
    @OnMessage()
    onMessage(_ctx: SocketContext, _data: string | Uint8Array) {}
  }

  const inst = new ChildGateway();
  const rt = discoverGateway(inst, "ChildGateway", {} as never, "Test");
  expect(typeof rt.open).toBe("function");
  expect(typeof rt.message).toBe("function");
  expect(typeof rt.close).toBe("function");
});

test("SseStream enforces maxQueueSize backpressure in drop and error modes", async () => {
  const dropStream = new SseStream({ heartbeatMs: 0, maxQueueSize: 2, onBackpressure: "drop" });
  dropStream.send({ data: "one" }); // queue now has initial comment + "one" => full (2)
  dropStream.send({ data: "dropped" });
  dropStream.close();
  const droppedText = await dropStream.toResponse().text();
  expect(droppedText).toContain("data: one");
  expect(droppedText).not.toContain("dropped");

  const errStream = new SseStream({ heartbeatMs: 0, maxQueueSize: 1, onBackpressure: "error" });
  // Initial comment already fills queue of size 1
  expect(() => errStream.send({ data: "overflow" })).toThrow(/maxQueueSize/);
  errStream.close();
});
