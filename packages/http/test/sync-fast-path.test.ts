import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  createStateKey,
  defineContextProperty,
  defineRouteSchemas,
  Get,
  HttpDefinitionError,
  HttpError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type HttpMiddleware,
  type HttpMiddlewareFn,
  type HttpNext,
  type HttpSyncNext,
  type RouteContext,
} from "../index.ts";
import { RequestContext } from "../src/context/index.ts";
import { composeMiddleware } from "../src/middleware/index.ts";
import { canIgnoreNext } from "../src/middleware/unpooled.ts";
import { RequestTracker } from "../src/server/tracker.ts";

const CUSTOM_EXT_KEY = createStateKey<{ readonly tag: string }>("sunx.test.ext");
defineContextProperty("customExt", CUSTOM_EXT_KEY);

declare module "../index.ts" {
  interface HttpContext {
    readonly customExt?: { readonly tag: string };
  }
}

function makeSyncHeaderMw(header: string, val: string): HttpMiddleware<true> {
  return {
    sync: true,
    handle(_ctx, next) {
      const out = next();
      if (out instanceof Response) {
        out.headers.set(header, val);
        return out;
      }
      return out.then((res) => {
        res.headers.set(header, val);
        return res;
      });
    },
  };
}

describe("sync: true zero-Promise middleware fast path & context extension hooks", () => {
  test("function middleware preserves the next contract for both modes", async () => {
    const modes: string[] = [];
    const normal: HttpMiddlewareFn = (_ctx, next) => {
      const pending: Promise<Response> = next();
      modes.push(pending instanceof Promise ? "promise" : "direct");
      return pending;
    };
    const direct: HttpMiddlewareFn<true> = Object.assign(
      (_ctx: HttpContext, next: HttpSyncNext) => {
        const result = next();
        modes.push(result instanceof Response ? "direct" : "promise");
        return result;
      },
      { sync: true as const },
    );
    const checkTypes = (next: Parameters<HttpMiddlewareFn<true>>[1]) => {
      // @ts-expect-error A synchronous downstream can return a Response immediately.
      const pending: Promise<Response> = next();
      return pending;
    };
    void checkTypes;

    @Controller("/mode")
    class ModeController {
      static readonly inject = [];
      @Get("/")
      read() {
        return "ok";
      }
    }
    await using app = await HttpFactory.create({
      providers: [ModeController],
      imports: [HttpModule.forRoot({ middleware: [normal, direct] })],
    });
    expect(await (await app.inject("/mode")).text()).toBe("ok");
    expect(modes).toEqual(["direct", "promise"]);
  });

  test("composeMiddleware & tracked RequestContext return synchronous Response (not Promise) across 1, 2, 3, and 4 sync middlewares", async () => {
    const dummyRoute = {
      method: "GET" as const,
      path: "/fast/ping",
      controller: "FastCtrl",
      handler: "ping",
      module: "AppMod",
      metadata: new Map(),
      sse: false,
    };
    const tracker = new RequestTracker<RequestContext>();

    for (const depth of [1, 2, 3, 4]) {
      const mws = Array.from({ length: depth }, (_, i) => makeSyncHeaderMw(`x-m${i}`, `${i}`));
      const chain = composeMiddleware(mws, (ctx) => ctx.json({ ok: true, depth }));

      // Both tracked and untracked contexts must return a synchronous Response.
      for (const tracked of [true, false]) {
        for (let run = 0; run < 5; run++) {
          const req = new Request("http://localhost/fast/ping") as never;
          const ctx = new RequestContext(req, dummyRoute);
          if (tracked) tracker.beginFast(ctx);
          const raw = chain(ctx);
          expect(raw instanceof Response).toBe(true);
          expect(raw instanceof Promise).toBe(false);
          if (tracked) tracker.finish(ctx);
          const res = raw as Response;
          for (let i = 0; i < depth; i++) {
            expect(res.headers.get(`x-m${i}`)).toBe(`${i}`);
          }
          expect(await res.json()).toEqual({ ok: true, depth });
        }
      }

      @Controller("/fast")
      class FastCtrl {
        @Get("/ping")
        ping() {
          return { ok: true, depth };
        }
      }

      @Module({
        imports: [
          HttpModule.forRoot({
            controllers: [FastCtrl],
            middleware: mws,
          }),
        ],
        providers: [FastCtrl],
      })
      class AppMod {}

      const app = await HttpFactory.create(AppMod);
      const res = await app.inject({ method: "GET", path: "/fast/ping" });
      for (let i = 0; i < depth; i++) {
        expect(res.headers.get(`x-m${i}`)).toBe(`${i}`);
      }
      expect(await res.json()).toEqual({ ok: true, depth });
      await app.close();
    }
  });

  test("mixed sync and non-sync (.then) middlewares interoperate and double next() still rejects", async () => {
    const legacyMw: HttpMiddleware<false> = {
      handle(_ctx, next) {
        return next().then((res) => {
          res.headers.set("x-legacy", "1");
          return res;
        });
      },
    };
    const doubleNextMw: HttpMiddleware<true> = {
      sync: true,
      async handle(_ctx, next) {
        await next();
        return next();
      },
    };

    @Controller("/mix")
    class MixCtrl {
      @Get("/ok")
      ok() {
        return { ok: true };
      }

      @Get("/twice")
      twice() {
        return { ok: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [MixCtrl],
          middleware: [
            makeSyncHeaderMw("x-outer", "a"),
            legacyMw,
            makeSyncHeaderMw("x-inner", "b"),
            {
              matchPaths: ["/mix/twice"],
              sync: true,
              handle: doubleNextMw.handle,
            },
          ],
        }),
      ],
      providers: [MixCtrl],
    })
    class MixMod {}

    const app = await HttpFactory.create(MixMod);
    const ok = await app.inject({ method: "GET", path: "/mix/ok" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-outer")).toBe("a");
    expect(ok.headers.get("x-legacy")).toBe("1");
    expect(ok.headers.get("x-inner")).toBe("b");

    const twice = await app.inject({ method: "GET", path: "/mix/twice" });
    expect(twice.status).toBe(500);
    await app.close();
  });

  test("setParsedBody, setRawBody, and defineContextProperty work on both HttpContext and validated Input", async () => {
    // Idempotent re-registration with same key succeeds; conflicting key throws
    defineContextProperty("customExt", CUSTOM_EXT_KEY);
    expect(() => defineContextProperty("customExt", createStateKey("other"))).toThrow(
      HttpDefinitionError,
    );
    expect(() => defineContextProperty("request", createStateKey("clash"))).toThrow(
      HttpDefinitionError,
    );

    const payloadSchema = createSchemaAdapter<{ name: string }>((val) => {
      if (val && typeof val === "object" && typeof (val as { name?: unknown }).name === "string")
        return { value: { name: (val as { name: string }).name } };
      return { issues: [{ message: "name required" }] };
    });
    const postParsed = defineRouteSchemas({ path: "/parsed", body: payloadSchema });
    const postRaw = defineRouteSchemas({ path: "/raw", body: payloadSchema });

    @Controller("/hooks")
    class HooksCtrl {
      @Post(postParsed)
      parsed(ctx: RouteContext<typeof postParsed>) {
        return { body: ctx.body, tag: (ctx as HttpContext).customExt?.tag };
      }

      @Post(postRaw)
      raw(ctx: RouteContext<typeof postRaw>) {
        return {
          body: ctx.body,
          rawLen: ctx.rawBody?.byteLength,
          tag: (ctx as HttpContext).customExt?.tag,
        };
      }
    }

    const hookMw: HttpMiddleware = {
      async handle(ctx, next) {
        ctx.set(CUSTOM_EXT_KEY, { tag: "verified" });
        if (ctx.path === "/hooks/parsed") {
          // Consume body stream first to prove setParsedBody bypasses req.bodyUsed error
          await ctx.request.arrayBuffer();
          ctx.setParsedBody?.({ name: "from-msgpack" });
        } else if (ctx.path === "/hooks/raw") {
          const bytes = new Uint8Array(await ctx.request.arrayBuffer());
          ctx.setRawBody?.(bytes);
        }
        return next();
      },
    };

    @Module({
      imports: [HttpModule.forRoot({ controllers: [HooksCtrl], middleware: [hookMw] })],
      providers: [HooksCtrl],
    })
    class HooksMod {}

    const app = await HttpFactory.create(HooksMod);
    const r1 = await app.inject({
      method: "POST",
      path: "/hooks/parsed",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(r1.status).toBe(201);
    expect(await r1.json()).toEqual({ body: { name: "from-msgpack" }, tag: "verified" });

    const r2 = await app.inject({
      method: "POST",
      path: "/hooks/raw",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "from-webhook" }),
    });
    expect(r2.status).toBe(201);
    expect(await r2.json()).toEqual({
      body: { name: "from-webhook" },
      rawLen: 23,
      tag: "verified",
    });
    await app.close();
  });
});

test("await-free async handlers and short-circuit middleware settle correctly on live native routes", async () => {
  const tailMw: HttpMiddleware = {
    async handle(_ctx, next) {
      const res = await next();
      res.headers.set("x-tail", "1");
      return res;
    },
  };
  const shortMw: HttpMiddleware = {
    matchPaths: ["/settle/short"],
    async handle() {
      const res = new Response("short");
      res.headers.set("x-short", "1");
      return res;
    },
  };
  const shortCtxMw: HttpMiddleware = {
    matchPaths: ["/settle/short-ctx"],
    async handle(ctx, _next) {
      return new Response("ctx:" + ctx.path);
    },
  };
  const delayedMw: HttpMiddleware = {
    matchPaths: ["/settle/short-delayed"],
    async handle(ctx, _next) {
      await Promise.resolve();
      return new Response("delayed:" + ctx.method);
    },
  };
  const shortSyncMw: HttpMiddleware = {
    matchPaths: ["/settle/short-sync"],
    handle(ctx, _next) {
      return new Response("sync:" + ctx.path);
    },
  };
  const shortErrMw: HttpMiddleware = {
    matchPaths: ["/settle/short-err"],
    async handle(_ctx, _next) {
      throw new HttpError(418, "short-circuit error");
    },
  };

  @Controller("/settle")
  class SettleCtrl {
    @Get("/async")
    async asyncObj() {
      return { ok: true };
    }

    @Get("/async-ctx")
    async asyncCtx(ctx: HttpContext) {
      return ctx.json({ ok: true });
    }

    @Get("/async-err")
    async asyncErr() {
      throw new HttpError(418, "teapot");
    }

    @Get("/short")
    short() {
      return { ok: true };
    }

    @Get("/short-ctx")
    shortCtx() {
      return { ok: true };
    }

    @Get("/short-delayed")
    shortDelayed() {
      return { ok: true };
    }

    @Get("/short-sync")
    shortSync() {
      return { ok: true };
    }

    @Get("/short-err")
    shortErr() {
      return { ok: true };
    }
  }

  @Module({
    imports: [
      HttpModule.forRoot({
        controllers: [SettleCtrl],
        middleware: [shortMw, shortCtxMw, delayedMw, shortSyncMw, shortErrMw, tailMw],
        server: { port: 0, hostname: "127.0.0.1" },
      }),
    ],
    providers: [SettleCtrl],
  })
  class SettleMod {}

  const app = await HttpFactory.create(SettleMod);
  const server = await app.listen();
  try {
    const base = server.url!;
    const r1 = await fetch(new URL("/settle/async", base));
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true });

    const r2 = await fetch(new URL("/settle/async-ctx", base));
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true });

    const r3 = await fetch(new URL("/settle/async-err", base));
    expect(r3.status).toBe(418);

    const r4 = await fetch(new URL("/settle/short", base));
    expect(r4.status).toBe(200);
    expect(r4.headers.get("x-short")).toBe("1");
    expect(r4.headers.get("x-tail")).toBeNull();
    expect(await r4.text()).toBe("short");

    const r5 = await fetch(new URL("/settle/short-ctx", base));
    expect(r5.status).toBe(200);
    expect(r5.headers.get("x-tail")).toBeNull();
    expect(await r5.text()).toBe("ctx:/settle/short-ctx");

    const r6 = await fetch(new URL("/settle/short-delayed", base));
    expect(r6.status).toBe(200);
    expect(r6.headers.get("x-tail")).toBeNull();
    expect(await r6.text()).toBe("delayed:GET");

    const r7 = await fetch(new URL("/settle/short-sync", base));
    expect(r7.status).toBe(200);
    expect(r7.headers.get("x-tail")).toBeNull();
    expect(await r7.text()).toBe("sync:/settle/short-sync");

    const r8 = await fetch(new URL("/settle/short-err", base));
    expect(r8.status).toBe(418);

    expect(server.activeRequests).toBe(0);
  } finally {
    await server.close();
  }
});

test("canIgnoreNext only matches middleware that cannot access next()", () => {
  const ignoreAsync = async (_ctx: HttpContext, _next: HttpNext) => new Response("x");
  expect(canIgnoreNext(ignoreAsync)).toBe(true);
  const ignorePlain = function (_ctx: HttpContext, _next: HttpNext) {
    return new Response("x");
  };
  expect(canIgnoreNext(ignorePlain)).toBe(true);
  const singleParam = (ctx: HttpContext) => new Response(ctx.path);
  expect(canIgnoreNext(singleParam)).toBe(true);

  const usesNext = async (_ctx: HttpContext, next: HttpNext) => next();
  expect(canIgnoreNext(usesNext)).toBe(false);
  const aliasNext = async (_ctx: HttpContext, n: HttpNext) => n();
  expect(canIgnoreNext(aliasNext)).toBe(false);
  const viaArguments = function (_ctx: HttpContext, _next: HttpNext) {
    const key = "arguments";
    return (globalThis as unknown as Record<string, unknown>)[key];
  };
  expect(canIgnoreNext(viaArguments)).toBe(false);
  const viaEval = function (_ctx: HttpContext, _next: HttpNext) {
    const key = "eval";
    return (globalThis as unknown as Record<string, unknown>)[key];
  };
  expect(canIgnoreNext(viaEval)).toBe(false);
  const destructured = function (_ctx: HttpContext, { next }: { next: HttpNext }) {
    return next();
  };
  expect(canIgnoreNext(destructured)).toBe(false);
  const defaults = function (_ctx: HttpContext, next = async () => new Response("x")) {
    return next();
  };
  expect(canIgnoreNext(defaults)).toBe(false);
  const rest = function (_ctx: HttpContext, ...args: HttpNext[]) {
    return args[0]!();
  };
  expect(canIgnoreNext(rest)).toBe(false);
});
