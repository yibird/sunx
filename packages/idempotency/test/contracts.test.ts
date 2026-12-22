import { describe, expect, it } from "bun:test";
import { IdempotencyConfigurationError, MemoryIdempotencyStore } from "../index.ts";
import { RedisIdempotencyStore } from "../src/stores/redis/index.ts";
import { createFakeRedisClient, verifyIdempotencyStoreContract } from "../src/testing/contracts.ts";

verifyIdempotencyStoreContract({
  name: "MemoryIdempotencyStore",
  createStore: (clock) => new MemoryIdempotencyStore({ clock }),
});

verifyIdempotencyStoreContract({
  name: "RedisIdempotencyStore (Bun send)",
  createStore: (clock) =>
    new RedisIdempotencyStore({
      client: createFakeRedisClient({ clock, mode: "bun" }),
      clock,
    }),
});

verifyIdempotencyStoreContract({
  name: "RedisIdempotencyStore (ioredis call)",
  createStore: (clock) =>
    new RedisIdempotencyStore({
      client: createFakeRedisClient({ clock, mode: "ioredis" }),
      clock,
    }),
});

describe("MemoryIdempotencyStore specifics", () => {
  it("evicts expired and completed entries before active processing locks when maxEntries is reached", async () => {
    let now = 1_000;
    const clock = { now: () => now };
    const store = new MemoryIdempotencyStore({ maxEntries: 2, clock });

    await store.acquire({ key: "k1", lockToken: "t1", lockTtlMs: 5_000 });
    await store.complete({ key: "k1", lockToken: "t1", ttlMs: 10_000, value: { a: 1 } });

    // k2 仍处于 processing 锁状态
    await store.acquire({ key: "k2", lockToken: "t2", lockTtlMs: 5_000 });
    expect(store.size).toBe(2);

    // 写入 k3 时优先淘汰已完成的 k1，保护在途锁 k2
    await store.acquire({ key: "k3", lockToken: "t3", lockTtlMs: 5_000 });
    expect(await store.get("k1")).toBeUndefined();
    expect((await store.get("k2"))?.state).toBe("processing");
    expect((await store.get("k3"))?.state).toBe("processing");

    // 全部为未过期 processing 锁时严禁淘汰在途锁，应显式抛出 IdempotencyStoreError
    await expect(store.acquire({ key: "k4", lockToken: "t4", lockTtlMs: 5_000 })).rejects.toThrow(
      /processing locks/,
    );
    expect(store.size).toBe(2);
    expect((await store.get("k2"))?.state).toBe("processing");
    expect((await store.get("k3"))?.state).toBe("processing");

    // 过期清理优先于淘汰
    now += 6_000;
    await store.acquire({ key: "k5", lockToken: "t5", lockTtlMs: 5_000 });
    expect(store.size).toBe(1);
    store.clear();
    expect(store.size).toBe(0);
    store.close();
  });

  it("deep-clones cached values so external mutations cannot corrupt stored records", async () => {
    const store = new MemoryIdempotencyStore();
    const payload = { items: [1, 2], nested: { ok: true } };
    await store.acquire({ key: "clone:1", lockToken: "t1", lockTtlMs: 5_000 });
    await store.complete({ key: "clone:1", lockToken: "t1", ttlMs: 60_000, value: payload });

    payload.items.push(3);
    payload.nested.ok = false;

    const read1 = await store.get<typeof payload>("clone:1");
    expect(read1?.value).toEqual({ items: [1, 2], nested: { ok: true } });
    read1!.value!.items.push(99);

    const read2 = await store.get<typeof payload>("clone:1");
    expect(read2?.value).toEqual({ items: [1, 2], nested: { ok: true } });
    store.close();
  });

  it("validates constructor options", () => {
    expect(() => new MemoryIdempotencyStore(null as never)).toThrow(IdempotencyConfigurationError);
    expect(() => new MemoryIdempotencyStore({ maxEntries: 0 })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => new MemoryIdempotencyStore({ maxEntries: 1.5 })).toThrow(
      IdempotencyConfigurationError,
    );
  });
});
