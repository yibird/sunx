import { describe, expect, it } from "bun:test";
import type { HttpContext, RouteInfo } from "@sunxjs/http";
import {
  buildStorageKey,
  computeRequestFingerprint,
  createIdempotencyMiddleware,
  createIdempotencyService,
  getIdempotencyMetadata,
  IDEMPOTENCY_METADATA_KEY,
  IdempotencyConfigurationError,
  IdempotencyModule,
  Idempotent,
  normalizeIdempotencyKey,
  SkipIdempotency,
  type IdempotentOptions,
} from "../index.ts";
import {
  attachResponseHeaders,
  deserializeHttpResponse,
  serializeHttpResponse,
} from "../src/fingerprint.ts";

function makeContext(url: string, init: RequestInit = {}, routeMeta?: RouteInfo): HttpContext {
  const req = new Request(url, init) as unknown as HttpContext["req"];
  const parsedUrl = new URL(url);
  const route: RouteInfo =
    routeMeta ??
    Object.freeze({
      method: (init.method ?? "POST") as HttpContext["method"],
      path: parsedUrl.pathname,
      controller: "TestController",
      handler: "handle",
      module: "TestModule",
      metadata: new Map(),
      sse: false,
    });

  const state = new Map<symbol, unknown>();
  return {
    req,
    request: req,
    method: route.method,
    path: parsedUrl.pathname,
    params: {},
    query: parsedUrl.searchParams,
    headers: req.headers,
    rawParams: {},
    searchParams: parsedUrl.searchParams,
    requestHeaders: req.headers,
    route,
    state,
    get: <T>(key: symbol) => state.get(key) as T | undefined,
    has: (key: symbol) => state.has(key),
    set: <T>(key: symbol, value: T) => {
      state.set(key, value);
    },
    delete: (key: symbol) => state.delete(key),
    ip: undefined,
    cookies: {} as HttpContext["cookies"],
    session: {} as HttpContext["session"],
    signal: req.signal,
    onAbort: (listener) => {
      req.signal.addEventListener("abort", listener, { once: true });
      return () => req.signal.removeEventListener("abort", listener);
    },
    scope: {} as HttpContext["scope"],
    abort() {},
    json: (v, i) => Response.json(v, i),
    text: (v, i) => new Response(v, i),
    html: (v, i) => new Response(v, i),
    redirect: (u, s = 302) => Response.redirect(u, s),
    noContent: (i) => new Response(null, { ...i, status: 204 }),
  };
}

/** 构造带 `@Idempotent` 元数据与指定路由模板的上下文，用于独立驱动 `IdempotencyMiddleware`。 */
function makeIdempotentContext(
  url: string,
  routeTemplate: string,
  options: IdempotentOptions = {},
  init: RequestInit = {},
): HttpContext {
  const ctx = makeContext(url, init);
  const metadata = new Map<symbol, unknown>([
    [IDEMPOTENCY_METADATA_KEY as symbol, Object.freeze({ ...options })],
  ]);
  return {
    ...ctx,
    route: { ...ctx.route, path: routeTemplate, metadata } as unknown as RouteInfo,
  };
}

describe("@Idempotent decorator, module validation & fingerprint utilities", () => {
  it("validates @Idempotent options eagerly at decoration time", () => {
    expect(() => Idempotent(null as never)).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ key: "not-a-fn" as never })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ header: "   " })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ keyPrefix: "bad prefix" })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ scopeByRoute: "yes" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ required: 1 as never })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ ttlMs: 0 })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ lockTtlMs: -1 })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ renewIntervalMs: -1 })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ retryAfterSeconds: -1 })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ mode: "invalid" as never })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ onConflict: "invalid" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ failureMode: "invalid" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ fingerprint: "invalid" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ shouldCacheStatus: "invalid" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ onResponseTooLarge: "invalid" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ ignoredResponseHeaders: "x" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ allowedResponseHeaders: "x" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ exposeReplayedHeader: "x" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => Idempotent({ replayedHeader: "" })).toThrow(IdempotencyConfigurationError);
    expect(() => Idempotent({ exposeKeyHeader: "x" as never })).toThrow(
      IdempotencyConfigurationError,
    );
  });

  it("validates IdempotencyModule.forRootAsync options eagerly", () => {
    expect(() => IdempotencyModule.forRootAsync(null as never)).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => IdempotencyModule.forRootAsync({} as never)).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() =>
      IdempotencyModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never }),
    ).toThrow(IdempotencyConfigurationError);
    expect(() =>
      IdempotencyModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
    ).toThrow(IdempotencyConfigurationError);
  });

  it("computes deterministic request fingerprints including query sorting and bounded body truncation", async () => {
    const ctxA = makeContext("http://example.com/pay?z=2&a=1", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ amount: 100 }),
    });
    const ctxB = makeContext("http://example.com/pay?a=1&z=2", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 100 }),
    });
    const ctxC = makeContext("http://example.com/pay?a=1&z=2", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 200 }),
    });

    const fpA = await computeRequestFingerprint(ctxA, 1024);
    const fpB = await computeRequestFingerprint(ctxB, 1024);
    const fpC = await computeRequestFingerprint(ctxC, 1024);
    expect(fpA).toBe(fpB);
    expect(fpA).not.toBe(fpC);
    // 原始请求体未被消费
    expect(ctxA.req.bodyUsed).toBe(false);

    // 超出 maxBodyBytes 时截断读取且不报错
    const bigCtx = makeContext("http://example.com/upload", {
      method: "POST",
      body: "a".repeat(200),
    });
    const fpBig = await computeRequestFingerprint(bigCtx, 32);
    expect(fpBig.length).toBe(64);
    expect(bigCtx.req.bodyUsed).toBe(false);
  });

  it("normalizes keys, builds scoped storage keys, filters response headers and handles immutable responses", async () => {
    expect(normalizeIdempotencyKey("  abc-1  ", 64)).toBe("abc-1");
    expect(
      buildStorageKey({
        rawKey: "k1",
        keyPrefix: "orders",
        routeScope: "POST:/orders",
      }),
    ).toBe("orders:POST:/orders:k1");

    const resp = new Response("hello", {
      status: 201,
      headers: {
        "content-type": "text/plain",
        "x-keep": "yes",
        "x-drop": "no",
        "set-cookie": "a=1",
      },
    });
    const ser = await serializeHttpResponse(resp, {
      maxResponseBytes: 1024,
      ignoredHeaders: new Set(["set-cookie", "x-drop"]),
      allowedHeaders: new Set(["content-type", "x-keep", "x-drop"]),
    });
    expect(ser.tooLarge).toBe(false);
    if (!ser.tooLarge) {
      const restored = deserializeHttpResponse(ser.serialized, [["Idempotency-Replayed", "true"]]);
      expect(restored.status).toBe(201);
      expect(restored.headers.get("x-keep")).toBe("yes");
      expect(restored.headers.get("x-drop")).toBeNull();
      expect(restored.headers.get("set-cookie")).toBeNull();
      expect(restored.headers.get("idempotency-replayed")).toBe("true");
      expect(await restored.text()).toBe("hello");
    }

    // Response.redirect 返回不可变 headers，attachResponseHeaders 应安全克隆
    const redirectResp = Response.redirect("https://example.com/next", 302);
    const tagged = attachResponseHeaders(redirectResp, [["Idempotency-Key", "r1"]]);
    expect(tagged.status).toBe(302);
    expect(tagged.headers.get("idempotency-key")).toBe("r1");
  });

  it("allows standalone createIdempotencyMiddleware and getIdempotencyMetadata inspection", async () => {
    const service = createIdempotencyService();
    const mw = createIdempotencyMiddleware(service, { header: "X-Idem" });
    const plainCtx = makeContext("http://example.com/plain", { method: "GET" });
    expect(getIdempotencyMetadata(plainCtx.route)).toBeUndefined();

    const res = await mw.handle(plainCtx, async () => new Response("plain", { status: 200 }));
    expect(await res.text()).toBe("plain");

    // 确认 @SkipIdempotency 返回可用方法装饰器
    expect(typeof SkipIdempotency()).toBe("function");
    await service.close();
  });

  it("releases the lock when response serialization throws instead of leaking it until lockTtlMs", async () => {
    const service = createIdempotencyService({ lockTtlMs: 30_000 });
    const mw = createIdempotencyMiddleware(service);
    const ctx = makeIdempotentContext(
      "http://example.com/pay",
      "/pay",
      {},
      { method: "POST", headers: { "idempotency-key": "k1" } },
    );

    let runs = 0;
    const brokenStream = (): Response => {
      runs += 1;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("body stream boom"));
          },
        }),
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    };

    await expect(mw.handle(ctx, async () => brokenStream())).rejects.toThrow("body stream boom");
    expect(runs).toBe(1);
    // 锁必须立即释放：否则该 Key 会被持有 30s，期间所有重试都只能拿到 409
    expect(await service.get("POST:/pay:k1")).toBeUndefined();

    // 重试可以重新执行（不再是 409）
    let retryRuns = 0;
    const retried = await mw.handle(ctx, async () => {
      retryRuns += 1;
      return Response.json({ ok: true }, { status: 201 });
    });
    expect(retried.status).toBe(201);
    expect(retryRuns).toBe(1);
    expect(runs).toBe(1);
    expect((await service.get("POST:/pay:k1"))?.state).toBe("completed");

    await service.close();
  });
});
