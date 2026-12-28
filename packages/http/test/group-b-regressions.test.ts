import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { Type } from "@sinclair/typebox";
import {
  Controller,
  defineController,
  Get,
  HttpFactory,
  HttpModule,
  HttpServer,
  OnClose,
  OnMessage,
  OnOpen,
  Post,
  SseStream,
  WebSocket,
  type HttpContext,
  type HttpMiddleware,
  type HttpMiddlewareFn,
  type RouteContext,
  type SocketContext,
} from "../index.ts";
import { CookieJar } from "../src/cookies/index.ts";
import { discoverGateway } from "../src/ws/index.ts";
import { RequestTracker } from "../src/server/index.ts";
import { typebox } from "../src/validation/typebox.ts";
import { validateRouteInput } from "../src/validation/index.ts";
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

  const probeOnly: HttpMiddlewareFn = Object.assign(
    async (ctx: HttpContext, next: () => Promise<Response>) => {
      calls.push(`probe:${ctx.path}`);
      return next();
    },
    {
      matchMethods: ["GET", "HEAD"] as const,
      matchPaths: ["/rpc/call"] as const,
    },
  );

  @Controller("/api")
  class ApiController {
    @Get("/fast")
    fast() {
      return { ok: true };
    }

    @Post("/upload", { limits, response: responseSchema })
    upload(
      _input: RouteContext<{ limits: typeof limits; response: typeof responseSchema }, "/upload">,
    ) {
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
    middleware: [rpcOnly, probeOnly],
  });

  const uploadRoute = server.routes.find((r) => r.path === "/api/upload")!;
  expect(uploadRoute.limits).toEqual(limits);
  expect(uploadRoute.response).toBe(responseSchema);

  expect((await server.fetch("/api/fast")).status).toBe(200);
  expect((await server.fetch({ method: "POST", path: "/api/upload" })).status).toBe(201);
  expect(calls).toEqual([]);
  expect((await server.fetch("/rpc/call")).status).toBe(200);
  expect(calls).toEqual(["/rpc/call", "probe:/rpc/call"]);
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
  const dropStream = new SseStream({ heartbeat: 0, maxQueueSize: 2, onBackpressure: "drop" });
  dropStream.send({ data: "one" }); // queue now has initial comment + "one" => full (2)
  dropStream.send({ data: "dropped" });
  dropStream.close();
  const droppedText = await dropStream.toResponse().text();
  expect(droppedText).toContain("data: one");
  expect(droppedText).not.toContain("dropped");

  const errStream = new SseStream({ heartbeat: 0, maxQueueSize: 1, onBackpressure: "error" });
  // Initial comment already fills queue of size 1
  expect(() => errStream.send({ data: "overflow" })).toThrow(/maxQueueSize/);
  errStream.close();
});

test("unmatchedChain honors matchPaths, pathPrefix, and matchMethods so scoped middlewares never intercept sibling protocols", async () => {
  const hits: string[] = [];

  const webhookGuard: HttpMiddleware = {
    matchPaths: ["/hooks/inbound"],
    matchMethods: ["POST"],
    async handle(ctx, next) {
      hits.push(`webhook:${ctx.method}:${ctx.path}`);
      if (ctx.headers.get("x-sig") !== "valid") {
        return ctx.json({ error: "bad signature" }, { status: 401 });
      }
      return next();
    },
  };

  const graphqlLike: HttpMiddleware = {
    pathPrefix: "/graphql",
    async handle(ctx, next) {
      hits.push(`graphql:${ctx.path}`);
      if (ctx.path === "/graphql" || ctx.path === "/graphql/") {
        return ctx.json({ data: { ok: true } });
      }
      return next();
    },
  };

  const rpcLike: HttpMiddleware = {
    pathPrefix: "/rpc",
    async handle(ctx) {
      hits.push(`rpc:${ctx.path}`);
      return ctx.json({ result: 42 });
    },
  };

  @Controller("/healthz")
  class HealthCtrl {
    @Get("/")
    ok() {
      return { ok: true };
    }
  }
  localMetadata(HealthCtrl);

  const feature = defineModule({ name: "UnmatchedScopeMod", providers: [HealthCtrl] });
  const { server } = await startHttp({
    feature,
    controllers: [HealthCtrl],
    middleware: [webhookGuard, graphqlLike, rpcLike],
  });

  // POST /graphql must skip webhookGuard and reach graphqlLike
  const gqlRes = await server.fetch({ method: "POST", path: "/graphql" });
  expect(gqlRes.status).toBe(200);
  expect(await gqlRes.json()).toEqual({ data: { ok: true } });

  // POST /rpc/add must skip webhookGuard and graphqlLike and reach rpcLike
  const rpcRes = await server.fetch({ method: "POST", path: "/rpc/add" });
  expect(rpcRes.status).toBe(200);
  expect(await rpcRes.json()).toEqual({ result: 42 });

  // GET /hooks/inbound does not match matchMethods: ["POST"], so webhookGuard skips -> 404
  const getHookRes = await server.fetch({ method: "GET", path: "/hooks/inbound" });
  expect(getHookRes.status).toBe(404);

  // POST /hooks/inbound matches webhookGuard -> 401 without valid signature
  const postHookRes = await server.fetch({ method: "POST", path: "/hooks/inbound" });
  expect(postHookRes.status).toBe(401);

  expect(hits).toEqual(["graphql:/graphql", "rpc:/rpc/add", "webhook:POST:/hooks/inbound"]);
});

test("HttpMiddleware.matchRoute prunes annotation-scoped middlewares at compile time preserving static/fast route tiers", async () => {
  const MARK = Symbol("test:guarded");
  const hits: string[] = [];

  const annotationMw: HttpMiddleware = {
    matchRoute: (route) => (route.metadata as ReadonlyMap<symbol, unknown>).get(MARK) === true,
    handle(ctx, next) {
      hits.push(ctx.path);
      return next();
    },
  };

  const Ctrl = defineController({ name: "MatchRouteCtrl", path: "/" }, (r) => {
    r.get("/healthz", { static: true }, () => ({ ok: true }));
    r.get("/guarded", { metadata: [[MARK as never, true]] }, () => ({ guarded: true }));
  });

  const app = await HttpFactory.create(
    defineModule({
      name: "MatchRouteMod",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [annotationMw],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
  try {
    await app.bootstrap();
    const healthInfo = app.server.inspectRoutes().find((r) => r.path === "/healthz")!;
    const guardedInfo = app.server.inspectRoutes().find((r) => r.path === "/guarded")!;
    expect(healthInfo.tier).toBe("static");
    expect(healthInfo.middlewareCount).toBe(0);
    expect(guardedInfo.middlewareCount).toBe(1);

    expect(await (await app.inject("/healthz")).json()).toEqual({ ok: true });
    expect(await (await app.inject("/guarded")).json()).toEqual({ guarded: true });
    expect(hits).toEqual(["/guarded"]);
  } finally {
    await app.close();
  }
});
