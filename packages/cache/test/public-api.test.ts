import { expect, test } from "bun:test";
import * as cache from "../index.ts";

const RUNTIME_EXPORTS = [
  "CACHE_ERROR_CODES",
  "Cache",
  "CacheConfigurationError",
  "CacheError",
  "CacheKeyError",
  "CacheModule",
  "CacheNotifierError",
  "CacheSerializationError",
  "CacheStoreError",
  "JsonCacheSerializer",
  "MemoryStore",
  "createCache",
].sort();

test("@sunx/cache runtime public API is fixed", () => {
  expect(Object.keys(cache).sort()).toEqual(RUNTIME_EXPORTS);
  expect((cache as Record<string, unknown>).default).toBeUndefined();
});

test("public error classes preserve names and causes", () => {
  const cause = new Error("cause");
  const errors = [
    new cache.CacheError("base", { cause }),
    new cache.CacheConfigurationError("config", { cause }),
    new cache.CacheKeyError("key"),
    new cache.CacheStoreError("set", "remote", { cause }),
    new cache.CacheSerializationError("serialize", { cause }),
    new cache.CacheNotifierError("publish", { cause }),
  ];
  expect(errors.map((error) => error.name)).toEqual([
    "CacheError",
    "CacheConfigurationError",
    "CacheKeyError",
    "CacheStoreError",
    "CacheSerializationError",
    "CacheNotifierError",
  ]);
  expect(errors[0]!.cause).toBe(cause);
  expect(errors[3]!.message).toContain("remote");
  expect(errors[4]!.message).toContain("serialize");
  expect(errors[5]!.message).toContain("publish");
});

test("error codes are frozen, unique and stable", () => {
  expect(Object.isFrozen(cache.CACHE_ERROR_CODES)).toBe(true);
  expect(cache.CACHE_ERROR_CODES).toEqual({
    Cache: "SXC3000",
    Configuration: "SXC3001",
    Key: "SXC3002",
    Store: "SXC3003",
    Serialization: "SXC3004",
    Notifier: "SXC3005",
  });
  const values = Object.values(cache.CACHE_ERROR_CODES);
  expect(new Set(values).size).toBe(values.length);
});
