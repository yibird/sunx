import { describe, expect, it } from "bun:test";
import { createApp, defineModule } from "@sunxjs/core";
import * as rootApi from "../index.ts";
import * as coreApi from "../src/core-entry.ts";
import * as redisApi from "../src/stores/redis/index.ts";
import * as testingApi from "../src/testing/contracts.ts";

describe("@sunxjs/idempotency public API contract", () => {
  it("exports exact expected runtime symbols from root entry without default export", () => {
    expect("default" in rootApi).toBe(false);
    expect(Object.keys(rootApi).sort()).toEqual(
      [
        "ACQUIRE_LUA",
        "COMPLETE_LUA",
        "DEFAULT_IGNORED_RESPONSE_HEADERS",
        "EXTEND_LUA",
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

    expect("default" in coreApi).toBe(false);
    expect("Idempotent" in coreApi).toBe(false);
    expect("IdempotencyMiddleware" in coreApi).toBe(false);
    expect(Object.keys(coreApi).sort()).toEqual(
      [
        "ACQUIRE_LUA",
        "COMPLETE_LUA",
        "EXTEND_LUA",
        "IDEMPOTENCY_EVENTS",
        "IdempotencyClosedError",
        "IdempotencyConfigurationError",
        "IdempotencyConflictError",
        "IdempotencyCoreModule",
        "IdempotencyError",
        "IdempotencyKeyError",
        "IdempotencyKeyMissingError",
        "IdempotencyPayloadMismatchError",
        "IdempotencyResponseTooLargeError",
        "IdempotencyService",
        "IdempotencyStoreError",
        "MemoryIdempotencyStore",
        "RELEASE_LUA",
        "RedisIdempotencyStore",
        "buildStorageKey",
        "createIdempotencyService",
        "normalizeIdempotencyKey",
        "systemIdempotencyClock",
      ].sort(),
    );
  });

  it("L03: ./core entry does not import @sunxjs/http and works standalone with Core DI", async () => {
    const coreEntrySource = await Bun.file(new URL("../src/core-entry.ts", import.meta.url)).text();
    const keySource = await Bun.file(new URL("../src/key.ts", import.meta.url)).text();
    const serviceSource = await Bun.file(
      new URL("../src/service/service.ts", import.meta.url),
    ).text();
    expect(coreEntrySource).not.toMatch(/(?:from|import)\s+["']@sunxjs\/http/);
    expect(keySource).not.toMatch(/(?:from|import)\s+["']@sunxjs\/http/);
    expect(serviceSource).toContain('from "../key.ts"');
    expect(serviceSource).not.toContain('from "../fingerprint.ts"');

    const app = createApp(
      defineModule({
        imports: [
          coreApi.IdempotencyCoreModule.forRootAsync({
            useFactory: async () => ({ ttl: 60_000 }),
          }),
        ],
      }),
    );
    await app.init();
    try {
      const svc = app.get(coreApi.IdempotencyService);
      let runs = 0;
      const first = await svc.execute({ key: "job-1" }, () => ({ n: ++runs }));
      const second = await svc.execute({ key: "job-1" }, () => ({ n: ++runs }));
      expect(runs).toBe(1);
      expect(first.replayed).toBe(false);
      expect(second.replayed).toBe(true);
      expect(second.value).toEqual({ n: 1 });
    } finally {
      await app.close();
    }
  });

  it("rejects duplicate IdempotencyCoreModule / IdempotencyModule root registrations across independent branches", async () => {
    // 1. Independent branches registering sync + async IdempotencyCoreModule must fail
    const branchSync = defineModule({
      name: "BranchCoreSync",
      imports: [coreApi.IdempotencyCoreModule.forRoot()],
    });
    const branchAsync = defineModule({
      name: "BranchCoreAsync",
      imports: [coreApi.IdempotencyCoreModule.forRootAsync({ useFactory: async () => ({}) })],
    });
    const dupCoreApp = createApp(defineModule({ imports: [branchSync, branchAsync] }));
    try {
      await expect(dupCoreApp.init()).rejects.toMatchObject({
        name: "ModuleDefinitionError",
        message: expect.stringContaining("Duplicate forRoot registration for IdempotencyService"),
      });
    } finally {
      await dupCoreApp.close();
    }

    // 2. Mixing IdempotencyCoreModule with root IdempotencyModule across branches must fail
    const branchCore = defineModule({
      name: "BranchCore",
      imports: [coreApi.IdempotencyCoreModule.forRoot()],
    });
    const branchRoot = defineModule({
      name: "BranchRoot",
      imports: [rootApi.IdempotencyModule.forRoot()],
    });
    const mixedSyncApp = createApp(defineModule({ imports: [branchCore, branchRoot] }));
    try {
      await expect(mixedSyncApp.init()).rejects.toMatchObject({
        name: "ModuleDefinitionError",
        message: expect.stringContaining("Duplicate forRoot registration for IdempotencyService"),
      });
    } finally {
      await mixedSyncApp.close();
    }

    // 3. Mixing async IdempotencyCoreModule with async root IdempotencyModule must also fail
    const branchCoreAsync = defineModule({
      name: "BranchCoreAsyncOnly",
      imports: [coreApi.IdempotencyCoreModule.forRootAsync({ useFactory: async () => ({}) })],
    });
    const branchRootAsync = defineModule({
      name: "BranchRootAsyncOnly",
      imports: [rootApi.IdempotencyModule.forRootAsync({ useFactory: async () => ({}) })],
    });
    const mixedAsyncApp = createApp(defineModule({ imports: [branchCoreAsync, branchRootAsync] }));
    try {
      await expect(mixedAsyncApp.init()).rejects.toMatchObject({
        name: "ModuleDefinitionError",
        message: expect.stringContaining("Duplicate forRoot registration for IdempotencyService"),
      });
    } finally {
      await mixedAsyncApp.close();
    }
  });

  it("fixes typed error hierarchy and stable event names", () => {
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
    expect(err.name).toBe("IdempotencyConflictError");
    expect(err.key).toBe("k1");
    expect(err.reason).toBe("in-flight");
    expect(err).toBeInstanceOf(rootApi.IdempotencyError);
  });
});
