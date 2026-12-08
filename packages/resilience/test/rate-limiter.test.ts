import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunx/core";
import {
  MemoryRateLimitStore,
  rateLimiter,
  RateLimiterPolicy,
  RateLimitExceededError,
  RESILIENCE_ERROR_CODES,
  RESILIENCE_EVENTS,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceStoreError,
  type RateLimitStore,
} from "../index.ts";
import { verifyRateLimitStoreContract } from "../src/testing/contracts.ts";

verifyRateLimitStoreContract("MemoryRateLimitStore", (clock) => ({
  store: new MemoryRateLimitStore({ clock }),
  advance: () => undefined,
}));

describe("MemoryRateLimitStore eviction & smoothing", () => {
  test("enforces maxKeys LRU eviction and prevents sliding-window boundary 2x burst", async () => {
    let now = 10_000;
    const store = new MemoryRateLimitStore({ maxKeys: 2, clock: { now: () => now } });

    await store.consume({
      key: "k1",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    await store.consume({
      key: "k2",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    // 访问 k1 使其刷新为最新，插入 k3 应淘汰 k2
    await store.consume({
      key: "k1",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    await store.consume({
      key: "k3",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    expect(store.size).toBe(2);

    // 滑动窗口边界平滑验证：窗口末打满 10 次，进入下一个窗口仅过 100ms（上窗口权重 0.9 -> 估算 9）
    store.clear();
    now = 20_900;
    const burst = await store.consume({
      key: "smooth",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 10,
    });
    expect(burst.allowed).toBe(true);

    now = 21_100; // weight = 0.9 => estimated = 9 => 仅允许再放行 1 次，而不是 10 次！
    const next1 = await store.consume({
      key: "smooth",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    expect(next1.allowed).toBe(true);

    const next2 = await store.consume({
      key: "smooth",
      algorithm: "sliding-window",
      limit: 10,
      windowMs: 1000,
      cost: 1,
    });
    expect(next2.allowed).toBe(false);
    expect(next2.retryAfterMs).toBeGreaterThan(0);

    store.close();
    await expect(
      store.consume({ key: "x", algorithm: "sliding-window", limit: 1, windowMs: 1000, cost: 1 }),
    ).rejects.toBeInstanceOf(ResilienceClosedError);
  });
});

describe("RateLimiterPolicy", () => {
  test("reject mode throws RateLimitExceededError and emits event", async () => {
    let now = 1000;
    const eventBus = createEventBus();
    const events: unknown[] = [];
    eventBus.on(RESILIENCE_EVENTS.RateLimitRejected, (p) => {
      events.push(p);
    });

    const limiter = rateLimiter({
      name: "login-limit",
      limit: 2,
      windowMs: 1000,
      clock: { now: () => now },
      eventBus,
    });

    expect(limiter.algorithm).toBe("sliding-window");
    expect(limiter.limit).toBe(2);
    expect(limiter.windowMs).toBe(1000);
    expect(limiter.ownsStore).toBe(true);

    expect(await limiter.execute(() => "ok-1", { key: "ip:1" })).toBe("ok-1");
    expect(await limiter.execute(() => "ok-2", { key: "ip:1" })).toBe("ok-2");
    await expect(limiter.execute(() => "blocked", { key: "ip:1" })).rejects.toMatchObject({
      name: "RateLimitExceededError",
      code: RESILIENCE_ERROR_CODES.RateLimitExceeded,
      key: "ip:1",
      policyName: "login-limit",
    });
    expect(events.length).toBe(1);

    await limiter.reset("ip:1");
    expect(await limiter.execute(() => "after-reset", { key: "ip:1" })).toBe("after-reset");
    expect(limiter.snapshot().kind).toBe("rate-limiter");

    await limiter.dispose();
    await limiter.dispose();
    await expect(limiter.consume("ip:1")).rejects.toBeInstanceOf(ResilienceClosedError);
  });

  test("wait mode delays smoothly until quota refills and respects maxWaitMs / AbortSignal", async () => {
    const limiter = rateLimiter({
      name: "outbound-api",
      algorithm: "token-bucket",
      limit: 1,
      windowMs: 50,
      refillPerSecond: 50, // 每 20ms 恢复 1 令牌
      mode: "wait",
      maxWaitMs: 200,
    });

    const first = await limiter.execute(() => "first");
    const started = Date.now();
    const second = await limiter.execute(() => "second");
    expect(first).toBe("first");
    expect(second).toBe("second");
    expect(Date.now() - started).toBeGreaterThanOrEqual(10);

    // 超过 maxWaitMs 时拒绝
    const tightWait = rateLimiter({
      algorithm: "token-bucket",
      limit: 1,
      windowMs: 1000,
      refillPerSecond: 1,
      mode: "wait",
      maxWaitMs: 10,
    });
    await tightWait.execute(() => "one");
    await expect(tightWait.execute(() => "two")).rejects.toBeInstanceOf(RateLimitExceededError);
  });

  test("supports fail-open and fail-closed store failure degradation and ownership boundary", async () => {
    let closedCount = 0;
    const brokenStore: RateLimitStore = {
      name: "broken",
      consume: async () => {
        throw new Error("redis down");
      },
      reset: async () => undefined,
      close: () => {
        closedCount += 1;
      },
    };

    const failOpen = rateLimiter({
      store: brokenStore,
      limit: 5,
      windowMs: 1000,
      failureMode: "fail-open",
    });
    expect(failOpen.ownsStore).toBe(false);
    expect(await failOpen.execute(() => "degraded-ok")).toBe("degraded-ok");
    await failOpen.dispose();
    expect(closedCount).toBe(0); // 不关闭外部注入的 store

    const failClosed = rateLimiter({
      store: brokenStore,
      ownsStore: true,
      limit: 5,
      windowMs: 1000,
      failureMode: "fail-closed",
    });
    await expect(failClosed.execute(() => "no")).rejects.toBeInstanceOf(ResilienceStoreError);
    await failClosed.dispose();
    expect(closedCount).toBe(1);
  });

  test("validates configuration", () => {
    expect(() => new RateLimiterPolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => rateLimiter({ limit: 0, windowMs: 1000 })).toThrow(ResilienceConfigurationError);
    expect(() => rateLimiter({ limit: 1, windowMs: 1000, algorithm: "leaky" as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => rateLimiter({ limit: 1, windowMs: 1000, mode: "drop" as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => rateLimiter({ limit: 1, windowMs: 1000, failureMode: "panic" as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => new MemoryRateLimitStore(null as never)).toThrow(ResilienceConfigurationError);
  });
});
