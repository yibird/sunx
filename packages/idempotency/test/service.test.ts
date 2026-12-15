import { describe, expect, it } from "bun:test";
import { createEventBus, type Logger } from "@sunxjs/core";
import {
  createIdempotencyService,
  IDEMPOTENCY_EVENTS,
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyConflictError,
  IdempotencyKeyError,
  IdempotencyPayloadMismatchError,
  IdempotencyStoreError,
  MemoryIdempotencyStore,
  type IdempotencyObservation,
  type IdempotencyStore,
} from "../index.ts";
import { createFakeRedisClient } from "../src/testing/contracts.ts";

describe("IdempotencyService", () => {
  it("executes once, replays cached value, and detects fingerprint mismatch", async () => {
    const events: Array<{ event: string; payload: unknown }> = [];
    const observations: IdempotencyObservation[] = [];
    const eventBus = createEventBus();
    for (const eventName of Object.values(IDEMPOTENCY_EVENTS)) {
      eventBus.on(eventName, (payload) => {
        events.push({ event: eventName, payload });
      });
    }

    const service = createIdempotencyService({
      eventBus,
      observer: {
        onOperation(obs) {
          observations.push(obs);
        },
      },
    });

    let calls = 0;
    const first = await service.execute(
      { key: "charge:100", fingerprint: "sha256:aaa" },
      async () => {
        calls += 1;
        return { receiptId: "rcpt_1", amount: 500 };
      },
    );
    expect(first).toEqual({
      value: { receiptId: "rcpt_1", amount: 500 },
      replayed: false,
      key: "charge:100",
    });
    expect(calls).toBe(1);

    const second = await service.execute(
      { key: "charge:100", fingerprint: "sha256:aaa" },
      async () => {
        calls += 1;
        return { receiptId: "rcpt_2", amount: 500 };
      },
    );
    expect(second).toEqual({
      value: { receiptId: "rcpt_1", amount: 500 },
      replayed: true,
      key: "charge:100",
    });
    expect(calls).toBe(1);

    await expect(
      service.execute({ key: "charge:100", fingerprint: "sha256:bbb" }, async () => ({
        receiptId: "rcpt_3",
        amount: 999,
      })),
    ).rejects.toBeInstanceOf(IdempotencyPayloadMismatchError);

    expect(events.map((e) => e.event)).toEqual([
      IDEMPOTENCY_EVENTS.RecordAcquired,
      IDEMPOTENCY_EVENTS.RecordCompleted,
      IDEMPOTENCY_EVENTS.RecordReplayed,
      IDEMPOTENCY_EVENTS.RecordMismatch,
    ]);
    expect(Object.isFrozen(events[0]?.payload)).toBe(true);
    expect(observations.map((o) => o.operation)).toEqual([
      "acquire",
      "complete",
      "replay",
      "mismatch",
    ]);

    expect((await service.get("charge:100"))?.state).toBe("completed");
    expect(await service.delete("charge:100")).toBe(true);
    expect(await service.get("charge:100")).toBeUndefined();
    await service.close();
  });

  it("releases lock when handler throws so subsequent retry succeeds", async () => {
    const service = createIdempotencyService();
    let attempts = 0;

    await expect(
      service.execute({ key: "flaky:1" }, async () => {
        attempts += 1;
        throw new Error("DB transient failure");
      }),
    ).rejects.toThrow("DB transient failure");

    expect(await service.get("flaky:1")).toBeUndefined();

    const recovered = await service.execute({ key: "flaky:1" }, async () => {
      attempts += 1;
      return "recovered";
    });
    expect(recovered).toEqual({ value: "recovered", replayed: false, key: "flaky:1" });
    expect(attempts).toBe(2);
    await service.close();
  });

  it("supports lock-only mode (prevents duplicate execution without caching result)", async () => {
    const service = createIdempotencyService({ mode: "lock-only" });
    const first = await service.execute({ key: "notify:1" }, async () => "sent");
    expect(first).toEqual({ value: "sent", replayed: false, key: "notify:1" });

    try {
      await service.execute({ key: "notify:1" }, async () => "sent-again");
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(IdempotencyConflictError);
      expect((err as IdempotencyConflictError).reason).toBe("completed");
    }
    await service.close();
  });

  it("handles concurrent in-flight duplicates with reject and wait strategies", async () => {
    const service = createIdempotencyService({ pollIntervalMs: 10, waitTimeoutMs: 500 });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPromise = service.execute({ key: "concurrent:1" }, async () => {
      await firstGate;
      return { ok: true, id: 42 };
    });

    // 默认 reject 立即抛 409 冲突
    await expect(
      service.execute({ key: "concurrent:1", onConflict: "reject" }, async () => ({
        ok: false,
        id: 99,
      })),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // wait 策略等待首个请求完成后直接重放结果
    const waitPromise = service.execute(
      { key: "concurrent:1", onConflict: "wait", waitTimeoutMs: 1_000, pollIntervalMs: 10 },
      async () => ({ ok: false, id: 100 }),
    );

    releaseFirst();
    const [firstResult, waitResult] = await Promise.all([firstPromise, waitPromise]);
    expect(firstResult).toEqual({
      value: { ok: true, id: 42 },
      replayed: false,
      key: "concurrent:1",
    });
    expect(waitResult).toEqual({
      value: { ok: true, id: 42 },
      replayed: true,
      key: "concurrent:1",
    });

    // wait 策略在首个请求失败释放锁后可自动接管执行
    let failFirst!: () => void;
    const failGate = new Promise<void>((resolve) => {
      failFirst = resolve;
    });
    const failing = service.execute({ key: "concurrent:2" }, async () => {
      await failGate;
      throw new Error("boom");
    });
    const waiter = service.execute(
      { key: "concurrent:2", onConflict: "wait", waitTimeoutMs: 1_000, pollIntervalMs: 10 },
      async () => "takeover-ok",
    );
    failFirst();
    await expect(failing).rejects.toThrow("boom");
    expect(await waiter).toEqual({ value: "takeover-ok", replayed: false, key: "concurrent:2" });

    // wait 策略超时与 AbortSignal 取消
    const ac = new AbortController();
    const lock = await service.begin({ key: "concurrent:3" });
    expect(lock.status).toBe("acquired");
    setTimeout(() => ac.abort(new Error("client disconnected")), 15);
    await expect(
      service.execute(
        {
          key: "concurrent:3",
          onConflict: "wait",
          waitTimeoutMs: 1_000,
          pollIntervalMs: 50,
          signal: ac.signal,
        },
        async () => "never",
      ),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    await expect(
      service.execute(
        { key: "concurrent:3", onConflict: "wait", waitTimeoutMs: 35, pollIntervalMs: 10 },
        async () => "never",
      ),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    if (lock.status === "acquired") await lock.lock.release();
    await service.close();
  });

  it("renews lock lease automatically via heartbeat while long handler executes", async () => {
    let extendCalls = 0;
    const baseStore = new MemoryIdempotencyStore();
    const wrappedStore: IdempotencyStore = {
      name: "spy-memory",
      acquire: (i) => baseStore.acquire(i),
      complete: (i) => baseStore.complete(i),
      release: (k, t) => baseStore.release(k, t),
      extend: async (k, t, ttl) => {
        extendCalls += 1;
        return baseStore.extend(k, t, ttl);
      },
      get: (k) => baseStore.get(k),
      delete: (k) => baseStore.delete(k),
      close: () => baseStore.close(),
    };

    const service = createIdempotencyService({
      store: wrappedStore,
      lockTtlMs: 200,
      renewIntervalMs: 25,
    });

    const result = await service.execute({ key: "long:1" }, async () => {
      await Bun.sleep(90);
      return "done";
    });
    expect(result.value).toBe("done");
    expect(extendCalls).toBeGreaterThanOrEqual(2);

    const callsAfterComplete = extendCalls;
    await Bun.sleep(60);
    // 完成后定时器已立即清理
    expect(extendCalls).toBe(callsAfterComplete);
    await service.close();
    baseStore.close();
  });

  it("supports fail-closed and fail-open policies on store failure and isolates logger/observer errors", async () => {
    const fakeRedis = createFakeRedisClient({ mode: "bun" });
    const throwingLogger: Logger = {
      level: "debug",
      debug() {
        throw new Error("log fail");
      },
      info() {
        throw new Error("log fail");
      },
      warn() {
        throw new Error("log fail");
      },
      error() {
        throw new Error("log fail");
      },
      child() {
        return throwingLogger;
      },
    };

    const service = createIdempotencyService({
      redis: fakeRedis,
      logger: throwingLogger,
      observer: {
        onOperation() {
          return Promise.reject(new Error("observer boom"));
        },
      },
    });
    expect(service.storeName).toBe("redis");
    expect(service.ownsStore).toBe(true);

    // fail-closed (默认)
    fakeRedis.failNext(new Error("redis down"));
    await expect(service.execute({ key: "fail:1" }, async () => "x")).rejects.toBeInstanceOf(
      IdempotencyStoreError,
    );

    // fail-open 放行执行
    fakeRedis.failNext(new Error("redis down"));
    const openResult = await service.execute(
      { key: "fail:2", failureMode: "fail-open" },
      async () => "bypassed-ok",
    );
    expect(openResult).toEqual({ value: "bypassed-ok", replayed: false, key: "fail:2" });

    // 复用外部 Redis 连接：关闭 service 时只关闭 store 包装，不关闭共享 fakeRedis
    await service.onApplicationShutdown();
    await service.onModuleDestroy();
    await service.dispose();
    expect(service.closed).toBe(true);
    expect(fakeRedis.closed()).toBe(false);
    await expect(service.get("any")).rejects.toBeInstanceOf(IdempotencyClosedError);
  });

  it("fails loudly when the completed record cannot be persisted", async () => {
    const baseStore = new MemoryIdempotencyStore();
    let failMode: "throw" | "lost" | "ok" = "throw";
    const flakyStore: IdempotencyStore = {
      name: "flaky-complete",
      acquire: (input) => baseStore.acquire(input),
      complete: async (input) => {
        if (failMode === "throw") throw new Error("redis write failed");
        if (failMode === "lost") return false;
        return baseStore.complete(input);
      },
      release: (key, token) => baseStore.release(key, token),
      extend: (key, token, ttl) => baseStore.extend(key, token, ttl),
      get: (key) => baseStore.get(key),
      delete: (key) => baseStore.delete(key),
      close: () => baseStore.close(),
    };

    const service = createIdempotencyService({ store: flakyStore, lockTtlMs: 60_000 });
    let calls = 0;
    const handler = async (): Promise<string> => {
      calls += 1;
      return "charged";
    };

    // 1. 存储抛错：必须抛出 IdempotencyStoreError，绝不能返回「假成功」
    await expect(service.execute({ key: "persist:1" }, handler)).rejects.toBeInstanceOf(
      IdempotencyStoreError,
    );
    expect(calls).toBe(1);
    expect((await service.get("persist:1"))?.state).toBe("processing");

    // 2. 锁所有权丢失（complete 返回 false）：同样必须显式失败
    failMode = "lost";
    try {
      await service.execute({ key: "persist:2" }, handler);
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(IdempotencyStoreError);
      expect((err as IdempotencyStoreError).operation).toBe("complete");
    }
    expect(calls).toBe(2);
    expect((await service.get("persist:2"))?.state).toBe("processing");

    // 3. 记录未持久化 => 锁仍然持有，客户端重试不会重复执行
    await expect(service.execute({ key: "persist:1" }, handler)).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    expect(calls).toBe(2);

    await service.close();
  });

  it("rejects asymmetric fingerprints instead of failing open", async () => {
    const service = createIdempotencyService();
    let calls = 0;
    const handler = async (): Promise<string> => {
      calls += 1;
      return "ok";
    };

    // 已存记录带指纹 -> 后续请求缺失指纹必须被拒绝（不能静默重放/重新执行）
    await service.execute({ key: "fp:1", fingerprint: "sha256:aaa" }, handler);
    await expect(service.execute({ key: "fp:1" }, handler)).rejects.toBeInstanceOf(
      IdempotencyPayloadMismatchError,
    );

    // 反向：已存记录不带指纹 -> 后续携带指纹的请求同样拒绝
    await service.execute({ key: "fp:2" }, handler);
    await expect(
      service.execute({ key: "fp:2", fingerprint: "sha256:bbb" }, handler),
    ).rejects.toBeInstanceOf(IdempotencyPayloadMismatchError);

    // 两端都无指纹时保持原有重放语义
    const replayed = await service.execute({ key: "fp:2" }, handler);
    expect(replayed.replayed).toBe(true);
    expect(calls).toBe(2);

    // 处理中（processing）记录同样执行 fail-closed 指纹校验
    const began = await service.begin({ key: "fp:3", fingerprint: "sha256:ccc" });
    expect(began.status).toBe("acquired");
    await expect(service.begin({ key: "fp:3" })).rejects.toBeInstanceOf(
      IdempotencyPayloadMismatchError,
    );
    if (began.status === "acquired") await began.lock.release();

    await service.close();
  });

  it("rejects invalid configuration and invalid keys", async () => {
    expect(() =>
      createIdempotencyService({
        store: new MemoryIdempotencyStore(),
        redis: createFakeRedisClient(),
      } as never),
    ).toThrow(IdempotencyConfigurationError);
    expect(() => createIdempotencyService({ ttlMs: 0 })).toThrow(IdempotencyConfigurationError);
    expect(() => createIdempotencyService({ mode: "bad" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => createIdempotencyService({ onConflict: "bad" as never })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => createIdempotencyService({ failureMode: "bad" as never })).toThrow(
      IdempotencyConfigurationError,
    );

    const service = createIdempotencyService({ maxKeyLength: 10 });
    await expect(service.execute({ key: "   " }, async () => 1)).rejects.toBeInstanceOf(
      IdempotencyKeyError,
    );
    await expect(service.execute({ key: "bad\r\nkey" }, async () => 1)).rejects.toBeInstanceOf(
      IdempotencyKeyError,
    );
    await expect(service.execute({ key: "12345678901" }, async () => 1)).rejects.toBeInstanceOf(
      IdempotencyKeyError,
    );
    await service.close();
  });
});
