import { describe, expect, it } from "bun:test";
import type { IdempotencyStore } from "../contracts.ts";
import { IdempotencyClosedError } from "../errors.ts";

export { type FakeRedisClient, createFakeRedisClient } from "./fake-redis.ts";

/** 契约测试套件配置。 */
export interface IdempotencyStoreContractOptions {
  readonly name: string;
  readonly createStore: (clock: {
    now(): number;
    advance(ms: number): void;
  }) => Promise<IdempotencyStore> | IdempotencyStore;
  readonly verifyClose?: boolean;
}

/**
 * 幂等存储通用契约测试套件：
 * 用于验证 `MemoryIdempotencyStore`、`RedisIdempotencyStore` 及任意自定义存储实现完全遵循语义契约。
 */
export function verifyIdempotencyStoreContract(options: IdempotencyStoreContractOptions): void {
  describe(`${options.name} IdempotencyStore contract`, () => {
    const createClock = () => {
      let current = 1_700_000_000_000;
      return {
        now: () => current,
        advance(ms: number) {
          current += ms;
        },
      };
    };

    it("acquires a new key once and returns existing processing record on duplicate acquire", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        const first = await store.acquire({
          key: "order:1",
          lockToken: "tok-1",
          lockTtlMs: 5_000,
          fingerprint: "fp-a",
        });
        expect(first.acquired).toBe(true);
        expect(first.record.state).toBe("processing");
        expect(first.record.lockToken).toBe("tok-1");
        expect(first.record.fingerprint).toBe("fp-a");

        const second = await store.acquire({
          key: "order:1",
          lockToken: "tok-2",
          lockTtlMs: 5_000,
          fingerprint: "fp-b",
        });
        expect(second.acquired).toBe(false);
        expect(second.record.state).toBe("processing");
        expect(second.record.lockToken).toBe("tok-1");
        expect(second.record.fingerprint).toBe("fp-a");
      } finally {
        await store.close?.();
      }
    });

    it("enforces fencing lockToken on complete, release, and extend", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        await store.acquire({
          key: "pay:1",
          lockToken: "tok-a",
          lockTtlMs: 5_000,
          fingerprint: "fp-1",
        });

        // 错误的 lockToken 不能续租、释放或提交
        expect(await store.extend("pay:1", "tok-wrong", 10_000)).toBe(false);
        expect(await store.release("pay:1", "tok-wrong")).toBe(false);
        expect(
          await store.complete({
            key: "pay:1",
            lockToken: "tok-wrong",
            ttlMs: 60_000,
            value: { hacked: true },
          }),
        ).toBe(false);

        // 正确的 lockToken 可续租并提交完成态
        clock.advance(2_000);
        expect(await store.extend("pay:1", "tok-a", 10_000)).toBe(true);
        const extended = await store.get("pay:1");
        expect(extended?.expiresAt).toBe(clock.now() + 10_000);

        expect(
          await store.complete({
            key: "pay:1",
            lockToken: "tok-a",
            ttlMs: 60_000,
            value: { id: "pay_123", amount: 99 },
          }),
        ).toBe(true);

        const completed = await store.get<{ id: string; amount: number }>("pay:1");
        expect(completed?.state).toBe("completed");
        expect(completed?.value).toEqual({ id: "pay_123", amount: 99 });
        expect(completed?.fingerprint).toBe("fp-1");

        // 完成后即使携带原 token 也不能再次 complete / release / extend
        expect(await store.extend("pay:1", "tok-a", 10_000)).toBe(false);
        expect(await store.release("pay:1", "tok-a")).toBe(false);
        expect(
          await store.complete({
            key: "pay:1",
            lockToken: "tok-a",
            ttlMs: 60_000,
            value: { id: "new" },
          }),
        ).toBe(false);
      } finally {
        await store.close?.();
      }
    });

    it("releases processing lock and allows subsequent re-acquire", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        await store.acquire({ key: "retry:1", lockToken: "tok-1", lockTtlMs: 5_000 });
        expect(await store.release("retry:1", "tok-1")).toBe(true);
        expect(await store.get("retry:1")).toBeUndefined();

        const next = await store.acquire({ key: "retry:1", lockToken: "tok-2", lockTtlMs: 5_000 });
        expect(next.acquired).toBe(true);
        expect(next.record.lockToken).toBe("tok-2");
      } finally {
        await store.close?.();
      }
    });

    it("expires processing locks and completed records according to TTL", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        await store.acquire({ key: "exp:lock", lockToken: "tok-1", lockTtlMs: 1_000 });
        clock.advance(1_001);
        expect(await store.get("exp:lock")).toBeUndefined();

        const reacquired = await store.acquire({
          key: "exp:lock",
          lockToken: "tok-2",
          lockTtlMs: 1_000,
        });
        expect(reacquired.acquired).toBe(true);
        expect(reacquired.record.lockToken).toBe("tok-2");

        await store.complete({ key: "exp:lock", lockToken: "tok-2", ttlMs: 5_000, value: "ok" });
        expect((await store.get("exp:lock"))?.state).toBe("completed");

        clock.advance(5_001);
        expect(await store.get("exp:lock")).toBeUndefined();
      } finally {
        await store.close?.();
      }
    });

    it("supports explicit delete() of any active record", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        expect(await store.delete("missing")).toBe(false);
        await store.acquire({ key: "del:1", lockToken: "tok-1", lockTtlMs: 5_000 });
        await store.complete({ key: "del:1", lockToken: "tok-1", ttlMs: 60_000, value: "v" });
        expect(await store.delete("del:1")).toBe(true);
        expect(await store.delete("del:1")).toBe(false);
        expect(await store.get("del:1")).toBeUndefined();
      } finally {
        await store.close?.();
      }
    });

    if (options.verifyClose !== false) {
      it("supports idempotent close() and rejects post-close operations", async () => {
        const clock = createClock();
        const store = await options.createStore(clock);
        await store.close?.();
        await store.close?.();
        await expect(store.get("any")).rejects.toBeInstanceOf(IdempotencyClosedError);
      });
    }
  });
}
