import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, type HttpContext } from "@sunxjs/http";
import {
  bulkhead,
  circuitBreaker,
  compose,
  createResilienceRegistry,
  MemoryRateLimitStore,
  ResilienceClosedError,
  timeout,
} from "../index.ts";
import { CircuitBreaker, httpResilience, RateLimit } from "../src/http/index.ts";

describe("@sunxjs/resilience regressions", () => {
  test("MemoryRateLimitStore bounds expiry probing and refreshes LRU order on hit", async () => {
    let now = 1_000;
    const store = new MemoryRateLimitStore({ maxKeys: 3, clock: { now: () => now } });
    await store.consume({
      key: "a",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    await store.consume({
      key: "b",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    await store.consume({
      key: "c",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    // 命中 a，使其变为 MRU；插入 d 应淘汰最旧的 b
    await store.consume({
      key: "a",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    await store.consume({
      key: "d",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    expect(store.size).toBe(3);
    // a 仍保留在窗口内（已消费 2 -> remaining 7）
    const hitA = await store.consume({
      key: "a",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    expect(hitA.remaining).toBe(7);

    // 过期后插入新键可触发有界探测清理
    now = 5_000;
    await store.consume({
      key: "e",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    expect(store.size).toBeLessThanOrEqual(3);
    store.close();
  });

  test("BulkheadPolicy intrusive linked list preserves FIFO order with middle abort and timeout removal", async () => {
    const bh = bulkhead({ name: "ll", maxConcurrent: 1, maxQueue: 4, queueTimeoutMs: 40 });
    const started: string[] = [];
    let releaseHolder!: () => void;

    const holder = bh.execute(
      () =>
        new Promise<string>((resolve) => {
          started.push("holder");
          releaseHolder = () => resolve("holder");
        }),
    );

    const p1 = bh.execute(() => {
      started.push("1");
      return "1";
    });
    const ac = new AbortController();
    const p2 = bh.execute(
      () => {
        started.push("2");
        return "2";
      },
      { signal: ac.signal },
    );
    const p3 = bh.execute(() => {
      started.push("3");
      return "3";
    });

    expect(bh.stats().queued).toBe(3);
    ac.abort(new Error("mid-cancel"));
    await expect(p2).rejects.toThrow("mid-cancel");
    expect(bh.stats().queued).toBe(2);

    releaseHolder();
    expect(await Promise.all([holder, p1, p3])).toEqual(["holder", "1", "3"]);
    expect(started).toEqual(["holder", "1", "3"]);
    expect(bh.stats().active).toBe(0);
    expect(bh.stats().queued).toBe(0);
  });

  test("httpResilience attaches RateLimit-* headers on 2xx with ResilienceClock, skips lazy ip/signal, and disposes owned policies", async () => {
    const now = 10_000;
    const clock = { now: () => now };
    const registry = createResilienceRegistry({ clock });

    @Controller("/api")
    class ApiController {
      @Get("/limited")
      @RateLimit({ limit: 2, windowMs: 5_000 })
      limited() {
        return { ok: true };
      }

      @Get("/cb")
      @CircuitBreaker({ failureThreshold: 2 })
      cb() {
        return { ok: true };
      }
    }

    await using app = await HttpFactory.create(
      defineModule({
        name: "Api",
        imports: [HttpModule.forRoot()],
        providers: [ApiController],
      }),
    );
    await app.server.bootstrap();
    const routes = app.server.routes;
    const byPath = new Map(routes.map((r) => [r.path, r]));

    let keyGenCalls = 0;
    const mw = httpResilience({
      registry,
      headers: "standard",
      keyGenerator: (ctx) => {
        keyGenCalls++;
        return `${ctx.method}:${ctx.path}:fixed`;
      },
    });

    let signalAccessed = false;
    const makeCtx = (path: string): HttpContext =>
      ({
        method: "GET",
        path,
        route: byPath.get(path)!,
        headers: new Headers(),
        ip: "127.0.0.1",
        get signal(): AbortSignal {
          signalAccessed = true;
          return new AbortController().signal;
        },
      }) as unknown as HttpContext;

    // 1. 纯 @CircuitBreaker 路由不触发 keyGenerator 也不读取 ctx.signal
    const cbRes = await mw.handle(makeCtx("/api/cb"), async () => Response.json({ ok: true }));
    expect(cbRes.status).toBe(200);
    expect(keyGenCalls).toBe(0);
    expect(signalAccessed).toBe(false);

    // 2. @RateLimit (reject 模式) 2xx 响应携带 RateLimit-* 且使用 ResilienceClock，仍不读取 ctx.signal
    const rlRes = await mw.handle(makeCtx("/api/limited"), async () => Response.json({ ok: true }));
    expect(rlRes.status).toBe(200);
    expect(rlRes.headers.get("ratelimit-limit")).toBe("2");
    expect(rlRes.headers.get("ratelimit-remaining")).toBe("1");
    expect(rlRes.headers.get("ratelimit-reset")).toBe("5");
    expect(keyGenCalls).toBe(1);
    expect(signalAccessed).toBe(false);

    // 3. registry.close() 联动销毁装饰器创建的策略实例
    await registry.close();
    await expect(
      mw.handle(makeCtx("/api/limited"), async () => Response.json({ ok: true })),
    ).rejects.toMatchObject({
      status: 503,
      cause: expect.any(ResilienceClosedError),
    });
  });

  test("ResiliencePipeline reuses options object when signal is unchanged across layers", async () => {
    const seenOptions: unknown[] = [];
    const pipe = compose(circuitBreaker({ name: "cb" }), timeout({ name: "to", timeoutMs: 100 }));
    const sharedSignal = new AbortController().signal;
    const wrapped = {
      name: "spy",
      kind: "circuit-breaker" as const,
      execute: async <T>(
        fn: (ctx: { signal: AbortSignal; attempt: number; policyName: string }) => T | Promise<T>,
        opts?: unknown,
      ): Promise<T> => {
        seenOptions.push(opts);
        return fn({ signal: sharedSignal, attempt: 1, policyName: "spy" });
      },
    };
    const multi = compose(wrapped, wrapped, pipe);
    const opts = { key: "k1", signal: sharedSignal };
    const result = await multi.execute(() => "ok", opts);
    expect(result).toBe("ok");
    expect(seenOptions[0]).toBe(opts);
    expect(seenOptions[1]).toBe(opts);

    // 未显式传 signal 时也复用原 options 对象，零克隆开销。
    seenOptions.length = 0;
    const optsNoSignal = { key: "k2" };
    await compose(wrapped, pipe).execute(() => "ok", optsNoSignal);
    expect(seenOptions[0]).toBe(optsNoSignal);
  });
});
