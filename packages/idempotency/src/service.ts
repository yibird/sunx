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
  type CompleteInput,
  type IdempotencyClock,
  type IdempotencyConflictStrategy,
  type IdempotencyFailureMode,
  type IdempotencyMode,
  type IdempotencyObservation,
  type IdempotencyObserver,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "./contracts.ts";
import {
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyConflictError,
  IdempotencyPayloadMismatchError,
  IdempotencyStoreError,
} from "./errors.ts";
import { IDEMPOTENCY_EVENTS } from "./events.ts";
import { normalizeIdempotencyKey } from "./fingerprint.ts";
import { MemoryIdempotencyStore } from "./stores/memory.ts";
import {
  RedisIdempotencyStore,
  type RedisIdempotencyClient,
  type RedisIdempotencyStoreOptions,
} from "./stores/redis.ts";

/** `IdempotencyService` 公共配置字段。 */
export interface IdempotencyServiceBaseOptions {
  /**
   * 当前服务在 `close()` 时是否同时关闭 `store`。
   * 默认：自动创建的 store 为 `true`，外部传入的 `store` 为 `false`。
   */
  readonly ownsStore?: boolean;
  /** 已完成结果的默认保留时长（毫秒），默认 24 小时（`86_400_000`）。 */
  readonly ttlMs?: number;
  /** 处理中锁的默认租约时长（毫秒），默认 30 秒（`30_000`）。 */
  readonly lockTtlMs?: number;
  /**
   * 自动续租心跳间隔（毫秒）。
   * 默认为 `Math.floor(lockTtlMs / 3)`（当 `lockTtlMs >= 3000` 时开启）；传 `0` 关闭自动续租。
   */
  readonly renewIntervalMs?: number;
  /** 默认执行模式：`"replay"`（缓存并重放）或 `"lock-only"`（仅防重）。默认 `"replay"`。 */
  readonly mode?: IdempotencyMode;
  /** 并发冲突默认策略：`"reject"`（立即冲突）或 `"wait"`（轮询等待完成后重放）。默认 `"reject"`。 */
  readonly onConflict?: IdempotencyConflictStrategy;
  /** `onConflict: "wait"` 模式的最大等待时长（毫秒），默认 `5_000`。 */
  readonly waitTimeoutMs?: number;
  /** `onConflict: "wait"` 模式的轮询间隔（毫秒），默认 `50`。 */
  readonly pollIntervalMs?: number;
  /** 存储故障降级策略：`"fail-closed"`（默认）或 `"fail-open"`。 */
  readonly failureMode?: IdempotencyFailureMode;
  /** 幂等键最大字符长度，默认 `256`。 */
  readonly maxKeyLength?: number;
  /** 可选结构化日志器（经 `packageLogger(logger, "idempotency")` 包装）。 */
  readonly logger?: Logger;
  /** 可选 `@sunxjs/core` 事件总线，用于发布 `IDEMPOTENCY_EVENTS`。 */
  readonly eventBus?: EventBus;
  /** 可选旁路观测器（指标/追踪）。 */
  readonly observer?: IdempotencyObserver;
  /** 可注入时钟，便于 0ms 确定性单元测试。 */
  readonly clock?: IdempotencyClock;
}

/** `IdempotencyService` 配置选项；`store` 与 `redis` 在编译期与运行期均互斥。 */
export type IdempotencyServiceOptions = IdempotencyServiceBaseOptions &
  (
    | {
        /**
         * 自定义幂等存储（如 `MemoryIdempotencyStore`、`RedisIdempotencyStore` 或自定义实现）。
         * 若省略且未提供 `redis`，默认创建进程内 `MemoryIdempotencyStore`。
         */
        readonly store?: IdempotencyStore;
        readonly redis?: never;
      }
    | {
        readonly store?: never;
        /**
         * 便捷配置：直接传入已有 `Bun.RedisClient` / `ioredis` 客户端或 `RedisIdempotencyStoreOptions`，
         * 自动构造 `RedisIdempotencyStore` 并复用外部连接（不可与 `store` 同时传入）。
         */
        readonly redis?: RedisIdempotencyClient | RedisIdempotencyStoreOptions;
      }
  );

/** 编程式 `IdempotencyService.execute()` 的调用参数。 */
export interface IdempotencyExecuteOptions {
  /** 幂等键（不能为空白或含控制字符）。 */
  readonly key: string;
  /** 可选业务/接口命名前缀（如 `"orders:create"`），自动拼接为 `${keyPrefix}:${key}`。 */
  readonly keyPrefix?: string;
  /** 可选请求指纹；若与已有记录指纹不一致，抛出 `IdempotencyPayloadMismatchError`。 */
  readonly fingerprint?: string;
  /** 覆盖默认完成态 TTL（毫秒）。 */
  readonly ttlMs?: number;
  /** 覆盖默认处理中锁租约（毫秒）。 */
  readonly lockTtlMs?: number;
  /** 覆盖默认自动续租间隔（毫秒）；`0` 表示关闭。 */
  readonly renewIntervalMs?: number;
  /** 覆盖默认模式：`"replay"` 或 `"lock-only"`。 */
  readonly mode?: IdempotencyMode;
  /** 覆盖默认并发冲突策略：`"reject"` 或 `"wait"`。 */
  readonly onConflict?: IdempotencyConflictStrategy;
  /** 覆盖 `"wait"` 模式最大等待时长（毫秒）。 */
  readonly waitTimeoutMs?: number;
  /** 覆盖 `"wait"` 模式轮询间隔（毫秒）。 */
  readonly pollIntervalMs?: number;
  /** 覆盖存储故障策略：`"fail-closed"` 或 `"fail-open"`。 */
  readonly failureMode?: IdempotencyFailureMode;
  /** 可选取消信号；`"wait"` 轮询期间立即响应中止。 */
  readonly signal?: AbortSignal;
}

/** `IdempotencyService.execute()` 的返回值。 */
export interface IdempotencyExecuteResult<T> {
  readonly value: T;
  readonly replayed: boolean;
  readonly key: string;
}

/** 活跃锁句柄，供 HTTP 中间件等上层编排精细控制提交/释放与自动续租。 */
export interface IdempotencyLockHandle<T = unknown> {
  readonly key: string;
  readonly lockToken: string;
  readonly createdAt: number;
  readonly fingerprint?: string;
  /** 停止后台续租定时器（幂等）。 */
  stopHeartbeat(): void;
  /**
   * 原子提交完成态并停止续租。
   * - 返回 `false`：句柄已结算、服务已关闭或锁所有权已丢失（栅栏令牌校验失败），完成态**未**写入；
   * - 底层存储抛错时抛出 `IdempotencyStoreError`（绝不静默吞掉），调用方必须据此拒绝本次请求。
   */
  complete(value: T | undefined, ttlMs?: number): Promise<boolean>;
  /** 原子释放锁并停止续租；存储异常仅记录日志并返回 `false`，避免掩盖调用方原始错误。 */
  release(reason?: string): Promise<boolean>;
}

/** 上层调用 `begin()` 尝试进入幂等执行的结果联合类型。 */
export type IdempotencyBeginResult<T = unknown> =
  | { readonly status: "acquired"; readonly lock: IdempotencyLockHandle<T> }
  | { readonly status: "replayed"; readonly record: IdempotencyRecord<T>; readonly waited: boolean }
  | { readonly status: "bypassed"; readonly reason: "store-error"; readonly error: unknown };

const DEFAULT_TTL_MS = 86_400_000;
const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_MAX_KEY_LENGTH = 256;

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRedisClient(value: unknown): value is RedisIdempotencyClient {
  return (
    isObjectLike(value) && (typeof value.send === "function" || typeof value.call === "function")
  );
}

function assertPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new IdempotencyConfigurationError(`${label} must be a positive integer.`);
  }
  return value;
}

function assertNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new IdempotencyConfigurationError(`${label} must be a non-negative integer.`);
  }
  return value;
}

function assertMode(value: unknown): IdempotencyMode {
  if (value !== "replay" && value !== "lock-only") {
    throw new IdempotencyConfigurationError('mode must be "replay" or "lock-only".');
  }
  return value;
}

function assertConflictStrategy(value: unknown): IdempotencyConflictStrategy {
  if (value !== "reject" && value !== "wait") {
    throw new IdempotencyConfigurationError('onConflict must be "reject" or "wait".');
  }
  return value;
}

function assertFailureMode(value: unknown): IdempotencyFailureMode {
  if (value !== "fail-closed" && value !== "fail-open") {
    throw new IdempotencyConfigurationError('failureMode must be "fail-closed" or "fail-open".');
  }
  return value;
}

function resolveDefaultRenewInterval(lockTtlMs: number, explicit: number | undefined): number {
  if (explicit !== undefined) {
    return assertNonNegativeInt(explicit, "renewIntervalMs");
  }
  return lockTtlMs >= 3_000 ? Math.floor(lockTtlMs / 3) : 0;
}

function isIdempotencyStore(value: unknown): value is IdempotencyStore {
  return (
    isObjectLike(value) &&
    typeof value.name === "string" &&
    typeof value.acquire === "function" &&
    typeof value.complete === "function" &&
    typeof value.release === "function" &&
    typeof value.extend === "function" &&
    typeof value.get === "function" &&
    typeof value.delete === "function"
  );
}

/** 急切校验 `IdempotencyServiceOptions`，供 `IdempotencyModule.forRoot()` 与构造函数复用。 */
export function validateIdempotencyServiceOptions(options: unknown): void {
  if (options === undefined) return;
  if (!isObjectLike(options)) {
    throw new IdempotencyConfigurationError("IdempotencyService options must be an object.");
  }
  if (options.store !== undefined && options.redis !== undefined) {
    throw new IdempotencyConfigurationError(
      'Cannot specify both "store" and "redis" in IdempotencyService options.',
    );
  }
  if (options.store !== undefined && !isIdempotencyStore(options.store)) {
    throw new IdempotencyConfigurationError(
      "IdempotencyService store must implement IdempotencyStore.",
    );
  }
  if (options.redis !== undefined && !isObjectLike(options.redis)) {
    throw new IdempotencyConfigurationError(
      "IdempotencyService redis must be a Redis client or RedisIdempotencyStoreOptions.",
    );
  }
  if (options.ownsStore !== undefined && typeof options.ownsStore !== "boolean") {
    throw new IdempotencyConfigurationError("ownsStore must be a boolean.");
  }
  if (options.ttlMs !== undefined) assertPositiveInt(options.ttlMs, "ttlMs");
  if (options.lockTtlMs !== undefined) assertPositiveInt(options.lockTtlMs, "lockTtlMs");
  if (options.renewIntervalMs !== undefined) {
    assertNonNegativeInt(options.renewIntervalMs, "renewIntervalMs");
  }
  if (options.mode !== undefined) assertMode(options.mode);
  if (options.onConflict !== undefined) assertConflictStrategy(options.onConflict);
  if (options.waitTimeoutMs !== undefined)
    assertPositiveInt(options.waitTimeoutMs, "waitTimeoutMs");
  if (options.pollIntervalMs !== undefined) {
    assertPositiveInt(options.pollIntervalMs, "pollIntervalMs");
  }
  if (options.failureMode !== undefined) assertFailureMode(options.failureMode);
  if (options.maxKeyLength !== undefined) assertPositiveInt(options.maxKeyLength, "maxKeyLength");
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();

    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeReason(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

/**
 * 幂等核心服务门面：
 * - 提供编程式 `execute(options, fn)` 与细粒度 `begin()` / `get()` / `delete()`；
 * - 统一处理锁获取、栅栏令牌、心跳续租、指纹比对、并发等待重放、故障降级、事件发布与结构化日志；
 * - 实现 Core 生命周期钩子，应用停机时幂等释放受管存储资源而不关闭外部复用连接。
 */
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/** 幂等核心服务：封装锁获取/续租/提交/释放、并发冲突等待与响应重放。 */
export class IdempotencyService implements OnApplicationShutdown, OnModuleDestroy, Disposable {
  readonly #store: IdempotencyStore;
  readonly #ownsStore: boolean;
  readonly #ttlMs: number;
  readonly #lockTtlMs: number;
  readonly #renewIntervalMs: number | undefined;
  readonly #mode: IdempotencyMode;
  readonly #onConflict: IdempotencyConflictStrategy;
  readonly #waitTimeoutMs: number;
  readonly #pollIntervalMs: number;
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

    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
    this.#renewIntervalMs = options.renewIntervalMs;
    this.#mode = options.mode ?? "replay";
    this.#onConflict = options.onConflict ?? "reject";
    this.#waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#failureMode = options.failureMode ?? "fail-closed";
    this.#maxKeyLength = options.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
    this.#logger = options.logger ? packageLogger(options.logger, "idempotency") : undefined;
    this.#eventBus = options.eventBus;
    this.#observers = options.observer ? [options.observer] : [];
    this.#clock = options.clock ?? systemIdempotencyClock;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `IdempotencyObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: IdempotencyObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onOperation !== "function"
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
    const ttlMs = options.ttlMs ?? this.#ttlMs;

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
    const persisted = await lock.complete(mode === "lock-only" ? undefined : value, ttlMs);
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
    const lockTtlMs =
      options.lockTtlMs === undefined
        ? this.#lockTtlMs
        : assertPositiveInt(options.lockTtlMs, "lockTtlMs");
    const renewIntervalMs = resolveDefaultRenewInterval(
      lockTtlMs,
      options.renewIntervalMs ?? this.#renewIntervalMs,
    );
    const mode = options.mode === undefined ? this.#mode : assertMode(options.mode);
    const onConflict =
      options.onConflict === undefined
        ? this.#onConflict
        : assertConflictStrategy(options.onConflict);
    const waitTimeoutMs =
      options.waitTimeoutMs === undefined
        ? this.#waitTimeoutMs
        : assertPositiveInt(options.waitTimeoutMs, "waitTimeoutMs");
    const pollIntervalMs =
      options.pollIntervalMs === undefined
        ? this.#pollIntervalMs
        : assertPositiveInt(options.pollIntervalMs, "pollIntervalMs");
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
        lockTtlMs,
        ...(options.fingerprint === undefined ? {} : { fingerprint: options.fingerprint }),
      });
    } catch (error) {
      return this.#handleStoreFailure(key, "acquire", failureMode, error, startedAt);
    }

    if (acquireResult.acquired) {
      this.#registerWaiter(key);
      const durationMs = elapsedMs(startedAt);
      this.#logDebug("Idempotency lock acquired", {
        event: IDEMPOTENCY_EVENTS.RecordAcquired,
        key,
        store: this.#store.name,
        lockTtlMs,
        durationMs,
      });
      this.#emit(IDEMPOTENCY_EVENTS.RecordAcquired, {
        key,
        store: this.#store.name,
        lockTtlMs,
        timestamp: this.#clock.now(),
      });
      this.#observe({
        operation: "acquire",
        store: this.#store.name,
        key,
        durationMs,
        replayed: false,
      });
      return {
        status: "acquired",
        lock: this.#createLockHandle(
          key,
          lockToken,
          acquireResult.record.createdAt,
          options.fingerprint,
          lockTtlMs,
          renewIntervalMs,
          startedAt,
        ),
      };
    }

    // 命中已有记录：先校验请求指纹一致性
    this.#assertFingerprintMatch(key, acquireResult.record, options.fingerprint, startedAt);

    if (acquireResult.record.state === "completed") {
      return this.#handleCompletedHit(key, acquireResult.record, mode, false, startedAt);
    }

    // 命中 processing 并发中记录
    if (onConflict === "reject") {
      this.#recordConflict(key, "in-flight", "reject", startedAt);
      throw new IdempotencyConflictError(key, "in-flight");
    }

    // onConflict === "wait"：优先合并监听同进程锁持有者的完成/释放信号，跨节点则回退轮询。
    const deadline = performance.now() + waitTimeoutMs;
    while (performance.now() < deadline) {
      const remainingToDeadline = Math.max(1, Math.ceil(deadline - performance.now()));
      const localWaiter = this.#inFlightNotify.get(key);
      try {
        if (localWaiter !== undefined) {
          await waitForSignalOrTimeout(localWaiter.promise, remainingToDeadline, options.signal);
        } else {
          const remaining = Math.min(pollIntervalMs, remainingToDeadline);
          await sleepWithAbort(remaining, options.signal);
        }
      } catch (abortErr) {
        this.#recordConflict(key, "in-flight", "wait", startedAt);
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
        return this.#handleStoreFailure(key, "get", failureMode, error, startedAt);
      }

      if (current === undefined) {
        // 前序请求失败并释放了锁，尝试重新抢占一次
        let retryAcquire: AcquireResult<T>;
        try {
          retryAcquire = await this.#store.acquire<T>({
            key,
            lockToken,
            lockTtlMs,
            ...(options.fingerprint === undefined ? {} : { fingerprint: options.fingerprint }),
          });
        } catch (error) {
          return this.#handleStoreFailure(key, "acquire", failureMode, error, startedAt);
        }
        if (retryAcquire.acquired) {
          this.#registerWaiter(key);
          const durationMs = elapsedMs(startedAt);
          this.#emit(IDEMPOTENCY_EVENTS.RecordAcquired, {
            key,
            store: this.#store.name,
            lockTtlMs,
            timestamp: this.#clock.now(),
          });
          this.#observe({
            operation: "acquire",
            store: this.#store.name,
            key,
            durationMs,
            replayed: false,
          });
          return {
            status: "acquired",
            lock: this.#createLockHandle(
              key,
              lockToken,
              retryAcquire.record.createdAt,
              options.fingerprint,
              lockTtlMs,
              renewIntervalMs,
              startedAt,
            ),
          };
        }
        current = retryAcquire.record;
      }

      this.#assertFingerprintMatch(key, current, options.fingerprint, startedAt);
      if (current.state === "completed") {
        return this.#handleCompletedHit(key, current, mode, true, startedAt);
      }
    }

    this.#recordConflict(key, "in-flight", "wait", startedAt);
    throw new IdempotencyConflictError(
      key,
      "in-flight",
      `Timed out waiting ${waitTimeoutMs}ms for in-flight idempotency key "${key}".`,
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
    if (this.#ownsStore && typeof this.#store.close === "function") {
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
    if (typeof keyPrefix !== "string" || /\s/.test(keyPrefix)) {
      throw new IdempotencyConfigurationError("keyPrefix must be a string without whitespace.");
    }
    return `${keyPrefix}:${key}`;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("IdempotencyService is closed.");
    }
  }

  #assertFingerprintMatch(
    key: string,
    record: IdempotencyRecord<unknown>,
    incomingFingerprint: string | undefined,
    startedAt: number,
  ): void {
    // 指纹校验必须 fail-closed：只要已存记录带指纹，本次请求就必须携带完全一致的指纹；
    // 「一方有指纹、另一方没有」同样视为不匹配，否则攻击者或缺陷客户端可用同一 Key 换 Body 重放。
    if (incomingFingerprint !== record.fingerprint) {
      const durationMs = elapsedMs(startedAt);
      this.#logWarn("Idempotency request fingerprint mismatch", {
        event: IDEMPOTENCY_EVENTS.RecordMismatch,
        key,
        store: this.#store.name,
        durationMs,
      });
      this.#emit(IDEMPOTENCY_EVENTS.RecordMismatch, {
        key,
        store: this.#store.name,
        timestamp: this.#clock.now(),
      });
      this.#observe({
        operation: "mismatch",
        store: this.#store.name,
        key,
        durationMs,
        replayed: false,
      });
      throw new IdempotencyPayloadMismatchError(key);
    }
  }

  #handleCompletedHit<T>(
    key: string,
    record: IdempotencyRecord<T>,
    mode: IdempotencyMode,
    waited: boolean,
    startedAt: number,
  ): IdempotencyBeginResult<T> {
    if (mode === "lock-only") {
      this.#recordConflict(key, "completed", "reject", startedAt);
      throw new IdempotencyConflictError(key, "completed");
    }
    const durationMs = elapsedMs(startedAt);
    this.#logDebug("Idempotency record replayed", {
      event: IDEMPOTENCY_EVENTS.RecordReplayed,
      key,
      store: this.#store.name,
      waited,
      durationMs,
    });
    this.#emit(IDEMPOTENCY_EVENTS.RecordReplayed, {
      key,
      store: this.#store.name,
      waited,
      durationMs,
      timestamp: this.#clock.now(),
    });
    this.#observe({
      operation: "replay",
      store: this.#store.name,
      key,
      durationMs,
      replayed: true,
    });
    return { status: "replayed", record, waited };
  }

  #recordConflict(
    key: string,
    reason: "in-flight" | "completed",
    strategy: IdempotencyConflictStrategy,
    startedAt: number,
  ): void {
    const durationMs = elapsedMs(startedAt);
    this.#logDebug("Idempotency conflict detected", {
      event: IDEMPOTENCY_EVENTS.RecordConflict,
      key,
      store: this.#store.name,
      reason,
      strategy,
      durationMs,
    });
    this.#emit(IDEMPOTENCY_EVENTS.RecordConflict, {
      key,
      store: this.#store.name,
      reason,
      strategy,
      timestamp: this.#clock.now(),
    });
    this.#observe({
      operation: "conflict",
      store: this.#store.name,
      key,
      durationMs,
      replayed: false,
    });
  }

  #handleStoreFailure(
    key: string,
    operation: string,
    failureMode: IdempotencyFailureMode,
    error: unknown,
    startedAt: number,
  ): IdempotencyBeginResult<never> {
    const durationMs = elapsedMs(startedAt);
    const wrapped =
      error instanceof IdempotencyStoreError
        ? error
        : new IdempotencyStoreError(
            this.#store.name,
            operation,
            `Idempotency store "${this.#store.name}" failed during "${operation}".`,
            { cause: error },
          );

    this.#logWarn("Idempotency store operation failed", {
      event: IDEMPOTENCY_EVENTS.StoreFailed,
      key,
      store: this.#store.name,
      operation,
      failureMode,
      reason: safeReason(error),
      durationMs,
    });
    this.#emit(IDEMPOTENCY_EVENTS.StoreFailed, {
      key,
      store: this.#store.name,
      operation,
      failureMode,
      reason: safeReason(error),
      timestamp: this.#clock.now(),
    });
    this.#observe({
      operation: "store-error",
      store: this.#store.name,
      key,
      durationMs,
      error: wrapped,
    });

    if (failureMode === "fail-open") {
      return { status: "bypassed", reason: "store-error", error: wrapped };
    }
    throw wrapped;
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
    lockTtlMs: number,
    renewIntervalMs: number,
    startedAt: number,
  ): IdempotencyLockHandle<T> {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stopHeartbeat = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#activeTimers.delete(timer);
        timer = undefined;
      }
    };

    const scheduleRenewal = (): void => {
      if (renewIntervalMs <= 0 || settled || this.#closed) return;
      timer = setTimeout(() => {
        if (timer !== undefined) {
          this.#activeTimers.delete(timer);
          timer = undefined;
        }
        if (settled || this.#closed) return;
        const extStart = performance.now();
        void this.#store.extend(key, lockToken, lockTtlMs).then(
          (ok) => {
            this.#observe({
              operation: "extend",
              store: this.#store.name,
              key,
              durationMs: elapsedMs(extStart),
            });
            if (ok) {
              scheduleRenewal();
            } else {
              stopHeartbeat();
            }
          },
          (cause) => {
            this.#logWarn("Idempotency lock heartbeat extend failed", {
              event: IDEMPOTENCY_EVENTS.StoreFailed,
              key,
              store: this.#store.name,
              operation: "extend",
              reason: safeReason(cause),
            });
            scheduleRenewal();
          },
        );
      }, renewIntervalMs);
      timer.unref?.();
      this.#activeTimers.add(timer);
    };

    if (renewIntervalMs > 0) {
      scheduleRenewal();
    }

    return {
      key,
      lockToken,
      createdAt,
      ...(fingerprint === undefined ? {} : { fingerprint }),
      stopHeartbeat,
      complete: async <T = unknown>(value: T | undefined, ttlMs?: number): Promise<boolean> => {
        if (settled) return false;
        settled = true;
        stopHeartbeat();
        if (this.#closed) {
          this.#notifyWaiters(key);
          return false;
        }

        const effectiveTtlMs =
          ttlMs === undefined ? this.#ttlMs : assertPositiveInt(ttlMs, "ttlMs");
        const input: CompleteInput<T> = {
          key,
          lockToken,
          ttlMs: effectiveTtlMs,
          createdAt,
          ...(fingerprint === undefined ? {} : { fingerprint }),
          ...(value === undefined ? {} : { value }),
        };
        try {
          const ok = await this.#store.complete(input);
          const durationMs = elapsedMs(startedAt);
          if (ok) {
            this.#logDebug("Idempotency record completed", {
              event: IDEMPOTENCY_EVENTS.RecordCompleted,
              key,
              store: this.#store.name,
              ttlMs: effectiveTtlMs,
              durationMs,
            });
            this.#emit(IDEMPOTENCY_EVENTS.RecordCompleted, {
              key,
              store: this.#store.name,
              ttlMs: effectiveTtlMs,
              durationMs,
              timestamp: this.#clock.now(),
            });
            this.#observe({
              operation: "complete",
              store: this.#store.name,
              key,
              durationMs,
              replayed: false,
            });
          } else {
            this.#logWarn("Idempotency complete skipped because lock ownership was lost", {
              event: IDEMPOTENCY_EVENTS.RecordReleased,
              key,
              store: this.#store.name,
              reason: "lock-lost",
              durationMs,
            });
          }
          return ok;
        } catch (cause) {
          const wrapped =
            cause instanceof IdempotencyStoreError
              ? cause
              : new IdempotencyStoreError(
                  this.#store.name,
                  "complete",
                  `Idempotency store "${this.#store.name}" failed during "complete".`,
                  { cause },
                );
          this.#logError("Idempotency store complete failed", cause, {
            event: IDEMPOTENCY_EVENTS.StoreFailed,
            key,
            store: this.#store.name,
            operation: "complete",
          });
          this.#emit(IDEMPOTENCY_EVENTS.StoreFailed, {
            key,
            store: this.#store.name,
            operation: "complete",
            // 提交失败一律 fail-closed：处理器已执行，静默返回 false 会让调用方拿到「假成功」。
            failureMode: "fail-closed",
            reason: safeReason(cause),
            timestamp: this.#clock.now(),
          });
          this.#observe({
            operation: "store-error",
            store: this.#store.name,
            key,
            durationMs: elapsedMs(startedAt),
            error: wrapped,
          });
          // 向上抛出，让上层把「记录未持久化」转成明确的失败响应（HTTP 场景为 503）。
          throw wrapped;
        } finally {
          this.#notifyWaiters(key);
        }
      },
      release: async (reason = "released"): Promise<boolean> => {
        if (settled) return false;
        settled = true;
        stopHeartbeat();
        if (this.#closed) {
          this.#notifyWaiters(key);
          return false;
        }

        try {
          const ok = await this.#store.release(key, lockToken);
          const durationMs = elapsedMs(startedAt);
          if (ok) {
            this.#logDebug("Idempotency lock released", {
              event: IDEMPOTENCY_EVENTS.RecordReleased,
              key,
              store: this.#store.name,
              reason,
              durationMs,
            });
            this.#emit(IDEMPOTENCY_EVENTS.RecordReleased, {
              key,
              store: this.#store.name,
              reason,
              timestamp: this.#clock.now(),
            });
            this.#observe({
              operation: "release",
              store: this.#store.name,
              key,
              durationMs,
              replayed: false,
            });
          }
          return ok;
        } catch (cause) {
          this.#logError("Idempotency store release failed", cause, {
            event: IDEMPOTENCY_EVENTS.StoreFailed,
            key,
            store: this.#store.name,
            operation: "release",
          });
          this.#observe({
            operation: "store-error",
            store: this.#store.name,
            key,
            durationMs: elapsedMs(startedAt),
            error: cause,
          });
          return false;
        } finally {
          this.#notifyWaiters(key);
        }
      },
    };
  }

  #emit(event: string, payload: Readonly<Record<string, unknown>>): void {
    if (this.#eventBus === undefined) return;
    try {
      const frozen = Object.freeze({ ...payload });
      this.#eventBus.emit(event, frozen);
    } catch {
      // 事件发布属于旁路通知，绝不影响主流程
    }
  }

  #observe(observation: IdempotencyObservation): void {
    if (this.#observers.length === 0) return;
    const frozen = Object.freeze(observation);
    for (const observer of this.#observers) {
      try {
        const result = observer.onOperation(frozen);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 观测钩子异常完全隔离
      }
    }
  }

  #logDebug(message: string, context: Record<string, unknown>): void {
    try {
      this.#logger?.debug(message, context);
    } catch {
      // 日志异常完全隔离
    }
  }

  #logWarn(message: string, context: Record<string, unknown>): void {
    try {
      this.#logger?.warn(message, context);
    } catch {
      // 日志异常完全隔离
    }
  }

  #logError(message: string, error: unknown, context: Record<string, unknown>): void {
    try {
      this.#logger?.error(message, error, context);
    } catch {
      // 日志异常完全隔离
    }
  }
}

Object.defineProperty(IdempotencyService.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "idempotency",
  enumerable: false,
});

function waitForSignalOrTimeout(
  waiter: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finishResolve = (): void => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      if (done) return;
      done = true;
      cleanup();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(finishResolve, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    waiter.then(finishResolve, finishResolve);
  });
}

function elapsedMs(startedAt: number): number {
  return Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
}

/** 创建独立 `IdempotencyService` 实例的便捷工厂函数。 */
export function createIdempotencyService(
  options: IdempotencyServiceOptions = {},
): IdempotencyService {
  return new IdempotencyService(options);
}
