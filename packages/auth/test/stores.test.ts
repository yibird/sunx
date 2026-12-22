import { describe, expect, it } from "bun:test";
import { createCache } from "@sunxjs/cache";
import { CacheAuthStore, MemoryAuthStore } from "../index.ts";
import { RedisAuthStore } from "../src/stores/redis/index.ts";
import { createFakeRedisAuthClient, verifyAuthStoreContract } from "../src/testing/contracts.ts";

describe("@sunxjs/auth session stores contract & ownership", () => {
  it("MemoryAuthStore satisfies the full AuthStore contract", async () => {
    await verifyAuthStoreContract((clock) => new MemoryAuthStore({ clock }));
  });

  it("CacheAuthStore backed by real @sunxjs/cache satisfies the full AuthStore contract", async () => {
    await verifyAuthStoreContract(async (clock) => {
      const cache = await createCache({ namespace: "auth-contract-test" });
      return new CacheAuthStore({ cache, ownsCache: true, clock });
    });
  });

  it("RedisAuthStore backed by FakeRedisAuthClient satisfies the full AuthStore contract", async () => {
    await verifyAuthStoreContract((clock) => {
      const client = createFakeRedisAuthClient(clock);
      return new RedisAuthStore({ client, ownsClient: true, clock, keyPrefix: "test:auth" });
    });
  });

  it("enforces strict resource ownership boundaries on close() for external shared clients", async () => {
    const sharedRedis = createFakeRedisAuthClient();
    const redisStore = new RedisAuthStore({ client: sharedRedis });
    expect(redisStore.ownsClient).toBe(false);
    await redisStore.close();
    expect(sharedRedis.closed).toBe(false);

    const ownedRedis = createFakeRedisAuthClient();
    const ownedRedisStore = new RedisAuthStore({ client: ownedRedis, ownsClient: true });
    expect(ownedRedisStore.ownsClient).toBe(true);
    await ownedRedisStore.close();
    expect(ownedRedis.closed).toBe(true);

    const sharedCache = await createCache({ namespace: "shared-auth-cache" });
    const cacheStore = new CacheAuthStore({ cache: sharedCache });
    expect(cacheStore.ownsCache).toBe(false);
    await cacheStore.close();
    expect(sharedCache.closed).toBe(false);
    await sharedCache.close();
  });
});
