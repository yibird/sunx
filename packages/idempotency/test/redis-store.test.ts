import { describe, expect, it } from "bun:test";
import {
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyStoreError,
} from "../src/errors.ts";
import { RedisIdempotencyStore } from "../src/stores/redis.ts";
import { createFakeRedisClient } from "../src/testing/contracts.ts";

describe("RedisIdempotencyStore", () => {
  it("reuses external Redis client without closing it on store.close()", async () => {
    const sharedClient = createFakeRedisClient({ mode: "bun" });
    const store = new RedisIdempotencyStore({
      client: sharedClient,
      keyPrefix: "billing:idem",
    });

    expect(store.ownsClient).toBe(false);
    expect(store.keyPrefix).toBe("billing:idem");
    expect(store.formatKey("order:1")).toBe("billing:idem:order:1");

    const acquired = await store.acquire({
      key: "order:1",
      lockToken: "tok-1",
      lockTtlMs: 5_000,
    });
    expect(acquired.acquired).toBe(true);
    expect(sharedClient.keys()).toEqual(["billing:idem:order:1"]);

    await store.close();
    expect(sharedClient.closed()).toBe(false);

    // 共享客户端仍可继续被其他 store 或业务复用
    const store2 = new RedisIdempotencyStore({ client: sharedClient, keyPrefix: "billing:idem" });
    const existing = await store2.get("order:1");
    expect(existing?.lockToken).toBe("tok-1");
    await store2.close();
    expect(sharedClient.closed()).toBe(false);
  });

  it("closes client when ownsClient is explicitly true (both Bun close() and ioredis quit())", async () => {
    const bunClient = createFakeRedisClient({ mode: "bun" });
    const bunStore = new RedisIdempotencyStore({ client: bunClient, ownsClient: true });
    expect(bunStore.ownsClient).toBe(true);
    await bunStore.close();
    expect(bunClient.closed()).toBe(true);

    const ioredisClient = createFakeRedisClient({ mode: "ioredis" });
    const ioredisStore = new RedisIdempotencyStore({ client: ioredisClient, ownsClient: true });
    await ioredisStore.close();
    expect(ioredisClient.closed()).toBe(true);
  });

  it("uses single atomic EVAL round-trip on complete() when createdAt is supplied", async () => {
    const client = createFakeRedisClient({ mode: "bun" });
    const store = new RedisIdempotencyStore({ client });
    const acq = await store.acquire({
      key: "fast:1",
      lockToken: "tok-fast",
      lockTtlMs: 5_000,
      fingerprint: "fp-fast",
    });

    const beforeCount = client.commands.length;
    const ok = await store.complete({
      key: "fast:1",
      lockToken: "tok-fast",
      ttlMs: 60_000,
      value: { status: 201 },
      fingerprint: "fp-fast",
      createdAt: acq.record.createdAt,
    });
    expect(ok).toBe(true);
    expect(client.commands.length - beforeCount).toBe(1);
    expect(client.commands[client.commands.length - 1]?.command).toBe("EVAL");
    await store.close();
  });

  it("wraps underlying Redis errors in IdempotencyStoreError with operation context", async () => {
    const client = createFakeRedisClient({ mode: "bun" });
    const store = new RedisIdempotencyStore({ client });

    client.failNext(new Error("ECONNREFUSED"));
    try {
      await store.acquire({ key: "k", lockToken: "t", lockTtlMs: 5_000 });
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(IdempotencyStoreError);
      const storeErr = err as IdempotencyStoreError;
      expect(storeErr.store).toBe("redis");
      expect(storeErr.operation).toBe("acquire");
      expect(storeErr.code).toBe("SXI10006");
      expect((storeErr.cause as Error).message).toBe("ECONNREFUSED");
    }

    client.failNext(new Error("TIMEOUT"));
    await expect(store.get("k")).rejects.toBeInstanceOf(IdempotencyStoreError);

    client.failNext(new Error("READONLY"));
    await expect(store.release("k", "t")).rejects.toBeInstanceOf(IdempotencyStoreError);

    client.failNext(new Error("READONLY"));
    await expect(store.extend("k", "t", 5_000)).rejects.toBeInstanceOf(IdempotencyStoreError);

    client.failNext(new Error("READONLY"));
    await expect(store.delete("k")).rejects.toBeInstanceOf(IdempotencyStoreError);

    client.failNext(new Error("READONLY"));
    await expect(
      store.complete({ key: "k", lockToken: "t", ttlMs: 5_000, createdAt: 1 }),
    ).rejects.toBeInstanceOf(IdempotencyStoreError);

    await store.close();
    await expect(store.delete("k")).rejects.toBeInstanceOf(IdempotencyClosedError);
  });

  it("validates constructor options eagerly", () => {
    expect(() => new RedisIdempotencyStore(null as never)).toThrow(IdempotencyConfigurationError);
    expect(() => new RedisIdempotencyStore({ keyPrefix: "bad prefix" })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => new RedisIdempotencyStore({ keyPrefix: "" })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => new RedisIdempotencyStore({ client: {} as never })).toThrow(
      IdempotencyConfigurationError,
    );
  });
});
