import { expect, test } from "bun:test";
import * as cache from "../index.ts";

const RUNTIME_EXPORTS = [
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

test("@sunxjs/cache runtime public API is fixed", () => {
  expect(Object.keys(cache).sort()).toEqual(RUNTIME_EXPORTS);
  expect((cache as Record<string, unknown>).default).toBeUndefined();
});

test("public error classes preserve names, inheritance, structured fields and causes", () => {
  const cause = new Error("cause");
  const storeError = new cache.CacheStoreError("set", "remote", { cause });
  const serializationError = new cache.CacheSerializationError("serialize", { cause });
  const notifierError = new cache.CacheNotifierError("publish", { cause });
  const errors = [
    new cache.CacheError("base", { cause }),
    new cache.CacheConfigurationError("config", { cause }),
    new cache.CacheKeyError("key"),
    storeError,
    serializationError,
    notifierError,
  ];
  for (const error of errors) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(cache.CacheError);
  }
  expect(errors.map((error) => error.name)).toEqual([
    "CacheError",
    "CacheConfigurationError",
    "CacheKeyError",
    "CacheStoreError",
    "CacheSerializationError",
    "CacheNotifierError",
  ]);
  expect(errors[0]!.cause).toBe(cause);
  expect(storeError.operation).toBe("set");
  expect(storeError.store).toBe("remote");
  expect(storeError.message).toContain("remote");
  expect(serializationError.operation).toBe("serialize");
  expect(serializationError.message).toContain("serialize");
  expect(notifierError.operation).toBe("publish");
  expect(notifierError.message).toContain("publish");

  class CustomCacheError extends cache.CacheError {}
  const custom = new CustomCacheError("custom");
  expect(custom.name).toBe("CustomCacheError");
});
