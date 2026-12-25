import { describe, expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import { createToken, Injectable, Module, type ScopeContext } from "@sunxjs/core";
import {
  Controller,
  createMetadataKey,
  createSchemaAdapter,
  createStateKey,
  defineContextProperty,
  defineController,
  ErrorFilter,
  Get,
  HttpDefinitionError,
  HttpError,
  HttpFactory,
  HttpModule,
  HttpValidationError,
  json,
  Middleware,
  OnMessage,
  OnOpen,
  OnUpgrade,
  Post,
  registerJsonSchemaConverter,
  SetMetadata,
  WebSocket,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type HttpSyncNext,
  type RouteContext,
  type SchemaResult,
  type StandardSchemaV1,
  type UpgradeContext,
} from "../index.ts";
import { createDefaultSunxHttpLogger } from "../src/application.ts";
import {
  compileHandlerInputFactory,
  createBodyOnlyHandlerInput,
  createHandlerInput,
  createParamsQueryHandlerInput,
  HandlerInput,
  HTTP_MODULE_REF,
  RequestContext,
} from "../src/context/index.ts";
import { registerRoute, resolveDecoratorArgs } from "../src/decorators/http-methods.ts";
import {
  appliesToRoute,
  composeMiddleware,
  extractPathname,
  usesBodyLimit,
} from "../src/middleware/index.ts";
import { compileRouteMatcher, matchCompiledRoute, matchRouteFast } from "../src/routing/index.ts";
import { createRouteBuilder } from "../src/routing/route-builder.ts";
import { buildSerializedJsonResponse } from "../src/routing/response.ts";
import { nativeRoutes } from "../src/server/native-routes.ts";
import { RequestSettlement } from "../src/server/settlement.ts";
import { RequestTracker } from "../src/server/tracker.ts";
import type { RouteRuntime } from "../src/server/types.ts";
import { decodeBody } from "../src/validation/input-parsers.ts";
import {
  compileJsonSchemaSerializer,
  compileResponseProcessor,
} from "../src/validation/response-serializer.ts";
import {
  compileBodyOnlyRouteInvoker,
  compileRouteValidator,
  compileSyncInputRouteInvoker,
  validateRouteInput,
} from "../src/validation/route-validator.ts";
import { assertRouteSchemas, extractJsonSchema } from "../src/validation/schema.ts";
import { typebox } from "../src/validation/typebox.ts";

function stdSchema<T>(
  validate: (v: unknown) => SchemaResult<T> | Promise<SchemaResult<T>>,
  jsonSchema?: Record<string, unknown>,
): StandardSchemaV1<unknown, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate,
      ...(jsonSchema
        ? {
            jsonSchema: {
              input: () => jsonSchema,
              output: () => jsonSchema,
            },
          }
        : {}),
    },
  };
}

function makeRequestContext(url = "http://localhost/items/42?page=2", init?: RequestInit) {
  const req = new Request(url, init) as unknown as Bun.BunRequest;
  return new RequestContext(
    req,
    {
      method: (init?.method ?? "GET") as "GET",
      path: "/items/:id",
      controller: "ItemsController",
      handler: "get",
      module: "ItemsModule",
      sse: false,
      metadata: new Map(),
    },
    undefined,
    { params: { id: "42" } },
  );
}

describe("application & default logger domain coverage", () => {
  test("createDefaultSunxHttpLogger formats levels, child context, and startup events", () => {
    const logger = createDefaultSunxHttpLogger("debug");
    expect(logger.level).toBe("debug");
    logger.debug("dbg", { step: 1, empty: undefined });
    logger.info("listening", { package: "http", event: "http.listening", port: 3000 });
    logger.info("normal", { package: "http", route: "/health" });
    logger.warn("careful");
    logger.error("boom", new Error("failed"), { package: "http", code: 500 });
    const child = logger.child({ service: "orders" });
    child.info("child-msg");

    const quiet = createDefaultSunxHttpLogger("error", true);
    quiet.debug("suppressed");
    quiet.info("suppressed");
    quiet.warn("suppressed");
    quiet.error("colored-err", new Error("color"));
  });

  test("HttpApplication delegates core container, lifecycle, scope, and graph methods", async () => {
    const VALUE_TOKEN = createToken<string>("app.value");

    @Controller("/ping")
    class PingController {
      @Get("/")
      ping() {
        return { ok: true };
      }
    }

    @Module({
      imports: [HttpModule.forRoot({ server: { port: 0 }, controllers: [PingController] })],
      providers: [PingController, { provide: VALUE_TOKEN, useValue: "hello" }],
      exports: [VALUE_TOKEN],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule, { logger: false });
    expect(app.state).toBeDefined();
    expect(app.logger).toBeDefined();
    expect(app.config).toBeDefined();
    expect(app.events).toBeDefined();
    await expect(app.init()).rejects.toThrow();
    await app.start();
    expect(app.get(VALUE_TOKEN)).toBe("hello");
    expect(await app.resolve(VALUE_TOKEN)).toBe("hello");
    const scope: ScopeContext = app.createScope();
    await scope.dispose();
    expect(app.graph()).toBeDefined();
    expect(app.module(AppModule)).toBeDefined();
    await app.bootstrap();
    const res = await app.inject("/ping");
    expect(res.status).toBe(200);
    await app.drain();
    await app.stop();
    await app[Symbol.asyncDispose]();

    // autoBootstrap failure cleans up and rethrows:
    class UnannotatedCtrl {}
    @Module({
      imports: [HttpModule.forRoot({ controllers: [UnannotatedCtrl] })],
      providers: [UnannotatedCtrl],
    })
    class BrokenBootModule {}
    await expect(
      HttpFactory.create(BrokenBootModule, { autoBootstrap: true, logger: false }),
    ).rejects.toThrow(HttpDefinitionError);
  });
});

describe("context & handler-input domain coverage", () => {
  test("defineContextProperty validates names/keys and installs prototype getters", () => {
    const PROP_KEY = createStateKey<{ verified: boolean }>("test.customProp");
    expect(() => defineContextProperty("", PROP_KEY)).toThrow(HttpDefinitionError);
    expect(() => defineContextProperty("__proto__", PROP_KEY)).toThrow(HttpDefinitionError);
    expect(() => defineContextProperty("badKey", "not-symbol" as never)).toThrow(
      HttpDefinitionError,
    );
    expect(() => defineContextProperty("method", PROP_KEY)).toThrow(HttpDefinitionError);

    defineContextProperty("__testCustomCtxProp", PROP_KEY);
    // Idempotent with identical key:
    defineContextProperty("__testCustomCtxProp", PROP_KEY);
    // Conflict with different key:
    const OTHER_KEY = createStateKey<string>("test.otherProp");
    expect(() => defineContextProperty("__testCustomCtxProp", OTHER_KEY)).toThrow(
      HttpDefinitionError,
    );

    const ctx = makeRequestContext();
    ctx.set(PROP_KEY, { verified: true });
    expect((ctx as unknown as Record<string, unknown>).__testCustomCtxProp).toEqual({
      verified: true,
    });
    const inp = new HandlerInput(ctx, undefined);
    expect((inp as unknown as Record<string, unknown>).__testCustomCtxProp).toEqual({
      verified: true,
    });
  });

  test("HandlerInput & RequestContext pass-through helpers, lazy valid, and duplicate onAbort", () => {
    const ctx = makeRequestContext("http://localhost/items/42?page=2", {
      method: "POST",
      headers: { "content-length": "4", "x-req": "1" },
      body: "test",
    });
    expect(ctx.searchParams.get("page")).toBe("2");
    expect(ctx.valid).toEqual({});
    expect(ctx[HTTP_MODULE_REF]).toBeUndefined();
    expect(ctx.hasPendingCookies()).toBe(false);
    ctx.cookies.set("sid", "abc");
    expect(ctx.hasPendingCookies()).toBe(true);

    let aborts = 0;
    const listener = () => {
      aborts++;
    };
    const off1 = ctx.onAbort(listener);
    const off2 = ctx.onAbort(listener);
    off2();
    off2();
    off1();
    expect(aborts).toBe(0);

    const emptyInp = new HandlerInput(ctx, undefined);
    expect(emptyInp.valid).toEqual({});
    expect(emptyInp.params).toEqual({ id: "42" });
    expect(emptyInp.rawParams).toEqual({ id: "42" });
    expect(emptyInp.query.get("page")).toBe("2");
    expect(emptyInp.searchParams.get("page")).toBe("2");
    expect(emptyInp.headers.get("x-req")).toBe("1");
    expect(emptyInp.requestHeaders.get("x-req")).toBe("1");
    expect(emptyInp.req).toBe(ctx.request);
    expect(emptyInp.request).toBe(ctx.request);
    expect(emptyInp.method).toBe("POST");
    expect(emptyInp.path).toBe("/items/:id");
    expect(emptyInp.route.controller).toBe("ItemsController");
    expect(emptyInp[HTTP_MODULE_REF]).toBeUndefined();
    expect(emptyInp.transportBodyLength).toBeUndefined();
    emptyInp.setParsedBody({ ok: 1 });
    expect(emptyInp.parsedBody).toEqual({ ok: 1 });
    const rawBytes = new Uint8Array([1, 2, 3]);
    emptyInp.setRawBody(rawBytes);
    expect(emptyInp.rawBody).toBe(rawBytes);
    expect(emptyInp.state).toBeInstanceOf(Map);
    expect(emptyInp.cookies).toBe(ctx.cookies);
    expect(emptyInp.session).toBeDefined();
    expect(emptyInp.ip).toBeUndefined();
    expect(emptyInp.signal).toBeInstanceOf(AbortSignal);

    const sk = createStateKey<number>("inp.num");
    emptyInp.set(sk, 7);
    expect(emptyInp.has(sk)).toBe(true);
    expect(emptyInp.get(sk)).toBe(7);
    expect(emptyInp.delete(sk)).toBe(true);
    expect(emptyInp.has(sk)).toBe(false);

    expect(emptyInp.json({ a: 1 }).status).toBe(200);
    expect(emptyInp.text("hi").status).toBe(200);
    expect(emptyInp.html("<p>hi</p>").headers.get("content-type")).toContain("text/html");
    expect(emptyInp.redirect("/next").status).toBe(302);
    expect(emptyInp.noContent().status).toBe(204);

    let fired = false;
    const unsub = emptyInp.onAbort(() => {
      fired = true;
    });
    expect(typeof unsub).toBe("function");
    emptyInp.abort("cancelled");
    expect(fired).toBe(true);

    const withBody = new HandlerInput(ctx, { body: { x: 1 } }, true);
    expect((withBody as unknown as { body: unknown }).body).toEqual({ x: 1 });

    const bodyOnly = createBodyOnlyHandlerInput(ctx, { title: "sunx" });
    expect(bodyOnly.valid).toEqual({ body: { title: "sunx" } });
    expect(bodyOnly.valid).toEqual({ body: { title: "sunx" } });

    const pqOnly = createParamsQueryHandlerInput(ctx, { id: 42 }, { page: 2 });
    expect(pqOnly.valid).toEqual({ params: { id: 42 }, query: { page: 2 } });

    const fBody = compileHandlerInputFactory(false, false, false, true);
    expect((fBody(ctx, { body: "b" }) as unknown as { body: unknown }).body).toBe("b");
    const fAll = compileHandlerInputFactory(true, true, true, true);
    const full = fAll(ctx, { params: "p", query: "q", headers: "h", body: "b" });
    expect(full.params as unknown).toBe("p");
    expect((full as unknown as { body: unknown }).body).toBe("b");
    expect((createHandlerInput(ctx, { body: 123 }) as unknown as { body: unknown }).body).toBe(123);
    expect(createHandlerInput(ctx, { params: { id: "1" } }).params).toEqual({ id: "1" });
  });
});

describe("decorators & middleware composition domain coverage", () => {
  test("decorator argument validators reject malformed invocations", () => {
    expect(() => resolveDecoratorArgs("@Get", { path: "/a" }, { path: "/a" })).toThrow(
      HttpDefinitionError,
    );
    expect(() => resolveDecoratorArgs("@Get", {} as never)).toThrow(HttpDefinitionError);
    expect(() => resolveDecoratorArgs("@Get", 42 as never)).toThrow(HttpDefinitionError);
    expect(() =>
      registerRoute("GET", "/a", { path: "/b" }, false, () => {}, {
        kind: "method",
        name: "fn",
      } as never),
    ).toThrow(HttpDefinitionError);
    expect(() =>
      registerRoute("GET", "/a", undefined, true, () => {}, {
        kind: "method",
        name: Symbol("bad"),
      } as never),
    ).toThrow(HttpDefinitionError);

    expect(() => Middleware()({} as never, { kind: "field" } as never)).toThrow(
      HttpDefinitionError,
    );
    const mk = createMetadataKey<number>("bad.target");
    expect(() => SetMetadata(mk, 1)({} as never, { kind: "field" } as never)).toThrow(
      HttpDefinitionError,
    );
  });

  test("appliesToRoute, usesBodyLimit, and extractPathname edge cases", () => {
    const mw: HttpMiddleware = {
      pathPrefix: "/api/v1",
      matchMethods: ["GET", "POST"],
      matchPaths: ["/api/v1/users/profile"],
      captureTransportBodyLength: true,
      handle: (_ctx, next) => next(),
    };
    expect(usesBodyLimit([mw])).toBe(true);
    expect(appliesToRoute(mw, "GET", "/api/v1/users/:id")).toBe(true);
    expect(appliesToRoute(mw, "GET", "/other/:id")).toBe(false);
    expect(appliesToRoute(mw, "DELETE", "/api/v1/users/:id")).toBe(false);
    expect(appliesToRoute({ ...mw, matchPaths: [] }, "GET", "/api/v1/users/:id")).toBe(false);
    expect(
      appliesToRoute({ pathPrefix: "/api/v1", handle: (_c, n) => n() }, "GET", "/:org/*"),
    ).toBe(true);

    expect(extractPathname("")).toBe("/");
    expect(extractPathname("ws://localhost:3000/realtime?token=1")).toBe("/realtime");
    expect(extractPathname("ws://localhost:3000")).toBe("/");
    expect(extractPathname("https://localhost:3000?a=1")).toBe("/");
    expect(extractPathname("https://localhost:3000#hash")).toBe("/");
    expect(extractPathname("https://localhost:3000/docs#intro")).toBe("/docs");
    expect(extractPathname("https://localhost:3000/docs?x=1#intro")).toBe("/docs");
    expect(extractPathname("?only=query")).toBe("/");
    expect(extractPathname("/local#anchor")).toBe("/local");
  });

  test("unpooled and pooled composeMiddleware handle sync/async, double next(), and throws across depths 1..4", async () => {
    const plainCtx = { method: "GET", path: "/" } as unknown as HttpContext;

    for (const sync of [true, false]) {
      for (const depth of [1, 2, 3, 4]) {
        const mws: HttpMiddleware<boolean>[] = Array.from({ length: depth }, () => ({
          sync,
          handle: (_c: HttpContext, next: HttpSyncNext) => next(),
        }));
        const chain = composeMiddleware(mws, () => new Response(`ok-${depth}`));
        const res = await chain(plainCtx);
        expect(await res.text()).toBe(`ok-${depth}`);

        // Terminal throw:
        const throwingTerminal = composeMiddleware(mws, () => {
          throw new Error("terminal-boom");
        });
        await expect(Promise.resolve(throwingTerminal(plainCtx))).rejects.toThrow("terminal-boom");

        // Double next() at each layer:
        for (let target = 0; target < depth; target++) {
          const badMws: HttpMiddleware<boolean>[] = Array.from({ length: depth }, (_, idx) => ({
            sync,
            handle: async (_c: HttpContext, next: HttpSyncNext) => {
              const first = await next();
              if (idx === target) await next();
              return first;
            },
          }));
          const badChain = composeMiddleware(badMws, () => new Response("ok"));
          await expect(Promise.resolve(badChain(plainCtx))).rejects.toThrow(
            "next() called multiple times.",
          );
        }

        // Sync throw at each layer (both unpooled plainCtx and pooled RequestContext):
        for (let target = 0; target < depth; target++) {
          const errMws: HttpMiddleware<boolean>[] = Array.from({ length: depth }, (_, idx) => ({
            sync,
            handle: (_c: HttpContext, next: HttpSyncNext) => {
              if (idx === target) throw new Error(`layer-${idx}`);
              return next();
            },
          }));
          const errChain = composeMiddleware(errMws, () => new Response("ok"));
          await expect(Promise.resolve(errChain(plainCtx))).rejects.toThrow(`layer-${target}`);

          const rctx = makeRequestContext();
          rctx._trackIdx = -3;
          await expect(Promise.resolve(errChain(rctx))).rejects.toThrow(`layer-${target}`);
          rctx._chainSlot?.release();
        }

        // An untracked asynchronous request must work even when the pool is warm.
        const asyncChain = composeMiddleware(mws, async () => new Response("async-ok"));
        const warmCtx = makeRequestContext();
        warmCtx._trackIdx = -3;
        const warmRes = await asyncChain(warmCtx);
        expect(warmRes.status).toBe(200);
        warmCtx._chainSlot?.release();
        warmCtx._chainSlot = undefined;

        const untrackedCtx = makeRequestContext(); // _trackIdx === -2
        const untrackedRes = await asyncChain(untrackedCtx);
        expect(await untrackedRes.text()).toBe("async-ok");
      }
    }
  });
});

describe("functional routing, response, and matcher domain coverage", () => {
  test("defineController dry-run proxy, decorators/metadata, and validation errors", async () => {
    const SVC = createToken<{ greet(name: string): string }>("func.svc");
    const META = createMetadataKey<string>("func.meta");
    let hasMethod = false;
    let gotMethod: unknown;

    const Ctrl = defineController(
      {
        prefix: "/fn-items",
        inject: [SVC],
        metadata: [[META, "ctrl"]],
        decorators: [
          SetMetadata(META, "ctrl-dec"),
          (_cls, ctx) => {
            ctx.addInitializer(() => {});
          },
        ],
      },
      (r, svc) => {
        // Exercise dry-run proxy traps during static route discovery (proxy typeof === "function"):
        if (typeof svc === "function") {
          void `${String(svc)}${Number(svc)}`;
          void [...(svc as unknown as Iterable<unknown>)];
          void (svc as unknown as () => unknown)();
          void new (svc as unknown as new () => object)();
          void (svc as unknown as { then?: unknown }).then;
          void (svc as unknown as { anyProp?: unknown }).anyProp;
        }

        r.get("/", () => ({ zero: true }));
        r.get("/:item-id", () => ({ byParam: true }));
        function conflictFn() {
          return { first: true };
        }
        r.get("/c1", conflictFn);
        r.get("/c2", { name: "conflictFn" }, () => ({ second: true }));
        r.get(
          "/hello",
          {
            name: "toString",
            metadata: [[META, "route"]],
            decorators: [
              (_fn, ctx) => {
                ctx.addInitializer(() => {});
                const proto = { toString: _fn };
                hasMethod = ctx.access.has(proto);
                gotMethod = ctx.access.get(proto);
              },
            ],
          },
          (ctx) => ({ msg: svc.greet(ctx.path) }),
        );
        function dupName() {
          return { n: 1 };
        }
        const dupName2 = Object.defineProperty(() => ({ n: 2 }), "name", { value: "dupName" });
        r.head("/h", dupName);
        r.options("/o", dupName2);
        r.route("GET", "/explicit", () => ({ explicit: true }));
      },
    );

    expect(hasMethod).toBe(true);
    expect(typeof gotMethod).toBe("function");

    @Module({
      imports: [HttpModule.forRoot({ controllers: [Ctrl] })],
      providers: [
        Ctrl,
        {
          provide: SVC,
          useValue: { greet: (p: string): string => `hi:${p}` },
        },
      ],
    })
    class FnAppModule {}

    const app = await HttpFactory.create(FnAppModule, { logger: false });
    expect(await (await app.inject("/fn-items")).json()).toEqual({ zero: true });
    expect(await (await app.inject("/fn-items/hello")).json()).toEqual({
      msg: "hi:/fn-items/hello",
    });
    expect((await app.inject({ method: "HEAD", path: "/fn-items/h" })).status).toBe(200);
    expect((await app.inject({ method: "OPTIONS", path: "/fn-items/o" })).status).toBe(200);
    expect(await (await app.inject("/fn-items/explicit")).json()).toEqual({ explicit: true });
    await app.close();

    // 1-arg defineController(setup) with zero-dep 1-arg (ctx) handler:
    const BareCtrl = defineController((r) => {
      r.get("/bare/:id", (ctx) => ({ id: ctx.params.id }));
    });
    @Module({
      imports: [HttpModule.forRoot({ controllers: [BareCtrl] })],
      providers: [BareCtrl],
    })
    class BareMod {}
    const bareApp = await HttpFactory.create(BareMod, { logger: false });
    expect(await (await bareApp.inject("/bare/99")).json()).toEqual({ id: "99" });
    await bareApp.close();

    // Error branches in defineController & createRouteBuilder:
    expect(() => defineController((() => {}) as never, (() => {}) as never)).toThrow(
      HttpDefinitionError,
    );
    expect(() => defineController(123 as never, (() => {}) as never)).toThrow(HttpDefinitionError);
    expect(() => defineController({ prefix: 123 as never }, () => {})).toThrow(HttpDefinitionError);
    expect(() => defineController({ inject: "bad" as never }, () => {})).toThrow(
      HttpDefinitionError,
    );

    // Non-deterministic route registration on instantiation:
    let calls = 0;
    const NonDet = defineController({ prefix: "/nd", inject: [SVC] }, (r) => {
      calls++;
      r.get("/a", () => "a");
      if (calls > 1) r.get("/b", () => "b");
    });
    expect(() => new (NonDet as unknown as new (s: unknown) => object)({})).toThrow(
      HttpDefinitionError,
    );

    const b = createRouteBuilder(() => {});
    expect(() => b.get({} as never, () => "x")).toThrow(HttpDefinitionError);
    expect(() => b.get(123 as never, () => "x")).toThrow(HttpDefinitionError);
    expect(() => b.get(123 as never, {}, () => "x")).toThrow(HttpDefinitionError);
    // @ts-expect-error JS callers may supply non-object options.
    expect(() => b.get("/a", "bad", () => "x")).toThrow(HttpDefinitionError);
    // @ts-expect-error Conflicting paths must also fail when invoked from plain JS.
    expect(() => b.get("/a", { path: "/b" }, () => "x")).toThrow(HttpDefinitionError);
    expect(() => (b.get as unknown as () => void)()).toThrow(HttpDefinitionError);
    expect(() => b.get("/a", 123 as never)).toThrow(HttpDefinitionError);
    expect(() => b.get("/a", { name: "" }, () => "x")).toThrow(HttpDefinitionError);
    expect(() => b.get("/a", { name: "constructor" }, () => "x")).toThrow(HttpDefinitionError);
    expect(() => b.get("/a", { middleware: "bad" as never }, () => "x")).toThrow(
      HttpDefinitionError,
    );
    expect(() => b.get("/a", { metadata: "bad" as never }, () => "x")).toThrow(HttpDefinitionError);
    expect(() => b.get("/a", { metadata: [["bad" as never, 1]] }, () => "x")).toThrow(
      HttpDefinitionError,
    );
    expect(() => b.get("/a", { decorators: ["bad" as never] }, () => "x")).toThrow(
      HttpDefinitionError,
    );
    expect(() => b.route(123 as never, () => "x")).toThrow(HttpDefinitionError);
    expect(() => b.route("TRACE" as never, () => "x")).toThrow(HttpDefinitionError);
  });

  test("response helpers & segment trie matcher cover deep paths, 3+ params, and wildcards", async () => {
    const customJson = json({ ok: 1 }, { status: 201, headers: { "x-custom": "yes" } });
    expect(customJson.status).toBe(201);
    expect(customJson.headers.get("x-custom")).toBe("yes");
    expect(() => buildSerializedJsonResponse(undefined, 200, undefined)).toThrow(HttpError);
    const rawRes = buildSerializedJsonResponse('{"a":1}', 200, undefined, { "x-r": "1" });
    expect(rawRes.headers.get("x-r")).toBe("1");
    expect(rawRes.headers.get("content-type")).toContain("application/json");

    const deepPrefix = "/" + Array.from({ length: 70 }, (_, i) => `s${i}`).join("/");
    const routes = [
      { id: "root-wild", info: { method: "GET" as const, path: "/*" } },
      {
        id: "three-params",
        info: { method: "GET" as const, path: "/orgs/:org/teams/:team/users/:user" },
      },
      { id: "compressed-wild", info: { method: "POST" as const, path: "/alpha/beta/gamma/:leaf" } },
      { id: "alpha-tail", info: { method: "POST" as const, path: "/alpha/*" } },
      { id: "branch-param", info: { method: "PUT" as const, path: "/p/:id" } },
      { id: "branch-deep", info: { method: "PUT" as const, path: "/p/a/b/c" } },
      { id: "very-deep", info: { method: "GET" as const, path: `${deepPrefix}/:leaf` } },
    ].map((r) => ({
      ...r,
      info: {
        ...r.info,
        controller: "C",
        handler: r.id,
        module: "M",
        sse: false,
        metadata: new Map(),
      },
    }));

    const matcher = compileRouteMatcher(routes);
    expect(matchRouteFast(matcher, "GET", "/")?.id).toBe("root-wild");
    expect(matchCompiledRoute(matcher, "GET", "/")?.params?.["*"]).toBe("");
    expect(matchCompiledRoute(matcher, "GET", "/orgs/acme/teams/core/users/alice")?.params).toEqual(
      { org: "acme", team: "core", user: "alice" },
    );
    expect(
      matchCompiledRoute(matcher, "POST", "/alpha/hello%20world/sub%20dir")?.params?.["*"],
    ).toBe("hello world/sub dir");
    expect(matchCompiledRoute(matcher, "PUT", "/p/a/b/c")?.route.id).toBe("branch-deep");
    expect(matchCompiledRoute(matcher, "PUT", "/p/a/b/nope")).toBeUndefined();
    expect(matchCompiledRoute(matcher, "GET", `${deepPrefix}/end`)?.params).toEqual({
      leaf: "end",
    });
  });
});

describe("server compiler, native-routes, tracker, settlement, and websocket domain coverage", () => {
  test("nativeRoutes indexes large fixed-length tables and filters unsafe/overlapping routes", () => {
    const mk = (path: string) => ({
      info: {
        method: "GET" as const,
        path,
        controller: "C",
        handler: "h",
        module: "M",
        sse: false,
        metadata: new Map(),
      },
    });
    const candidates = [
      mk("/v1/users/:id"),
      mk("/v1/posts/:id"),
      mk("/v1/orders/:id"),
      mk("/v1/items/:id"),
      mk("/v1/audit/:id"),
      mk("/v1/tags/list"),
      mk("/v1/tags/中文"),
      mk("/v1/tags/:slug"),
      mk("/v3/:tenant/detail"),
      mk("/v3/acme/:action"),
      mk("/v1/bad/:123"),
      mk("/v1/dup/:id/:id"),
      mk("/v1/proto/:__proto__"),
      mk("/v2/wild/*"),
      mk("/v2/wild/:leaf"),
    ];
    const selected = nativeRoutes(candidates);
    const paths = selected.map((s) => s.path);
    expect(paths).toContain("/v1/users/:id");
    expect(paths).toContain("/v1/tags/list");
    // Overlaps with ineligible /v1/tags/中文, dynamic /v3/:tenant/detail, tail /v2/wild/*, or bad param:
    expect(paths).not.toContain("/v1/tags/:slug");
    expect(paths).not.toContain("/v3/:tenant/detail");
    expect(paths).not.toContain("/v3/acme/:action");
    expect(paths).not.toContain("/v2/wild/:leaf");
    expect(paths).not.toContain("/v1/bad/:123");
    expect(paths).not.toContain("/v1/dup/:id/:id");
    expect(paths).not.toContain("/v1/proto/:__proto__");
    expect(paths).not.toContain("/v2/wild/*");
  });

  test("RequestTracker fallback object map, large clock stall catch-up, early deadline, and callback throw recovery", () => {
    let now = 1_000;
    const tracker = new RequestTracker<{ abort(r?: unknown): void }>(() => now);

    const plainA = { abort() {} };
    const plainB = { abort() {} };
    expect(tracker.begin(plainA)).toBe(true);
    expect(tracker.begin(plainB)).toBe(true);
    tracker.finish(plainA); // swap-removes plainB into index 0 in fallbackIdx
    tracker.finish(plainB);
    expect(tracker.size).toBe(0);

    // Large stall >= RING_SIZE (256 * 250ms = 64,000ms):
    let firedStall = false;
    tracker.scheduleTimeout(1_500, () => {
      firedStall = true;
    });
    now += 70_000;
    tracker.tick();
    expect(firedStall).toBe(true);

    // Throwing callback mid-scan + quantized early deadline entry in same bucket:
    let secondFired = false;
    let earlyFired = false;
    tracker.scheduleTimeout(1_500, () => {
      throw new Error("timer-boom");
    });
    tracker.scheduleTimeout(1_500, () => {
      secondFired = true;
    });
    tracker.scheduleTimeout(1_740, () => {
      earlyFired = true;
    });
    now += 1_550;
    expect(() => tracker.tick()).toThrow("timer-boom");
    tracker.tick();
    expect(secondFired).toBe(true);
    expect(earlyFired).toBe(false);
    now += 250;
    tracker.tick();
    expect(earlyFired).toBe(true);
    tracker.clear();
  });

  test("RequestSettlement direct unit edge cases cover drain rejection, timed errors, and late scope disposal", async () => {
    const tracker = new RequestTracker<RequestContext>();
    const logger = createDefaultSunxHttpLogger("silent");
    const settle = new RequestSettlement(logger, tracker, (s) => s.toResponse());

    settle.logDispose(Promise.reject(new Error("dispose-err")));
    await Bun.sleep(1);

    const baseCtx = makeRequestContext();
    const dummyRoute = {
      timeout: 25,
      preparedHeaders: undefined,
      status: undefined,
      defaultStatus: 200,
      syncResponseSerializer: undefined,
    } as unknown as RouteRuntime;

    // finishSync catching non-JSON-serializable value when cookies are pending:
    const badSyncCtx = makeRequestContext();
    badSyncCtx.cookies.set("k", "v");
    const syncErrRes = await settle.finishSync(dummyRoute, badSyncCtx, Symbol("bad"), false);
    expect(syncErrRes.status).toBe(500);

    // Draining gates in startAsyncFast and beginFail:
    tracker.draining = true;
    const drainFast = await settle.startAsyncFast(
      dummyRoute,
      makeRequestContext(),
      Promise.resolve("x"),
      false,
    );
    expect(drainFast.status).toBe(503);
    const drainFail = await settle.beginFail(makeRequestContext(), 25, false, new Error("boom"));
    expect(drainFail.status).toBe(503);
    tracker.draining = false;

    // Async ErrorFilter + timed fastWithTimeout throwing non-JSON Symbol (#settleTimedError async branch):
    class SlowFilter extends ErrorFilter {
      override async handleError(error: unknown, ctx: HttpContext): Promise<Response> {
        await Bun.sleep(2);
        return super.handleError(error, ctx) as Response;
      }
    }
    settle.setErrorFilter(new SlowFilter(logger));
    const timedSymbolCtx = makeRequestContext();
    tracker.beginFast(timedSymbolCtx);
    const timedSymbolRes = await settle.fastWithTimeout(
      Promise.resolve(Symbol("bad-timed")),
      dummyRoute,
      timedSymbolCtx,
      50,
    );
    expect(timedSymbolRes.status).toBe(500);

    // Late finalization settling after timeout (onChainOk -> finalized Promise -> onDoneOk in state === 2):
    const slowDisposeCtx = makeRequestContext();
    slowDisposeCtx.cookies.set("c", "1");
    Object.defineProperty(slowDisposeCtx, "dispose", {
      value: async () => {
        await Bun.sleep(35);
      },
    });
    tracker.beginFast(slowDisposeCtx);
    const lateFinalRes = await settle.chainWithTimeout(
      Promise.resolve(new Response("ok")),
      slowDisposeCtx,
      10,
    );
    expect(lateFinalRes.status).toBe(504);
    await Bun.sleep(45);
    expect(baseCtx.method).toBe("GET");
    tracker.clear();
  });

  test("live server Tier 1/2/3, response validation modes, async ErrorFilter, timeouts, and WebSocket upgrade context", async () => {
    const FILTER_TOKEN = createToken<ErrorFilter>("custom.filter.token");

    @Injectable()
    class AsyncCustomFilter extends ErrorFilter {
      override async handleError(error: unknown, ctx: HttpContext): Promise<Response> {
        if (error instanceof Error && error.message === "async-filter") {
          await Bun.sleep(1);
          return new Response("mapped-async", { status: 418 });
        }
        if (error instanceof Error && error.message === "bad-filter-return") {
          await Bun.sleep(1);
          return "not-a-response" as unknown as Response;
        }
        if (error instanceof Error && error.message === "filter-reject") {
          await Bun.sleep(1);
          throw new Error("inner-filter-boom");
        }
        if (error instanceof HttpError && error.status === 504) {
          await Bun.sleep(1);
        }
        return super.handleError(error, ctx) as Response;
      }
    }

    const RespSchema = stdSchema<{ ok: boolean }>(
      (v) =>
        v && typeof v === "object" && "ok" in v && typeof (v as { ok: unknown }).ok === "boolean"
          ? { value: v as { ok: boolean } }
          : { issues: [{ message: "bad response" }] },
      { type: "object", properties: { ok: { type: "boolean" } } },
    );
    const AsyncRespAdapter = createSchemaAdapter<{ ok: boolean }>(async (v) =>
      v && typeof v === "object" && (v as { ok?: unknown }).ok === true
        ? { value: { ok: true } }
        : { issues: [{ message: "async resp fail" }] },
    );
    const AsyncHeaderSchema = createSchemaAdapter<{ token: string }>(async (v) => ({
      value: { token: String((v as Record<string, unknown>)["x-token"] ?? "none") },
    }));
    const SyncParamSchema = stdSchema<{ id: string }>((v) => ({
      value: { id: String((v as Record<string, unknown>).id) },
    }));
    const SyncBodySchema = stdSchema<{ name: string }>((v) => ({
      value: { name: String((v as Record<string, unknown>)?.name ?? "") },
    }));

    const plainMwFn = (_ctx: HttpContext, next: HttpNext) => next();
    const bodyCapMw: HttpMiddleware = {
      captureTransportBodyLength: true,
      handle: (_ctx, next) => next(),
    };
    const syncCookieMw: HttpMiddleware<true> = {
      sync: true,
      handle: (ctx, _next) => {
        ctx.cookies.set("sync_mw", "1");
        return new Response("sync-cookie-ok");
      },
    };
    const preFulfilledMw: HttpMiddleware = {
      handle: () => Promise.resolve(new Response("pre-fulfilled")),
    };
    const syncThrowMw: HttpMiddleware<true> = {
      sync: true,
      handle: () => {
        throw new Error("sync-mw-throw");
      },
    };
    const thenableMw: HttpMiddleware = {
      handle: () =>
        ({
          then(resolve: (r: Response) => void) {
            resolve(new Response("custom-thenable"));
          },
        }) as unknown as Promise<Response>,
    };
    const brokenAsyncMw: HttpMiddleware = {
      handle: async () => undefined as unknown as Response,
    };

    let releaseHold!: () => void;
    const holdGate = new Promise<void>((r) => {
      releaseHold = r;
    });
    let holdEntered!: () => void;
    const holdReady = new Promise<void>((r) => {
      holdEntered = r;
    });

    @Injectable()
    class ScopedFailingCleanup {
      async onDestroy(): Promise<void> {
        throw new Error("dispose-boom");
      }
    }
    const FAIL_SCOPE_TOKEN = createToken<ScopedFailingCleanup>("fail.scope");

    @Controller("/cov")
    class CovController {
      @Get("/zero-validate", { response: RespSchema, responseMode: "validate" })
      zeroValidate() {
        return { ok: true, extra: 1 };
      }

      @Get("/zero-ctx-resp", { response: AsyncRespAdapter, responseMode: "validate" })
      zeroCtxResp() {
        return Promise.resolve({ ok: true });
      }

      @Get("/zero-with-headers", {
        headers: AsyncHeaderSchema,
        response: RespSchema,
        responseMode: "validate",
      })
      zeroWithHeaders() {
        return { ok: true };
      }

      @Get("/ctx-with-headers", {
        headers: AsyncHeaderSchema,
        response: RespSchema,
        responseMode: "validate",
      })
      ctxWithHeaders(ctx: RouteContext<{ headers: typeof AsyncHeaderSchema }>) {
        return { ok: Boolean(ctx.headers.token) };
      }

      @Middleware(plainMwFn)
      @Get("/mw-resp-fail", { response: AsyncRespAdapter, responseMode: "validate" })
      mwRespFail() {
        return { ok: false };
      }

      @Middleware(plainMwFn)
      @Post("/mw-body-invoker", { body: SyncBodySchema })
      mwBodyInvoker(ctx: RouteContext<{ body: typeof SyncBodySchema }>) {
        return { body: ctx.body };
      }

      @Middleware(plainMwFn)
      @Get("/mw-param-invoker/:id", { params: SyncParamSchema })
      mwParamInvoker(ctx: RouteContext<{ params: typeof SyncParamSchema }>) {
        return { id: ctx.params.id };
      }

      @Get("/param-validate/:id", {
        params: SyncParamSchema,
        response: RespSchema,
        responseMode: "validate",
      })
      paramValidate(ctx: RouteContext<{ params: typeof SyncParamSchema }>) {
        return { ok: ctx.params.id === "7" };
      }

      @Post("/body-validate", {
        body: SyncBodySchema,
        response: RespSchema,
        responseMode: "validate",
      })
      bodyValidate(ctx: RouteContext<{ body: typeof SyncBodySchema }>) {
        return { ok: Boolean(ctx.body.name) };
      }

      @Middleware(plainMwFn)
      @Post("/mw-multi-resp", {
        headers: AsyncHeaderSchema,
        response: { 200: AsyncRespAdapter },
        responseMode: "validate",
      })
      mwMultiResp(ctx: RouteContext<{ headers: typeof AsyncHeaderSchema }>) {
        ctx.cookies.set("mw", "1");
        return { created: true }; // status 201 -> unmatched in { 200 } -> null fallback!
      }

      @Get("/zero-throw")
      zeroThrow() {
        throw new Error("async-filter");
      }

      // @ts-expect-error Exercise the runtime fallback for an invalid JS handler.
      @Get("/zero-bad-json")
      zeroBadJson() {
        return Symbol("unserializable");
      }

      @Get("/filter-invalid")
      filterInvalid() {
        throw new Error("bad-filter-return");
      }

      @Get("/filter-reject")
      filterReject() {
        throw new Error("filter-reject");
      }

      @Get("/scope-fail", { timeout: 0 })
      async scopeFail(ctx: HttpContext) {
        await ctx.scope.resolve(FAIL_SCOPE_TOKEN);
        ctx.cookies.set("s", "1");
        return { ok: true };
      }

      @Get("/sync-scope-fail")
      syncScopeFail(ctx: HttpContext) {
        void ctx.scope.resolve(FAIL_SCOPE_TOKEN);
        return { ok: true };
      }

      @Get("/untimed-async", { timeout: 0 })
      async untimedAsync() {
        await Bun.sleep(2);
        return { untimed: true };
      }

      @Get("/untimed-async-throw", { timeout: 0 })
      async untimedAsyncThrow() {
        await Bun.sleep(2);
        throw new Error("async-filter");
      }

      @Get("/slow-timeout", { timeout: 15 })
      async slowTimeout() {
        await Bun.sleep(45);
        return { late: true };
      }

      @Middleware(plainMwFn)
      @Get("/slow-mw-timeout", { timeout: 15 })
      async slowMwTimeout() {
        await Bun.sleep(45);
        return { lateMw: true };
      }

      @Get("/slow-err-timeout", { timeout: 15 })
      async slowErrTimeout() {
        await Bun.sleep(45);
        throw new Error("late-boom");
      }

      @Get("/fast-async-resp", { timeout: 0 })
      async fastAsyncResp() {
        await Bun.sleep(1);
        return new Response("direct-fast-res");
      }

      // @ts-expect-error A Promise cannot hide a non-serializable symbol.
      @Get("/fast-async-bad-json", { timeout: 0 })
      async fastAsyncBadJson() {
        await Bun.sleep(1);
        return Symbol("bad-async");
      }

      @Get("/sync-scope-throw", { timeout: 50 })
      syncScopeThrow(ctx: HttpContext) {
        void ctx.scope;
        ctx.cookies.set("err_c", "1");
        throw new Error("sync-with-scope");
      }

      @Middleware(bodyCapMw, preFulfilledMw)
      @Post("/mw-prefulfilled")
      mwPrefulfilled() {
        return { ok: true };
      }

      @Middleware(syncCookieMw)
      @Get("/mw-sync-cookie", { timeout: 50 })
      mwSyncCookie() {
        return { ok: true };
      }

      @Middleware(syncThrowMw)
      @Get("/mw-sync-throw", { timeout: 50 })
      mwSyncThrow() {
        return { ok: true };
      }

      @Middleware(thenableMw)
      @Get("/mw-thenable")
      mwThenable() {
        return { ok: true };
      }

      @Middleware(brokenAsyncMw)
      @Get("/mw-broken-timed", { timeout: 50 })
      mwBrokenTimed() {
        return { ok: true };
      }

      @Middleware(brokenAsyncMw)
      @Get("/mw-broken-untimed", { timeout: 0 })
      mwBrokenUntimed() {
        return { ok: true };
      }

      @Get("/hold-drain", { timeout: 0 })
      async holdDrain() {
        holdEntered();
        await holdGate;
        return { held: true };
      }
    }

    const WS_KEY = createStateKey<string>("ws.key");

    @WebSocket("/cov-ws")
    class CovGateway {
      @OnUpgrade()
      upgrade(ctx: UpgradeContext) {
        const q = ctx.query.get("room") ?? "default";
        const c = ctx.cookies.get("sid") ?? "anon";
        const ip = ctx.ip ?? "local";
        return { allow: true, data: { q, c, ip } };
      }

      @OnOpen()
      open(ctx: {
        set: (k: typeof WS_KEY, v: string) => void;
        has: (k: typeof WS_KEY) => boolean;
        delete: (k: typeof WS_KEY) => boolean;
        data: unknown;
        send: (d: string) => void;
      }) {
        ctx.set(WS_KEY, "v");
        const had = ctx.has(WS_KEY);
        const del = ctx.delete(WS_KEY);
        ctx.send(JSON.stringify({ had, del, data: ctx.data }));
      }

      @OnMessage()
      msg(ctx: { close: () => void }) {
        ctx.close();
      }
    }

    @Module({
      providers: [
        CovController,
        CovGateway,
        { provide: FILTER_TOKEN, useClass: AsyncCustomFilter },
        { provide: FAIL_SCOPE_TOKEN, useClass: ScopedFailingCleanup, scope: "scoped" },
      ],
      exports: [CovController, CovGateway, FILTER_TOKEN, FAIL_SCOPE_TOKEN],
    })
    class FeatureMod {}

    @Module({
      imports: [
        FeatureMod,
        HttpModule.forRoot({
          modules: [FeatureMod],
          controllers: [CovController],
          gateways: [CovGateway],
          onError: AsyncCustomFilter,
          shutdown: {
            drainDelay: 120,
            allowDuringDrain: () => {
              throw new Error("pred-boom");
            },
          },
        }),
      ],
    })
    class CovAppModule {}

    const app = await HttpFactory.create(CovAppModule, { logger: false });
    const server = await app.listen(0);
    const base = `http://127.0.0.1:${server.port}`;

    expect(await (await fetch(`${base}/cov/zero-validate`)).json()).toEqual({ ok: true });
    expect(await (await fetch(`${base}/cov/zero-ctx-resp`)).json()).toEqual({ ok: true });
    expect(await (await fetch(`${base}/cov/zero-with-headers`)).json()).toEqual({ ok: true });
    expect(await (await fetch(`${base}/cov/ctx-with-headers`)).json()).toEqual({ ok: true });
    expect((await fetch(`${base}/cov/mw-resp-fail`)).status).toBe(500);
    expect(
      (
        await fetch(`${base}/cov/mw-body-invoker`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"name":"ok"}',
        })
      ).status,
    ).toBe(201);
    expect(await (await fetch(`${base}/cov/mw-param-invoker/12`)).json()).toEqual({ id: "12" });
    expect(await (await fetch(`${base}/cov/param-validate/7`)).json()).toEqual({ ok: true });
    expect(
      await (
        await fetch(`${base}/cov/body-validate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"name":"sunx"}',
        })
      ).json(),
    ).toEqual({ ok: true });
    const mwRes = await fetch(`${base}/cov/mw-multi-resp`, { method: "POST" });
    expect(mwRes.status).toBe(201);
    expect(await mwRes.json()).toEqual({ created: true });

    expect((await fetch(`${base}/cov/zero-throw`)).status).toBe(418);
    expect((await fetch(`${base}/cov/zero-bad-json`)).status).toBe(500);
    expect((await fetch(`${base}/cov/filter-invalid`)).status).toBe(500);
    expect((await fetch(`${base}/cov/filter-reject`)).status).toBe(500);
    expect((await fetch(`${base}/cov/scope-fail`)).status).toBe(200);
    expect((await fetch(`${base}/cov/sync-scope-fail`)).status).toBe(200);
    expect(await (await fetch(`${base}/cov/untimed-async`)).json()).toEqual({ untimed: true });
    expect((await fetch(`${base}/cov/untimed-async-throw`)).status).toBe(418);
    expect((await fetch(`${base}/cov/slow-timeout`)).status).toBe(504);
    expect((await fetch(`${base}/cov/slow-mw-timeout`)).status).toBe(504);
    expect((await fetch(`${base}/cov/slow-err-timeout`)).status).toBe(504);
    expect(await (await fetch(`${base}/cov/fast-async-resp`)).text()).toBe("direct-fast-res");
    expect((await fetch(`${base}/cov/fast-async-bad-json`)).status).toBe(500);
    expect((await fetch(`${base}/cov/sync-scope-throw`)).status).toBe(500);
    expect(
      await (await fetch(`${base}/cov/mw-prefulfilled`, { method: "POST", body: "x" })).text(),
    ).toBe("pre-fulfilled");
    expect(await (await fetch(`${base}/cov/mw-sync-cookie`)).text()).toBe("sync-cookie-ok");
    expect((await fetch(`${base}/cov/mw-sync-throw`)).status).toBe(500);
    expect(await (await fetch(`${base}/cov/mw-thenable`)).text()).toBe("custom-thenable");
    expect((await fetch(`${base}/cov/mw-broken-timed`)).status).toBe(500);
    expect((await fetch(`${base}/cov/mw-broken-untimed`)).status).toBe(500);
    // Let late timed-out promises settle and release their WheelSlots:
    await Bun.sleep(60);

    // Also verify via app.inject (HttpDispatcher.handleRoute & runChain paths):
    expect((await app.inject("/cov/zero-validate")).status).toBe(200);
    expect((await app.inject("/cov/zero-throw")).status).toBe(418);
    expect((await app.inject("/cov/zero-bad-json")).status).toBe(500);
    expect((await app.inject({ method: "POST", path: "/cov/mw-prefulfilled" })).status).toBe(200);
    expect((await app.inject("/cov/mw-sync-cookie")).status).toBe(200);
    expect((await app.inject("/cov/mw-sync-throw")).status).toBe(500);
    expect((await app.inject("/cov/mw-thenable")).status).toBe(200);

    // WebSocket upgrade reading query, cookies, ip, and SocketContext has/delete:
    const wsPayload = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new globalThis.WebSocket(`ws://127.0.0.1:${server.port}/cov-ws?room=alpha`, {
        headers: { cookie: "sid=hello%20ws" },
      });
      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        ws.send("bye");
        resolve(parsed);
      };
      ws.onerror = (e) => reject(e);
    });
    expect(wsPayload.had).toBe(true);
    expect(wsPayload.del).toBe(true);
    expect(wsPayload.data).toMatchObject({ q: "alpha", c: "hello ws" });

    // Exercise draining admission gate on Tier 1, Tier 2, Tier 3, unmatched 404, and app.inject:
    const inFlight = fetch(`${base}/cov/hold-drain`);
    await holdReady;
    const drainingPromise = app.drain();
    expect((await fetch(`${base}/cov/zero-validate`)).status).toBe(503);
    expect((await fetch(`${base}/cov/param-validate/7`)).status).toBe(503);
    expect((await fetch(`${base}/cov/mw-sync-cookie`)).status).toBe(503);
    expect((await fetch(`${base}/not-found-during-drain`)).status).toBe(503);
    expect((await app.inject("/cov/mw-sync-cookie")).status).toBe(503);
    releaseHold();
    expect((await inFlight).status).toBe(200);
    await drainingPromise;

    await app.close();
  });
});

describe("validation, input-parsers, response-serializer, schema, and typebox domain coverage", () => {
  test("decodeBody handles preset rawBody/parsedBody, binary, form, blank, and text payloads", async () => {
    const plainCtx = { parsedBody: { pre: true } } as unknown as HttpContext;
    const dummyReq = new Request("http://localhost/", { method: "POST" }) as Bun.BunRequest;
    expect(await decodeBody(dummyReq, false, undefined, plainCtx)).toEqual({ pre: true });

    // rawBody fast-paths:
    const mkRaw = (ct: string, textBody: string) => {
      const ctx = makeRequestContext("http://localhost/", {
        method: "POST",
        headers: { "content-type": ct },
      });
      ctx.setRawBody(new TextEncoder().encode(textBody));
      return ctx;
    };
    const binCtx = mkRaw("application/octet-stream", "abc");
    expect(await decodeBody(binCtx.request, false, undefined, binCtx)).toBeInstanceOf(Uint8Array);

    const blankJsonCtx = mkRaw("application/json", "   \n\t ");
    expect(await decodeBody(blankJsonCtx.request, false, undefined, blankJsonCtx)).toBeUndefined();

    const badJsonCtx = mkRaw("application/json", "{bad");
    await expect(decodeBody(badJsonCtx.request, false, undefined, badJsonCtx)).rejects.toThrow();

    const formCtx = mkRaw("application/x-www-form-urlencoded", "a=1&b=2");
    expect(await decodeBody(formCtx.request, false, undefined, formCtx)).toEqual({
      a: "1",
      b: "2",
    });

    const badMultiCtx = mkRaw("multipart/form-data; boundary=missing", "not-multipart");
    await expect(decodeBody(badMultiCtx.request, false, undefined, badMultiCtx)).rejects.toThrow();

    const txtRawCtx = mkRaw("text/plain", "hello");
    expect(await decodeBody(txtRawCtx.request, false, undefined, txtRawCtx)).toBe("hello");

    // Live stream paths without rawBody:
    const zeroLenReq = new Request("http://localhost/", {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": "0" },
      body: "",
    }) as Bun.BunRequest;
    expect(await decodeBody(zeroLenReq)).toBeUndefined();

    const binReq = new Request("http://localhost/", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([9, 8, 7]),
    }) as Bun.BunRequest;
    expect(await decodeBody(binReq)).toEqual(new Uint8Array([9, 8, 7]));

    const textReq = new Request("http://localhost/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "plain-body",
    }) as Bun.BunRequest;
    expect(await decodeBody(textReq)).toBe("plain-body");
  });

  test("compileJsonSchemaSerializer & compileResponseProcessor cover unions, refs, arrays, objects, and errors", () => {
    const schemaWithRefs = {
      $defs: {
        Tag: { type: "object", properties: { name: { type: "string" } } },
        Node: {
          type: "object",
          properties: {
            id: { type: "integer" },
            next: { $ref: "#/$defs/Node" },
          },
        },
      },
      allOf: [
        { $ref: "#/$defs/Tag" },
        {
          type: "object",
          properties: {
            count: { type: "number" },
            flag: { type: "boolean" },
            nil: { type: "null" },
            nullableTitle: { type: ["string", "null"] },
            onlyNull: { type: ["null"] },
            multiType: { type: ["string", "number"] },
            items: { type: "array", items: { type: "string" } },
            rawArr: { type: "array" },
            emptyObj: { type: "object", properties: {} },
            oneProp: { type: "object", properties: { a: { type: "string" } } },
            twoProp: {
              type: "object",
              properties: { a: { type: "string" }, b: { type: "number" } },
            },
            threeProp: {
              type: "object",
              properties: {
                a: { type: "string" },
                b: { type: "number" },
                c: { type: "boolean" },
              },
            },
            typedExtra: {
              type: "object",
              properties: { fixed: { type: "string" } },
              additionalProperties: { type: "number" },
            },
            node: { $ref: "#/$defs/Node" },
            badRef: { $ref: "http://external/ref" },
            patternObj: { type: "object", patternProperties: { "^x-": { type: "string" } } },
          },
        },
      ],
    };

    const encode = compileJsonSchemaSerializer(schemaWithRefs);
    const jsonStr = encode({
      name: "v1",
      secret: "stripped",
      count: Number.NaN,
      flag: "not-bool",
      nil: "not-null",
      nullableTitle: null,
      onlyNull: null,
      multiType: 42,
      items: ["a", 'b"c'],
      rawArr: [1, 2],
      emptyObj: { hidden: 1 },
      oneProp: { a: "x", hidden: 1 },
      twoProp: { b: 2, hidden: 1 },
      threeProp: { a: "x", b: 2, c: true, hidden: 1 },
      typedExtra: { fixed: "f", dynamicNum: 9 },
      node: { id: 1, next: { id: 2 } },
      badRef: { ok: 1 },
      patternObj: { "x-1": "a" },
    });
    const parsed = JSON.parse(jsonStr!);
    expect(parsed.name).toBe("v1");
    expect(parsed.secret).toBeUndefined();
    expect(parsed.count).toBeNull();
    expect(parsed.emptyObj).toEqual({});
    expect(parsed.oneProp).toEqual({ a: "x" });
    expect(parsed.twoProp).toEqual({ b: 2 });
    expect(parsed.threeProp).toEqual({ a: "x", b: 2, c: true });
    expect(parsed.typedExtra).toEqual({ fixed: "f", dynamicNum: 9 });

    // Non-object fallbacks on 0/1/2/3-prop and array encoders:
    expect(compileJsonSchemaSerializer({ type: "object", properties: {} })(null)).toBe("null");
    expect(
      compileJsonSchemaSerializer({ type: "object", properties: { a: { type: "string" } } })(null),
    ).toBe("null");
    expect(
      compileJsonSchemaSerializer({
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" } },
      })({}),
    ).toBe("{}");
    expect(compileJsonSchemaSerializer({ type: "array", items: { type: "number" } })([])).toBe(
      "[]",
    );
    expect(
      compileJsonSchemaSerializer({ type: "array", items: { type: "number" } })("not-arr"),
    ).toBe('"not-arr"');

    // Discriminated & non-discriminated unions:
    const discUnion = compileJsonSchemaSerializer({
      oneOf: [
        { type: "null" },
        {
          type: "object",
          properties: { kind: { const: "a" }, aVal: { type: "string" } },
        },
        {
          type: "object",
          properties: { kind: { enum: ["b"] }, bVal: { type: "number" } },
        },
      ],
    });
    expect(discUnion(null)).toBe("null");
    expect(discUnion("str")).toBe('"str"');
    expect(JSON.parse(discUnion({ kind: "a", aVal: "hi", secret: 1 })!)).toEqual({
      kind: "a",
      aVal: "hi",
    });
    expect(JSON.parse(discUnion({ kind: "b", bVal: 5, secret: 1 })!)).toEqual({
      kind: "b",
      bVal: 5,
    });
    expect(JSON.parse(discUnion({ kind: "unknown", aVal: "fallback", secret: 1 })!)).toEqual({
      kind: "unknown",
      aVal: "fallback",
    });

    const nonDiscUnion = compileJsonSchemaSerializer({
      anyOf: [
        { type: "null" },
        { type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
        { type: "object", properties: { b: { type: "number" } } },
      ],
    });
    expect(nonDiscUnion(null)).toBe("null");
    expect(JSON.parse(nonDiscUnion({ a: "1", extra: true })!)).toEqual({ a: "1", extra: true });

    const primUnion = compileJsonSchemaSerializer({
      anyOf: [{ type: "string" }, { type: "number" }],
    });
    expect(primUnion("ok")).toBe('"ok"');

    // compileResponseProcessor invalid adapter result & multi-status map:
    const badRespAdapter = createSchemaAdapter(() => null as never);
    const proc = compileResponseProcessor(badRespAdapter, "validate", undefined, 200, false)!;
    const ctx = makeRequestContext();
    expect(() => proc.processAndSerialize!({ a: 1 }, 200, ctx)).toThrow(HttpError);

    const emptyObjAdapter = createSchemaAdapter(() => ({}) as never);
    const proc2 = compileResponseProcessor(emptyObjAdapter, "validate", undefined, 200, false)!;
    expect(() => proc2.processAndSerialize!({ a: 1 }, 200, ctx)).toThrow(HttpError);

    const multiProc = compileResponseProcessor(
      {
        200: stdSchema((v) => ({ value: v }), {
          type: "object",
          properties: { a: { type: "number" } },
        }),
        201: stdSchema((v) => ({ value: v }), {
          type: "object",
          properties: { b: { type: "number" } },
        }),
      },
      "validate",
      undefined,
      200,
      false,
    )!;
    expect(multiProc.processAndSerialize!({ b: 2, extra: 9 }, 201, ctx)).toBe('{"b":2}');
    expect(multiProc.processAndSerialize!({ b: 2 }, 202, ctx)).toBeNull();
  });

  test("route-validator async params/query/headers/body & directValidationResponse paths", async () => {
    const asyncParams = stdSchema(async (v) => ({ value: v }));
    const asyncQuery = stdSchema(async (v) => ({ value: v }));
    const asyncHeaders = stdSchema(async (v) => ({ value: v }));
    const failAsyncQuery = stdSchema(async () => ({ issues: [{ message: "bad q" }] }));
    const syncParamsOk = stdSchema((v) => ({ value: v }));
    const failSyncBody = stdSchema(() => ({ issues: [{ message: "bad body" }] }));

    const ctx = makeRequestContext("http://localhost/items/42?page=2", {
      method: "POST",
      headers: { "content-type": "application/json", "x-h": "1" },
      body: '{"x":1}',
    });

    const fullAsync = await validateRouteInput(
      { params: asyncParams, query: asyncQuery, headers: asyncHeaders },
      ctx,
    );
    expect(fullAsync.params).toEqual({ id: "42" });

    const qStartAsync = await compileRouteValidator({
      params: syncParamsOk,
      query: asyncQuery,
      headers: asyncHeaders,
    })(ctx);
    expect(qStartAsync.query).toEqual({ page: "2" });

    const hStartAsync = await compileRouteValidator({
      params: syncParamsOk,
      query: stdSchema((v) => ({ value: v })),
      headers: asyncHeaders,
    })(ctx);
    expect(hStartAsync.headers).toBeDefined();

    // compileSyncInputRouteInvoker async branches:
    const mkFb = compileHandlerInputFactory(true, true, false, false);
    const pOnlyAsync = compileSyncInputRouteInvoker(
      { params: asyncParams },
      (inp) => inp.params,
      mkFb,
      true,
    )!;
    expect(await pOnlyAsync(ctx)).toEqual({ id: "42" });

    const qOnlyAsync = compileSyncInputRouteInvoker(
      { query: asyncQuery },
      (inp) => inp.query,
      mkFb,
      true,
    )!;
    expect(await qOnlyAsync(ctx)).toEqual({ page: "2" });

    const pqBothAsync = compileSyncInputRouteInvoker(
      { params: asyncParams, query: asyncQuery },
      (inp) => inp.valid,
      mkFb,
      true,
    )!;
    expect(await pqBothAsync(ctx)).toEqual({ params: { id: "42" }, query: { page: "2" } });

    const pqSecondAsyncFail = compileSyncInputRouteInvoker(
      { params: syncParamsOk, query: failAsyncQuery },
      (inp) => inp.valid,
      mkFb,
      false,
    )!;
    await expect(Promise.resolve(pqSecondAsyncFail(ctx))).rejects.toThrow(HttpValidationError);

    // compileBodyOnlyRouteInvoker direct 400 response on decode error & schema issue:
    const badBodyCtx = makeRequestContext("http://localhost/items/42", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{broken",
    });
    const bodyInvokerDirect = compileBodyOnlyRouteInvoker(
      { body: failSyncBody },
      () => ({ ok: true }),
      true,
    );
    const decodeErrRes = (await bodyInvokerDirect(badBodyCtx)) as Response;
    expect(decodeErrRes.status).toBe(400);

    const validJsonCtx = makeRequestContext("http://localhost/items/42", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"x":1}',
    });
    const issueRes = (await bodyInvokerDirect(validJsonCtx)) as Response;
    expect(issueRes.status).toBe(400);
  });

  test("schema assertions, vendor converters, and TypeBox transform error handling", () => {
    expect(() => assertRouteSchemas({ path: 123 as never })).toThrow(HttpDefinitionError);
    expect(() =>
      assertRouteSchemas({ response: { 999: stdSchema((v) => ({ value: v })) } }),
    ).toThrow(HttpDefinitionError);
    expect(() => assertRouteSchemas({ response: 123 as never })).toThrow(HttpDefinitionError);
    expect(() => assertRouteSchemas({ limits: [] as never })).toThrow(HttpDefinitionError);
    expect(() => assertRouteSchemas({ limits: { maxFiles: -1 } })).toThrow(HttpDefinitionError);
    expect(() => assertRouteSchemas({ limits: { allowedMimeTypes: [""] } })).toThrow(
      HttpDefinitionError,
    );

    expect(() => registerJsonSchemaConverter("", () => undefined)).toThrow(HttpDefinitionError);
    expect(() => registerJsonSchemaConverter("v", "bad" as never)).toThrow(HttpDefinitionError);

    const unreg = registerJsonSchemaConverter("throwing-vendor", () => {
      throw new Error("vendor-fail");
    });
    const fallbackSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "throwing-vendor",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          input: () => {
            throw new Error("std-conv-fail");
          },
        },
      },
      toJSONSchema() {
        return { type: "string" };
      },
    };
    expect(extractJsonSchema(fallbackSchema, "output")).toEqual({ type: "string" });
    unreg();

    // TypeBox transform throwing inside Decode:
    const PositiveCodec = Type.Transform(Type.String())
      .Decode((s) => {
        if (s === "boom") throw new Error("decode-exploded");
        return Number(s);
      })
      .Encode((n) => String(n));
    const adapter = typebox(PositiveCodec);
    const failed = adapter.validate("boom", {
      source: "body",
      request: new Request("http://localhost/") as Bun.BunRequest,
      route: makeRequestContext().route,
    }) as { issues?: readonly { message: string }[] };
    expect(failed.issues?.[0]?.message).toContain("decode-exploded");

    // Also test Decode throw after Value.Convert coercion (number -> string -> "boom"):
    const CoercedCodec = Type.Transform(Type.String())
      .Decode((s) => {
        if (s === "404") throw new Error("post-convert-boom");
        return s;
      })
      .Encode((s) => s);
    const coercedAdapter = typebox(CoercedCodec);
    const failedAfterConvert = coercedAdapter.validate(404, {
      source: "query",
      request: new Request("http://localhost/") as Bun.BunRequest,
      route: makeRequestContext().route,
    }) as { issues?: readonly { message: string }[] };
    expect(failedAfterConvert.issues?.[0]?.message).toContain("post-convert-boom");
  });
});
