import { describe, expect, it } from "bun:test";
import * as rootApi from "../index.ts";
import * as redisApi from "../src/stores/redis.ts";
import * as testingApi from "../src/testing/contracts.ts";

describe("@sunx/idempotency public API contract", () => {
  it("exports exact expected runtime symbols from root entry without default export", () => {
    expect("default" in rootApi).toBe(false);
    expect(Object.keys(rootApi).sort()).toEqual(
      [
        "ACQUIRE_LUA",
        "COMPLETE_LUA",
        "DEFAULT_IGNORED_RESPONSE_HEADERS",
        "EXTEND_LUA",
        "IDEMPOTENCY_ERROR_CODES",
        "IDEMPOTENCY_EVENTS",
        "IDEMPOTENCY_HTTP_OPTIONS",
        "IDEMPOTENCY_METADATA_KEY",
        "IdempotencyClosedError",
        "IdempotencyConfigurationError",
        "IdempotencyConflictError",
        "IdempotencyError",
        "IdempotencyKeyError",
        "IdempotencyKeyMissingError",
        "IdempotencyMiddleware",
        "IdempotencyModule",
        "IdempotencyPayloadMismatchError",
        "IdempotencyResponseTooLargeError",
        "IdempotencyService",
        "IdempotencyStoreError",
        "Idempotent",
        "MemoryIdempotencyStore",
        "RELEASE_LUA",
        "RedisIdempotencyStore",
        "SkipIdempotency",
        "buildStorageKey",
        "computeRequestFingerprint",
        "createIdempotencyMiddleware",
        "createIdempotencyService",
        "getIdempotencyContext",
        "getIdempotencyMetadata",
        "normalizeIdempotencyKey",
        "systemIdempotencyClock",
      ].sort(),
    );
  });

  it("exports exact expected runtime symbols from subpath entries", () => {
    expect("default" in redisApi).toBe(false);
    expect(Object.keys(redisApi).sort()).toEqual(
      ["ACQUIRE_LUA", "COMPLETE_LUA", "EXTEND_LUA", "RELEASE_LUA", "RedisIdempotencyStore"].sort(),
    );

    expect("default" in testingApi).toBe(false);
    expect(Object.keys(testingApi).sort()).toEqual(
      ["createFakeRedisClient", "verifyIdempotencyStoreContract"].sort(),
    );
  });

  it("fixes SXI10000-SXI10999 error codes and stable event names", () => {
    expect(rootApi.IDEMPOTENCY_ERROR_CODES).toEqual({
      Idempotency: "SXI10000",
      Configuration: "SXI10001",
      KeyMissing: "SXI10002",
      InvalidKey: "SXI10003",
      Conflict: "SXI10004",
      PayloadMismatch: "SXI10005",
      Store: "SXI10006",
      Closed: "SXI10007",
      ResponseTooLarge: "SXI10008",
    });

    expect(rootApi.IDEMPOTENCY_EVENTS).toEqual({
      RecordAcquired: "idempotency.record.acquired",
      RecordReplayed: "idempotency.record.replayed",
      RecordCompleted: "idempotency.record.completed",
      RecordReleased: "idempotency.record.released",
      RecordConflict: "idempotency.record.conflict",
      RecordMismatch: "idempotency.record.mismatch",
      StoreFailed: "idempotency.store.failed",
    });

    const err = new rootApi.IdempotencyConflictError("k1", "in-flight");
    expect(err.code).toBe("SXI10004");
    expect(err.name).toBe("IdempotencyConflictError");
    expect(err).toBeInstanceOf(rootApi.IdempotencyError);
  });
});
