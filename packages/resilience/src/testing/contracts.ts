import { describe, expect, test } from "bun:test";
import type { RateLimitStore, ResilienceClock } from "../contracts.ts";

export interface RateLimitStoreContractContext {
  readonly store: RateLimitStore;
  /** 推进模拟时钟指定毫秒数。 */
  advance(ms: number): void;
  /** 清理测试资源。 */
  cleanup?(): void | Promise<void>;
}

/**
 * 限流存储契约测试套件（子路径 `@sunxjs/resilience/testing`）：
 * 验证任意自定义 `RateLimitStore` 均正确实现滑动窗口、令牌桶、Key 隔离、权重消费、重置与幂等关闭。
 */
export function verifyRateLimitStoreContract(
  suiteName: string,
  factory: (
    clock: ResilienceClock,
  ) => RateLimitStoreContractContext | Promise<RateLimitStoreContractContext>,
): void {
  describe(`RateLimitStore contract: ${suiteName}`, () => {
    const createHarness = async () => {
      let currentNow = 1_000_000;
      const clock: ResilienceClock = { now: () => currentNow };
      const ctx = await factory(clock);
      return {
        ...ctx,
        advance(ms: number) {
          currentNow += ms;
          ctx.advance(ms);
        },
      };
    };

    test("sliding-window enforces limit, isolates keys, and refills across window boundary", async () => {
      const harness = await createHarness();
      try {
        const d1 = await harness.store.consume({
          key: "user-a",
          algorithm: "sliding-window",
          limit: 2,
          windowMs: 1000,
          cost: 1,
        });
        expect(d1.allowed).toBe(true);
        expect(d1.remaining).toBe(1);
        expect(d1.retryAfterMs).toBe(0);

        const d2 = await harness.store.consume({
          key: "user-a",
          algorithm: "sliding-window",
          limit: 2,
          windowMs: 1000,
          cost: 1,
        });
        expect(d2.allowed).toBe(true);
        expect(d2.remaining).toBe(0);

        const d3 = await harness.store.consume({
          key: "user-a",
          algorithm: "sliding-window",
          limit: 2,
          windowMs: 1000,
          cost: 1,
        });
        expect(d3.allowed).toBe(false);
        expect(d3.remaining).toBe(0);
        expect(d3.retryAfterMs).toBeGreaterThan(0);

        // 不同 key 互不影响
        const other = await harness.store.consume({
          key: "user-b",
          algorithm: "sliding-window",
          limit: 2,
          windowMs: 1000,
          cost: 1,
        });
        expect(other.allowed).toBe(true);

        // 跨越完整窗口（进入下下窗口）后完全恢复
        harness.advance(2000);
        const recovered = await harness.store.consume({
          key: "user-a",
          algorithm: "sliding-window",
          limit: 2,
          windowMs: 1000,
          cost: 1,
        });
        expect(recovered.allowed).toBe(true);
      } finally {
        await harness.cleanup?.();
        await harness.store.close?.();
      }
    });

    test("token-bucket supports burst, cost > 1, gradual refill, and reset()", async () => {
      const harness = await createHarness();
      try {
        const d1 = await harness.store.consume({
          key: "api-key-1",
          algorithm: "token-bucket",
          limit: 5,
          windowMs: 1000,
          refillPerSecond: 5,
          cost: 3,
        });
        expect(d1.allowed).toBe(true);
        expect(d1.remaining).toBe(2);

        const d2 = await harness.store.consume({
          key: "api-key-1",
          algorithm: "token-bucket",
          limit: 5,
          windowMs: 1000,
          refillPerSecond: 5,
          cost: 3,
        });
        expect(d2.allowed).toBe(false);
        expect(d2.retryAfterMs).toBeGreaterThanOrEqual(190);

        // 推进 250ms 应补充 1.25 个令牌 -> 总计 3.25 >= 3
        harness.advance(250);
        const d3 = await harness.store.consume({
          key: "api-key-1",
          algorithm: "token-bucket",
          limit: 5,
          windowMs: 1000,
          refillPerSecond: 5,
          cost: 3,
        });
        expect(d3.allowed).toBe(true);

        // reset() 后恢复满桶
        await harness.store.reset("api-key-1");
        const afterReset = await harness.store.consume({
          key: "api-key-1",
          algorithm: "token-bucket",
          limit: 5,
          windowMs: 1000,
          refillPerSecond: 5,
          cost: 5,
        });
        expect(afterReset.allowed).toBe(true);
        expect(afterReset.remaining).toBe(0);
      } finally {
        await harness.cleanup?.();
        await harness.store.close?.();
      }
    });

    test("close() is idempotent", async () => {
      const harness = await createHarness();
      try {
        await harness.store.close?.();
        await harness.store.close?.();
      } finally {
        await harness.cleanup?.();
      }
    });
  });
}
