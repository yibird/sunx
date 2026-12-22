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
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
  type RouteContext,
} from "../index.ts";
import { RequestContext } from "../src/context/index.ts";
import { composeMiddleware } from "../src/middleware/index.ts";
import { RequestTracker } from "../src/server/tracker.ts";

const CUSTOM_EXT_KEY = createStateKey<{ readonly tag: string }>("sunx.test.ext");
defineContextProperty("customExt", CUSTOM_EXT_KEY);

declare module "../index.ts" {
  interface HttpContext {
    readonly customExt?: { readonly tag: string };
  }
}

function makeSyncHeaderMw(header: string, val: string): HttpMiddleware {
  return {
    sync: true,
    handle(_ctx, next) {
      const out = (next as HttpSyncNext)();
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

      // Both tracked (pooled Chain1Slot..Chain3Slot) and untracked (unpooled) must return sync Response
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
    const legacyMw: HttpMiddleware = {
      handle(_ctx, next) {
        return next().then((res) => {
          res.headers.set("x-legacy", "1");
          return res;
        });
      },
    };
    const doubleNextMw: HttpMiddleware = {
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
