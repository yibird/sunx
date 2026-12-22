import { isRecord } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  RateLimitAlgorithm,
  RateLimitDecision,
  RateLimitStore,
  ResilienceClock,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import {
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceStoreError,
} from "../errors.ts";
import { RESILIENCE_EVENTS } from "../events.ts";
import {
  assertNonNegativeFinite,
  assertPolicyName,
  assertPositiveFinite,
  createEmitter,
  getNeverAbortedSignal,
  sleepWithAbort,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";
import { MemoryRateLimitStore } from "../stores/memory-rate-limit.ts";

/** 限流超额行为：`"reject"` 立即抛 `RateLimitExceededError`；`"wait"` 在 `maxWaitMs` 内平滑等待配额恢复。 */
export type RateLimitMode = "reject" | "wait";

/** 底层限流存储故障时的降级策略。 */
export type RateLimitFailureMode = "fail-open" | "fail-closed";

/** 内部符号：供 `@sunxjs/resilience/http` 在完整保留 `wait`/`reject`/`fail-open` 语义的同时捕获 `RateLimitDecision`。 */
export const EXECUTE_WITH_DECISION = Symbol.for("sunx.resilience.executeWithDecision");

/** `rateLimiter()` / `RateLimiterPolicy` 配置选项。 */
export interface RateLimiterOptions extends ResilienceRuntimeHooks {
  /** 策略名称，默认 `"rate-limiter"`。 */
  readonly name?: string;
  /** 限流算法：`"sliding-window"`（默认）或 `"token-bucket"`。 */
  readonly algorithm?: RateLimitAlgorithm;
  /** 窗口内最大允许请求数（或令牌桶容量）。 */
  readonly limit: number;
  /** 窗口时长（毫秒），或令牌桶等效周期（毫秒）。 */
  readonly windowMs: number;
  /** 令牌桶专用：每秒补充令牌速率（省略时自动按 `limit / (windowMs / 1000)` 推导）。 */
  readonly refillPerSecond?: number;
  /** 未传 `options.key` 时使用的默认限流键，默认 `"default"`。 */
  readonly defaultKey?: string;
  /** 超额时的处理模式，默认 `"reject"`。 */
  readonly mode?: RateLimitMode;
  /** `mode: "wait"` 下允许等待配额恢复的最大时长（毫秒），默认等于 `windowMs`。 */
  readonly maxWaitMs?: number;
  /** 自定义限流存储（如 `RedisRateLimitStore`）；省略时自动创建进程内 `MemoryRateLimitStore`。 */
  readonly store?: RateLimitStore;
  /** 是否由当前策略负责在 `dispose()` 时关闭 `store`；外部注入时默认 `false`，内部创建时恒为 `true`。 */
  readonly ownsStore?: boolean;
  /** 底层存储故障时的降级策略：`"fail-open"`（默认，告警放行）或 `"fail-closed"`（抛出存储错误拒绝）。 */
  readonly failureMode?: RateLimitFailureMode;
}

/**
 * 限流保护策略：支持滑动窗口计数与令牌桶双算法、多维度 Key 隔离、
 * `reject` / `wait` 双模式、内存与 Redis 可插拔存储及存储故障降级。
 */
export class RateLimiterPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "rate-limiter" as const;

  readonly #algorithm: RateLimitAlgorithm;
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #refillPerSecond: number | undefined;
  readonly #defaultKey: string;
  readonly #mode: RateLimitMode;
  readonly #maxWaitMs: number;
  readonly #store: RateLimitStore;
  readonly #ownsStore: boolean;
  readonly #failureMode: RateLimitFailureMode;
  readonly #emitter: ResilienceEmitter;
  #disposed = false;

  constructor(options: RateLimiterOptions) {
    if (!isRecord(options)) {
      throw new ResilienceConfigurationError("RateLimiterOptions must be an object.");
    }
    this.name = assertPolicyName(options.name, "rate-limiter");
    const algorithm = options.algorithm ?? "sliding-window";
    if (algorithm !== "sliding-window" && algorithm !== "token-bucket") {
      throw new ResilienceConfigurationError(
        `RateLimiter algorithm must be "sliding-window" or "token-bucket".`,
      );
    }
    const mode = options.mode ?? "reject";
    if (mode !== "reject" && mode !== "wait") {
      throw new ResilienceConfigurationError(`RateLimiter mode must be "reject" or "wait".`);
    }
    const failureMode = options.failureMode ?? "fail-open";
    if (failureMode !== "fail-open" && failureMode !== "fail-closed") {
      throw new ResilienceConfigurationError(
        `RateLimiter failureMode must be "fail-open" or "fail-closed".`,
      );
    }

    this.#algorithm = algorithm;
    this.#limit = assertPositiveFinite(options.limit, "limit");
    this.#windowMs = assertPositiveFinite(options.windowMs, "windowMs");
    this.#refillPerSecond =
      options.refillPerSecond === undefined
        ? undefined
        : assertPositiveFinite(options.refillPerSecond, "refillPerSecond");
    this.#defaultKey = assertPolicyName(options.defaultKey, "default");
    this.#mode = mode;
    this.#maxWaitMs =
      options.maxWaitMs === undefined
        ? this.#windowMs
        : assertNonNegativeFinite(options.maxWaitMs, "maxWaitMs");
    this.#failureMode = failureMode;
    this.#emitter = createEmitter(options);

    if (options.store !== undefined) {
      this.#store = options.store;
      this.#ownsStore = options.ownsStore ?? false;
    } else {
      this.#store = new MemoryRateLimitStore({ clock: options.clock });
      this.#ownsStore = true;
    }
  }

  get algorithm(): RateLimitAlgorithm {
    return this.#algorithm;
  }

  get limit(): number {
    return this.#limit;
  }

  get windowMs(): number {
    return this.#windowMs;
  }

  get mode(): RateLimitMode {
    return this.#mode;
  }

  get clock(): ResilienceClock {
    return this.#emitter.clock;
  }

  get ownsStore(): boolean {
    return this.#ownsStore;
  }

  /** 直接消费一次限流配额并返回结构化判定结果（供 HTTP 中间件生成 `RateLimit-*` 响应头使用）。 */
  async consume(key = this.#defaultKey, cost = 1): Promise<RateLimitDecision> {
    if (this.#disposed) {
      throw new ResilienceClosedError(`RateLimiter "${this.name}" is disposed.`);
    }
    const resolvedKey = assertPolicyName(key, this.#defaultKey);
    const resolvedCost = assertPositiveFinite(cost, "cost");
    const startedAt = this.#emitter.clock.now();

    try {
      const decision = await this.#store.consume({
        key: resolvedKey,
        algorithm: this.#algorithm,
        limit: this.#limit,
        windowMs: this.#windowMs,
        cost: resolvedCost,
        ...(this.#refillPerSecond === undefined ? {} : { refillPerSecond: this.#refillPerSecond }),
      });

      if (!decision.allowed) {
        if (this.#emitter.hasEventBus) {
          this.#emitter.emitEvent(RESILIENCE_EVENTS.RateLimitRejected, {
            policy: this.name,
            key: resolvedKey,
            limit: decision.limit,
            remaining: decision.remaining,
            retryAfterMs: decision.retryAfterMs,
            resetAt: decision.resetAt,
          });
        }
        if (this.#emitter.hasObservers) {
          this.#emitter.observe({
            policy: this.name,
            kind: this.kind,
            outcome: "rejected",
            key: resolvedKey,
            durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
            event: RESILIENCE_EVENTS.RateLimitRejected,
            metadata: {
              limit: decision.limit,
              remaining: decision.remaining,
              retryAfterMs: decision.retryAfterMs,
              resetAt: decision.resetAt,
            },
          });
        }
      }

      return decision;
    } catch (cause) {
      if (cause instanceof ResilienceClosedError || cause instanceof ResilienceConfigurationError) {
        throw cause;
      }
      const storeError =
        cause instanceof ResilienceStoreError
          ? cause
          : new ResilienceStoreError(
              this.#store.name,
              "consume",
              `Rate limiter "${this.name}" store "${this.#store.name}" failed for key "${resolvedKey}".`,
              { cause },
            );

      if (this.#failureMode === "fail-closed") {
        if (this.#emitter.hasLogger) {
          this.#emitter.logError(
            `Rate limiter "${this.name}" store failed in fail-closed mode`,
            storeError,
            {
              event: "resilience.rateLimit.storeFailed",
              policy: this.name,
              store: this.#store.name,
              key: resolvedKey,
              failureMode: this.#failureMode,
            },
          );
        }
        throw storeError;
      }

      if (this.#emitter.hasLogger) {
        this.#emitter.logWarn(
          `Rate limiter "${this.name}" store failed (failureMode=${this.#failureMode})`,
          {
            event: "resilience.rateLimit.storeFailed",
            policy: this.name,
            store: this.#store.name,
            key: resolvedKey,
            failureMode: this.#failureMode,
          },
        );
      }

      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "failure",
          key: resolvedKey,
          durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
          error: storeError,
          metadata: { store: this.#store.name, failureMode: this.#failureMode },
        });
      }

      // fail-open：降级放行，保障主链路可用性
      return Object.freeze({
        allowed: true,
        limit: this.#limit,
        remaining: this.#limit,
        resetAt: this.#emitter.clock.now() + this.#windowMs,
        retryAfterMs: 0,
      });
    }
  }

  /** 重置指定键的限流配额。 */
  async reset(key = this.#defaultKey): Promise<void> {
    if (this.#disposed) {
      throw new ResilienceClosedError(`RateLimiter "${this.name}" is disposed.`);
    }
    await this.#store.reset(key);
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    return this[EXECUTE_WITH_DECISION](fn, options);
  }

  async [EXECUTE_WITH_DECISION]<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
    onDecision?: (decision: RateLimitDecision) => void,
  ): Promise<T> {
    if (typeof fn !== "function") {
      throw new ResilienceConfigurationError("execute() requires a function.");
    }
    if (this.#disposed) {
      throw new ResilienceClosedError(`RateLimiter "${this.name}" is disposed.`);
    }
    const signal = options?.signal;
    throwIfAborted(signal);

    const key = options?.key ?? this.#defaultKey;
    const cost = options?.cost ?? 1;
    const deadline = this.#emitter.clock.now() + this.#maxWaitMs;
    let grantedDecision: RateLimitDecision;

    while (true) {
      throwIfAborted(signal);
      const decision = await this.consume(key, cost);
      if (decision.allowed) {
        grantedDecision = decision;
        break;
      }
      if (this.#mode === "reject") {
        throw new RateLimitExceededError({
          limit: decision.limit,
          remaining: decision.remaining,
          resetAt: decision.resetAt,
          retryAfterMs: decision.retryAfterMs,
          key,
          policyName: this.name,
        });
      }

      const now = this.#emitter.clock.now();
      const remainingWait = deadline - now;
      if (remainingWait <= 0 || decision.retryAfterMs > remainingWait) {
        throw new RateLimitExceededError({
          limit: decision.limit,
          remaining: decision.remaining,
          resetAt: decision.resetAt,
          retryAfterMs: decision.retryAfterMs,
          key,
          policyName: this.name,
        });
      }
      await sleepWithAbort(decision.retryAfterMs, signal);
    }

    onDecision?.(grantedDecision);
    const startedAt = this.#emitter.clock.now();
    const context: ResilienceContext = Object.freeze({
      signal: signal ?? getNeverAbortedSignal(),
      attempt: 1,
      policyName: this.name,
    });
    const result = await fn(context);
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "success",
        key,
        durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
      });
    }
    return result;
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        algorithm: this.#algorithm,
        limit: this.#limit,
        windowMs: this.#windowMs,
        mode: this.#mode,
        store: this.#store.name,
        failureMode: this.#failureMode,
      }),
    });
  }

  /** 幂等销毁；仅当 `ownsStore === true` 时关闭底层限流存储。 */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#ownsStore && typeof this.#store.close === "function") {
      await this.#store.close();
    }
  }
}

/** 创建限流器策略。 */
export function rateLimiter(options: RateLimiterOptions): RateLimiterPolicy {
  return new RateLimiterPolicy(options);
}
