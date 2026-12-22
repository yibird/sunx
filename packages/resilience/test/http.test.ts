import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpError,
  HttpFactory,
  HttpModule,
  HttpStatus,
  type HttpContext,
  type RouteInfo,
} from "@sunxjs/http";
import {
  BulkheadRejectedError,
  circuitBreaker,
  CircuitOpenError,
  createResilienceRegistry,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceStoreError,
  ResilienceTimeoutError,
} from "../index.ts";
import {
  Bulkhead,
  CircuitBreaker,
  defaultHttpRateLimitKey,
  httpRateLimit,
  httpResilience,
  RateLimit,
  resilienceErrorToHttp,
  Timeout,
  UseResilience,
} from "../src/http/index.ts";

function createMockContext(
  route: RouteInfo,
  options: {
    readonly ip?: string;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
  } = {},
): HttpContext {
  const ac = new AbortController();
  const headers = new Headers(options.headers);
  const state = new Map<symbol, unknown>();
  const ctx = {
    req: new Request(`http://localhost${route.path}`, { method: route.method, headers }) as never,
    request: new Request(`http://localhost${route.path}`, {
      method: route.method,
      headers,
    }) as never,
    method: route.method,
    path: route.path,
    params: {},
    query: new URLSearchParams(),
    headers,
    route,
    state,
    get: <T>(key: symbol) => state.get(key) as T | undefined,
    set: <T>(key: symbol, value: T) => {
      state.set(key, value);
    },
    cookies: {} as never,
    ip: options.ip,
    signal: options.signal ?? ac.signal,
    onAbort: () => () => undefined,
    scope: {} as never,
    abort: (reason?: unknown) => ac.abort(reason),
    json: (v: unknown, init?: ResponseInit) => Response.json(v, init),
    text: (v: string, init?: ResponseInit) => new Response(v, init),
    html: (v: string, init?: ResponseInit) => new Response(v, init),
    redirect: (url: string, status = 302) => Response.redirect(url, status),
    noContent: (init?: ResponseInit) => new Response(null, { ...init, status: 204 }),
  };
  return ctx as unknown as HttpContext;
}

describe("@sunxjs/resilience/http", () => {
  test("resilienceErrorToHttp maps resilience errors to 429 / 503 / 504 with Retry-After headers", () => {
    const rl = resilienceErrorToHttp(
      new RateLimitExceededError({
        limit: 10,
        remaining: 0,
        resetAt: Date.now() + 5000,
        retryAfterMs: 2500,
        key: "ip:1",
        policyName: "api",
      }),
      "both",
    );
    expect(rl).toBeInstanceOf(HttpError);
    expect(rl!.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(rl!.cause).toBeInstanceOf(RateLimitExceededError);
    const rlHeaders = new Headers(rl!.headers);
    expect(rlHeaders.get("retry-after")).toBe("3");
    expect(rlHeaders.get("ratelimit-limit")).toBe("10");
    expect(rlHeaders.get("x-ratelimit-limit")).toBe("10");

    const cb = resilienceErrorToHttp(
      new CircuitOpenError({ state: "open", retryAfterMs: 4200, policyName: "pay" }),
    );
    expect(cb!.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(new Headers(cb!.headers).get("retry-after")).toBe("5");

    const bh = resilienceErrorToHttp(
      new BulkheadRejectedError({ maxConcurrent: 2, maxQueue: 0, policyName: "db" }),
    );
    expect(bh!.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);

    const to = resilienceErrorToHttp(new ResilienceTimeoutError(500, "search"));
    expect(to!.status).toBe(HttpStatus.GATEWAY_TIMEOUT);

    const st = resilienceErrorToHttp(new ResilienceStoreError("redis", "consume", "err"));
    expect(st!.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(st!.expose).toBe(false);

    const cl = resilienceErrorToHttp(new ResilienceClosedError());
    expect(cl!.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);

    expect(resilienceErrorToHttp(new Error("generic"))).toBeUndefined();
  });

  test("httpRateLimit attaches RateLimit headers, skips configured routes, and supports custom onRejected", async () => {
    const route: RouteInfo = Object.freeze({
      method: "GET",
      path: "/items",
      controller: "ItemsController",
      handler: "list",
      module: "App",
      metadata: new Map(),
      sse: false,
    });

    const mw = httpRateLimit({
      limiter: { name: "items-rl", limit: 2, windowMs: 1000 },
      headers: "standard",
      skip: (ctx) => ctx.headers.get("x-internal") === "1",
    });

    const ctx1 = createMockContext(route, { ip: "10.0.0.1" });
    const res1 = await mw.handle(ctx1, async () => Response.json({ ok: true }));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("ratelimit-limit")).toBe("2");
    expect(res1.headers.get("ratelimit-remaining")).toBe("1");

    // 不可变响应头（Response.redirect）也能安全克隆附加头
    const res2 = await mw.handle(ctx1, async () => Response.redirect("https://example.com", 302));
    expect(res2.status).toBe(302);
    expect(res2.headers.get("ratelimit-remaining")).toBe("0");

    // 第 3 次超限抛出 429 HttpError
    await expect(mw.handle(ctx1, async () => Response.json({ ok: true }))).rejects.toMatchObject({
      status: 429,
      cause: expect.any(RateLimitExceededError),
    });

    // skip 放行
    const skippedCtx = createMockContext(route, { ip: "10.0.0.1", headers: { "x-internal": "1" } });
    const skippedRes = await mw.handle(skippedCtx, async () => Response.json({ skipped: true }));
    expect(skippedRes.status).toBe(200);

    // 自定义 onRejected
    const customMw = httpRateLimit({
      limiter: { limit: 1, windowMs: 1000 },
      headers: "legacy",
      onRejected: (_ctx, decision) =>
        Response.json({ retryAfterMs: decision.retryAfterMs }, { status: 429 }),
    });
    await customMw.handle(
      createMockContext(route, { ip: "1.2.3.4" }),
      async () => new Response("ok"),
    );
    const rejectedRes = await customMw.handle(
      createMockContext(route, { ip: "1.2.3.4" }),
      async () => new Response("ok"),
    );
    expect(rejectedRes.status).toBe(429);
    expect(rejectedRes.headers.get("x-ratelimit-limit")).toBe("1");
    expect(rejectedRes.headers.get("retry-after")).toBeTruthy();

    expect(
      defaultHttpRateLimitKey(
        createMockContext(route, { headers: { "x-forwarded-for": "9.9.9.9, 1.1.1.1" } }),
      ),
    ).toBe("GET:/items:9.9.9.9");
    expect(() => httpRateLimit(null as never)).toThrow(ResilienceConfigurationError);
  });

  test("httpResilience reads @UseResilience, @RateLimit, @CircuitBreaker, @Bulkhead, @Timeout decorators", async () => {
    const registry = createResilienceRegistry({
      policies: {
        strictBreaker: (hooks) =>
          circuitBreaker({ ...hooks, name: "strictBreaker", failureThreshold: 1 }),
      },
    });

    @Controller("/orders")
    class OrdersController {
      @Get("/limited")
      @RateLimit({ limit: 1, windowMs: 1000 })
      limited() {
        return { ok: true };
      }

      @Get("/protected")
      @UseResilience("strictBreaker")
      protectedRoute() {
        return { ok: true };
      }

      @Get("/combo")
      @CircuitBreaker({ failureThreshold: 3 })
      @Bulkhead({ maxConcurrent: 1, maxQueue: 0 })
      @Timeout(15)
      combo() {
        return { ok: true };
      }

      @Get("/plain")
      plain() {
        return { ok: true };
      }
    }

    await using app = await HttpFactory.create(
      defineModule({
        name: "Orders",
        imports: [HttpModule.forRoot()],
        providers: [OrdersController],
      }),
    );
    await app.server.bootstrap();
    const routes = app.server.routes;
    const byPath = new Map(routes.map((r) => [r.path, r]));

    const mw = httpResilience({ registry });

    // 1. @RateLimit 路由
    const limitedRoute = byPath.get("/orders/limited")!;
    const ctxLimited = createMockContext(limitedRoute, { ip: "127.0.0.1" });
    expect((await mw.handle(ctxLimited, async () => Response.json({ ok: 1 }))).status).toBe(200);
    await expect(mw.handle(ctxLimited, async () => Response.json({ ok: 2 }))).rejects.toMatchObject(
      {
        status: 429,
      },
    );

    // 2. @UseResilience("strictBreaker") 路由
    const protectedRoute = byPath.get("/orders/protected")!;
    const ctxProtected = createMockContext(protectedRoute, { ip: "127.0.0.1" });
    await expect(
      mw.handle(ctxProtected, async () => {
        throw new Error("downstream crash");
      }),
    ).rejects.toThrow("downstream crash");
    // 熔断打开后自动映射为 503 HttpError
    await expect(
      mw.handle(ctxProtected, async () => Response.json({ ok: true })),
    ).rejects.toMatchObject({
      status: 503,
      cause: expect.any(CircuitOpenError),
    });

    // 3. @Timeout + @Bulkhead 路由
    const comboRoute = byPath.get("/orders/combo")!;
    const ctxCombo = createMockContext(comboRoute, { ip: "127.0.0.1" });
    await expect(
      mw.handle(ctxCombo, async () => {
        await Bun.sleep(40);
        return Response.json({ ok: true });
      }),
    ).rejects.toMatchObject({
      status: 504,
      cause: expect.any(ResilienceTimeoutError),
    });

    // 4. 无装饰器普通路由直接透传
    const plainRoute = byPath.get("/orders/plain")!;
    expect(
      (await mw.handle(createMockContext(plainRoute), async () => Response.json({ plain: true })))
        .status,
    ).toBe(200);

    // 未传 registry 却解析命名策略抛出配置错误
    const noRegMw = httpResilience();
    await expect(
      noRegMw.handle(ctxProtected, async () => new Response("ok")),
    ).rejects.toBeInstanceOf(ResilienceConfigurationError);

    await registry.close();
  });
});
