import {
  packageLogger,
  type Disposable,
  type EventBus,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import {
  systemIdempotencyClock,
  type AcquireResult,
  type IdempotencyClock,
  type IdempotencyConflictStrategy,
  type IdempotencyFailureMode,
  type IdempotencyMode,
  type IdempotencyObserver,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "../contracts.ts";
import {
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyConflictError,
  IdempotencyStoreError,
} from "../errors.ts";
import { IDEMPOTENCY_EVENTS } from "../events.ts";
import { normalizeIdempotencyKey } from "../key.ts";
import { MemoryIdempotencyStore } from "../stores/memory.ts";
import { RedisIdempotencyStore, type RedisIdempotencyStoreOptions } from "../stores/redis/index.ts";
import { IdempotencyOutcomes } from "./outcomes.ts";
import { createIdempotencyLockHandle, type LockHandleDeps } from "./lock-handle.ts";
import {
  assertConflictStrategy,
  assertFailureMode,
  assertMode,
  assertPositiveInt,
  DEFAULT_LOCK_TTL_MS,
  DEFAULT_MAX_KEY_LENGTH,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TTL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  elapsed,
  isRedisClient,
  resolveDefaultRenewInterval,
  sleepWithAbort,
  TELEMETRY_ATTACH,
  TELEMETRY_SOURCE,
  validateIdempotencyServiceOptions,
  waitForSignalOrTimeout,
} from "./options.ts";
import type {
  IdempotencyBeginResult,
  IdempotencyExecuteOptions,
  IdempotencyExecuteResult,
  IdempotencyLockHandle,
  IdempotencyServiceOptions,
} from "./types.ts";
import { isArray, isFunc, isString } from "@sunxjs/core/internal";

/**
 * 幂等核心服务门面：
 * - 提供编程式 `execute(options, fn)` 与细粒度 `begin()` / `get()` / `delete()`；
 * - 统一处理锁获取、栅栏令牌、心跳续租、指纹比对、并发等待重放、故障降级、事件发布与结构化日志；
 * - 实现 Core 生命周期钩子，应用停机时幂等释放受管存储资源而不关闭外部复用连接。
 */
export class IdempotencyService implements OnApplicationShutdown, OnModuleDestroy, Disposable {
  readonly #outcomes: IdempotencyOutcomes;

  readonly #store: IdempotencyStore;
  readonly #ownsStore: boolean;
  readonly #ttl: number;
  readonly #lockTtl: number;
  readonly #renewInterval: number | undefined;
  readonly #mode: IdempotencyMode;
  readonly #onConflict: IdempotencyConflictStrategy;
  readonly #waitTimeout: number;
  readonly #pollInterval: number;
  readonly #failureMode: IdempotencyFailureMode;
  readonly #maxKeyLength: number;
  readonly #logger: Logger | undefined;
  readonly #eventBus: EventBus | undefined;
  readonly #observers: IdempotencyObserver[];
  #telemetrySources: Set<unknown> | undefined;
  readonly #clock: IdempotencyClock;
  readonly #activeTimers = new Set<ReturnType<typeof setTimeout>>();
  readonly #inFlightNotify = new Map<
    string,
    { readonly promise: Promise<void>; readonly resolve: () => void }
  >();
  readonly #lockHandleDeps: LockHandleDeps;
  #closed = false;

  constructor(options: IdempotencyServiceOptions = {}) {
    validateIdempotencyServiceOptions(options);

    if (options.store !== undefined) {
      this.#store = options.store;
      this.#ownsStore = options.ownsStore ?? false;
    } else if (options.redis !== undefined) {
      const redisOpts: RedisIdempotencyStoreOptions = isRedisClient(options.redis)
        ? { client: options.redis, clock: options.clock }
        : { clock: options.clock, ...options.redis };
      this.#store = new RedisIdempotencyStore(redisOpts);
      this.#ownsStore = options.ownsStore ?? true;
    } else {
      this.#store = new MemoryIdempotencyStore({ clock: options.clock });
      this.#ownsStore = options.ownsStore ?? true;
    }

    this.#ttl = options.ttl ?? DEFAULT_TTL_MS;
    this.#lockTtl = options.lockTtl ?? DEFAULT_LOCK_TTL_MS;
    this.#renewInterval = options.renewInterval;
    this.#mode = options.mode ?? "replay";
    this.#onConflict = options.onConflict ?? "reject";
    this.#waitTimeout = options.waitTimeout ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.#pollInterval = options.pollInterval ?? DEFAULT_POLL_INTERVAL_MS;
    this.#failureMode = options.failureMode ?? "fail-closed";
    this.#maxKeyLength = options.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
    this.#logger = options.logger ? packageLogger(options.logger, "idempotency") : undefined;
    this.#eventBus = options.eventBus;
    this.#observers = options.observer ? [options.observer] : [];
    this.#clock = options.clock ?? systemIdempotencyClock;

    this.#lockHandleDeps = {
      store: this.#store,
      clock: this.#clock,
      defaultTtl: this.#ttl,
      activeTimers: this.#activeTimers,
      isClosed: () => this.#closed,
      notifyWaiters: (key) => this.#notifyWaiters(key),
      emit: (event, payload) => this.#outcomes.emit(event, payload),
      observe: (observation) => this.#outcomes.observe(observation),
      logDebug: (message, context) => this.#outcomes.logDebug(message, context),
      logWarn: (message, context) => this.#outcomes.logWarn(message, context),
      logError: (message, error, context) => this.#outcomes.logError(message, error, context),
    };

    this.#outcomes = new IdempotencyOutcomes({
      store: this.#store,
      logger: this.#logger,
      eventBus: this.#eventBus,
      observers: this.#observers,
      clock: this.#clock,
    });
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `IdempotencyObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: IdempotencyObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      isArray(observer) ||
      !isFunc(observer.onOperation)
    ) {
      throw new IdempotencyConfigurationError("Idempotency observer must implement onOperation().");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#observers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }

  /** 底层存储实例名称（如 `"memory"`、`"redis"`）。 */
  get storeName(): string {
    return this.#store.name;
  }

  /** 当前服务是否负责关闭底层存储。 */
  get ownsStore(): boolean {
    return this.#ownsStore;
  }

  /** 服务是否已关闭。 */
  get closed(): boolean {
    return this.#closed;
  }

  /** 默认最大键长度。 */
  get maxKeyLength(): number {
    return this.#maxKeyLength;
  }

  /** 服务级默认并发冲突策略（`"reject"` 或 `"wait"`）。 */
  get onConflict(): IdempotencyConflictStrategy {
    return this.#onConflict;
  }

  /**
   * 编程式幂等执行入口：
   * - 首次调用获取锁并执行 `fn`，成功后缓存结果（`"replay"`）或仅记录完成态（`"lock-only"`）；
   * - 重复调用命中已完成记录时直接返回缓存结果 `{ value, replayed: true }`；
   * - 执行抛出异常时自动释放锁以允许安全重试。
   * - 完成态提交失败（存储异常或锁所有权丢失）时抛出 `IdempotencyStoreError`，
   *   绝不静默返回未持久化的结果（否则调用方重试会重复执行 `fn`）。
   */
  async execute<T>(
    options: IdempotencyExecuteOptions,
    fn: () => T | Promise<T>,
  ): Promise<IdempotencyExecuteResult<T>> {
    const rawKey = this.#qualifyExecuteKey(options.key, options.keyPrefix);
    const key = normalizeIdempotencyKey(rawKey, this.#maxKeyLength);
    const mode = options.mode ?? this.#mode;
    const ttl = options.ttl ?? this.#ttl;

    const began = await this.begin<T>({ ...options, key, keyPrefix: undefined });
    if (began.status === "replayed") {
      return {
        value: began.record.value as T,
        replayed: true,
        key,
      };
    }
    if (began.status === "bypassed") {
      const value = await fn();
      return { value, replayed: false, key };
    }

    const { lock } = began;
    let value: T;
    try {
      value = await fn();
    } catch (error) {
      await lock.release("handler-error");
      throw error;
    } finally {
      lock.stopHeartbeat();
    }

    // 提交完成态失败必须显式抛出：处理器已经执行过，若记录未持久化却静默返回成功，
    // 调用方重试会再次执行 fn —— 正是幂等要防止的重复执行。
    const persisted = await lock.complete(mode === "lock-only" ? undefined : value, ttl);
    if (!persisted) {
      throw new IdempotencyStoreError(
        this.#store.name,
        "complete",
        `Idempotency record for key "${key}" was not persisted (lock ownership lost or service closed).`,
      );
    }
    return { value, replayed: false, key };
  }

  /**
   * 细粒度幂等入口（供 `IdempotencyMiddleware` 或自定义编排使用）：
   * 尝试原子获取锁，处理指纹比对、完成态重放、并发等待与存储故障策略。
   */
  async begin<T = unknown>(options: IdempotencyExecuteOptions): Promise<IdempotencyBeginResult<T>> {
    this.#assertOpen();
    const rawKey = this.#qualifyExecuteKey(options.key, options.keyPrefix);
    const key = normalizeIdempotencyKey(rawKey, this.#maxKeyLength);
    const lockTtl =
      options.lockTtl === undefined ? this.#lockTtl : assertPositiveInt(options.lockTtl, "lockTtl");
    const renewInterval = resolveDefaultRenewInterval(
      lockTtl,
      options.renewInterval ?? this.#renewInterval,
    );
    const mode = options.mode === undefined ? this.#mode : assertMode(options.mode);
    const onConflict =
      options.onConflict === undefined
        ? this.#onConflict
        : assertConflictStrategy(options.onConflict);
    const waitTimeout =
      options.waitTimeout === undefined
        ? this.#waitTimeout
        : assertPositiveInt(options.waitTimeout, "waitTimeout");
    const pollInterval =
      options.pollInterval === undefined
        ? this.#pollInterval
        : assertPositiveInt(options.pollInterval, "pollInterval");
    const failureMode =
      options.failureMode === undefined
        ? this.#failureMode
        : assertFailureMode(options.failureMode);

    const startedAt = performance.now();
    const lockToken = Bun.randomUUIDv7();

    let acquireResult: AcquireResult<T>;
    try {
      acquireResult = await this.#store.acquire<T>({
        key,
        lockToken,
        lockTtl,
        ...(options.fingerprint === undefined ? {} : { fingerprint: options.fingerprint }),
      });
    } catch (error) {
      return this.#outcomes.handleStoreFailure(key, "acquire", failureMode, error, startedAt);
    }

    if (acquireResult.acquired) {
      this.#registerWaiter(key);
      const duration = elapsed(startedAt);
      this.#outcomes.logDebug("Idempotency lock acquired", {
        event: IDEMPOTENCY_EVENTS.RecordAcquired,
        key,
        store: this.#store.name,
        lockTtl,
        duration,
      });
      this.#outcomes.emit(IDEMPOTENCY_EVENTS.RecordAcquired, {
        key,
        store: this.#store.name,
        lockTtl,
        timestamp: this.#clock.now(),
      });
      this.#outcomes.observe({
        operation: "acquire",
        store: this.#store.name,
        key,
        duration,
        replayed: false,
      });
      return {
        status: "acquired",
        lock: this.#createLockHandle(
          key,
          lockToken,
          acquireResult.record.createdAt,
          options.fingerprint,
          lockTtl,
          renewInterval,
          startedAt,
        ),
      };
    }

    // 命中已有记录：先校验请求指纹一致性
    this.#outcomes.assertFingerprintMatch(
      key,
      acquireResult.record,
      options.fingerprint,
      startedAt,
    );

    if (acquireResult.record.state === "completed") {
      return this.#outcomes.handleCompletedHit(key, acquireResult.record, mode, false, startedAt);
    }

    // 命中 processing 并发中记录
    if (onConflict === "reject") {
      this.#outcomes.recordConflict(key, "in-flight", "reject", startedAt);
      throw new IdempotencyConflictError(key, "in-flight");
    }

    // onConflict === "wait"：优先合并监听同进程锁持有者的完成/释放信号，跨节点则回退轮询。
    const deadline = performance.now() + waitTimeout;
    while (performance.now() < deadline) {
      const remainingToDeadline = Math.max(1, Math.ceil(deadline - performance.now()));
      const localWaiter = this.#inFlightNotify.get(key);
      try {
        if (localWaiter !== undefined) {
          await waitForSignalOrTimeout(localWaiter.promise, remainingToDeadline, options.signal);
        } else {
          const remaining = Math.min(pollInterval, remainingToDeadline);
          await sleepWithAbort(remaining, options.signal);
        }
      } catch (abortErr) {
        this.#outcomes.recordConflict(key, "in-flight", "wait", startedAt);
        throw new IdempotencyConflictError(
          key,
          "in-flight",
          `Waiting for in-flight idempotency key "${key}" was aborted.`,
          { cause: abortErr },
        );
      }

      let current: IdempotencyRecord<T> | undefined;
      try {
        current = await this.#store.get<T>(key);
      } catch (error) {
        return this.#outcomes.handleStoreFailure(key, "get", failureMode, error, startedAt);
      }

      if (current === undefined) {
        // 前序请求失败并释放了锁，尝试重新抢占一次
        let retryAcquire: AcquireResult<T>;
        try {
          retryAcquire = await this.#store.acquire<T>({
            key,
            lockToken,
            lockTtl,
            ...(options.fingerprint === undefined ? {} : { fingerprint: options.fingerprint }),
          });
        } catch (error) {
          return this.#outcomes.handleStoreFailure(key, "acquire", failureMode, error, startedAt);
        }
        if (retryAcquire.acquired) {
          this.#registerWaiter(key);
          const duration = elapsed(startedAt);
          this.#outcomes.emit(IDEMPOTENCY_EVENTS.RecordAcquired, {
            key,
            store: this.#store.name,
            lockTtl,
            timestamp: this.#clock.now(),
          });
          this.#outcomes.observe({
            operation: "acquire",
            store: this.#store.name,
            key,
            duration,
            replayed: false,
          });
          return {
            status: "acquired",
            lock: this.#createLockHandle(
              key,
              lockToken,
              retryAcquire.record.createdAt,
              options.fingerprint,
              lockTtl,
              renewInterval,
              startedAt,
            ),
          };
        }
        current = retryAcquire.record;
      }

      this.#outcomes.assertFingerprintMatch(key, current, options.fingerprint, startedAt);
      if (current.state === "completed") {
        return this.#outcomes.handleCompletedHit(key, current, mode, true, startedAt);
      }
    }

    this.#outcomes.recordConflict(key, "in-flight", "wait", startedAt);
    throw new IdempotencyConflictError(
      key,
      "in-flight",
      `Timed out waiting ${waitTimeout}ms for in-flight idempotency key "${key}".`,
    );
  }

  /** 读取一条幂等记录快照（调试/诊断/管理端使用）。 */
  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined> {
    this.#assertOpen();
    const normalized = normalizeIdempotencyKey(key, this.#maxKeyLength);
    return this.#store.get<T>(normalized);
  }

  /** 主动删除一条幂等记录（常用于运维手工重置）。 */
  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const normalized = normalizeIdempotencyKey(key, this.#maxKeyLength);
    return this.#store.delete(normalized);
  }

  /** 幂等关闭服务；清理全部活跃续租定时器与等待者，并在 `ownsStore === true` 时关闭底层存储。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const timer of this.#activeTimers) {
      clearTimeout(timer);
    }
    this.#activeTimers.clear();
    for (const waiter of this.#inFlightNotify.values()) {
      waiter.resolve();
    }
    this.#inFlightNotify.clear();
    if (this.#ownsStore && isFunc(this.#store.close)) {
      await this.#store.close();
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  dispose(): Promise<void> {
    return this.close();
  }

  #qualifyExecuteKey(key: string, keyPrefix: string | undefined): string {
    if (keyPrefix === undefined || keyPrefix.length === 0) return key;
    if (!isString(keyPrefix) || /\s/.test(keyPrefix)) {
      throw new IdempotencyConfigurationError("keyPrefix must be a string without whitespace.");
    }
    return `${keyPrefix}:${key}`;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("IdempotencyService is closed.");
    }
  }

  #registerWaiter(key: string): void {
    if (this.#inFlightNotify.has(key)) return;
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    this.#inFlightNotify.set(key, { promise, resolve });
  }

  #notifyWaiters(key: string): void {
    const waiter = this.#inFlightNotify.get(key);
    if (waiter !== undefined) {
      this.#inFlightNotify.delete(key);
      waiter.resolve();
    }
  }

  #createLockHandle<T = unknown>(
    key: string,
    lockToken: string,
    createdAt: number,
    fingerprint: string | undefined,
    lockTtl: number,
    renewInterval: number,
    startedAt: number,
  ): IdempotencyLockHandle<T> {
    return createIdempotencyLockHandle<T>(
      this.#lockHandleDeps,
      key,
      lockToken,
      createdAt,
      fingerprint,
      lockTtl,
      renewInterval,
      startedAt,
    );
  }
}

Object.defineProperty(IdempotencyService.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "idempotency",
  enumerable: false,
});

/** 创建独立 `IdempotencyService` 实例的便捷工厂函数。 */
export function createIdempotencyService(
  options: IdempotencyServiceOptions = {},
): IdempotencyService {
  return new IdempotencyService(options);
}
