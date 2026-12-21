import { expect, test } from "bun:test";
import * as storage from "../index.ts";

const RUNTIME_EXPORTS = [
  "LocalStorageDriver",
  "MemoryStorageDriver",
  "S3StorageDriver",
  "Storage",
  "StorageCapabilityError",
  "StorageClosedError",
  "StorageConfigurationError",
  "StorageDriverError",
  "StorageError",
  "StorageKeyError",
  "StorageManager",
  "StorageModule",
  "StorageNotFoundError",
  "StorageSizeLimitError",
  "createStorage",
  "createStorageManager",
  "inferContentType",
  "joinStorageKey",
  "normalizeStorageKey",
  "normalizeStoragePrefix",
  "stripStoragePrefix",
].sort();

test("@sunxjs/storage runtime public API is fixed with no default export", () => {
  expect(Object.keys(storage).sort()).toEqual(RUNTIME_EXPORTS);
  expect((storage as Record<string, unknown>).default).toBeUndefined();
  expect(typeof storage.Storage.prototype[Symbol.asyncDispose]).toBe("function");
  expect(typeof storage.StorageManager.prototype[Symbol.asyncDispose]).toBe("function");
});

test("public error classes preserve names, inheritance, causes, and structured fields", () => {
  const cause = new Error("root-cause");
  const base = new storage.StorageError("base", { cause });
  const config = new storage.StorageConfigurationError("bad config", { cause });
  const key = new storage.StorageKeyError("bad key", { cause });
  const notFound = new storage.StorageNotFoundError("avatars/1.png", { cause });
  const driver = new storage.StorageDriverError("put", "s3", { cause });
  const capability = new storage.StorageCapabilityError("presign", "local", { cause });
  const sizeLimit = new storage.StorageSizeLimitError(1024, 2048, { cause });
  const sizeLimitUnknownActual = new storage.StorageSizeLimitError(1024);
  const closed = new storage.StorageClosedError();

  const all = [base, config, key, notFound, driver, capability, sizeLimit, closed];
  for (const err of all) {
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(storage.StorageError);
  }

  expect(all.map((e) => e.name)).toEqual([
    "StorageError",
    "StorageConfigurationError",
    "StorageKeyError",
    "StorageNotFoundError",
    "StorageDriverError",
    "StorageCapabilityError",
    "StorageSizeLimitError",
    "StorageClosedError",
  ]);

  expect(base.cause).toBe(cause);
  expect(notFound.key).toBe("avatars/1.png");
  expect(driver.operation).toBe("put");
  expect(driver.driver).toBe("s3");
  expect(driver.cause).toBe(cause);
  expect(capability.capability).toBe("presign");
  expect(capability.driver).toBe("local");
  expect(sizeLimit.maxBytes).toBe(1024);
  expect(sizeLimit.actualBytes).toBe(2048);
  expect(sizeLimit.message).toContain("2048");
  expect(sizeLimitUnknownActual.actualBytes).toBeUndefined();
  expect(sizeLimitUnknownActual.message).toContain("1024");
  expect(closed.message).toContain("closed");

  class CustomStorageError extends storage.StorageError {}
  expect(new CustomStorageError("boom").name).toBe("CustomStorageError");
});
