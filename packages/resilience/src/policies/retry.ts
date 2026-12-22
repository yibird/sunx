import { silenceRejection } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  ResilienceClock,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import { systemResilienceClock } from "../contracts.ts";
import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResiliencePolicyNotFoundError,
} from "../errors.ts";
import { RESILIENCE_EVENTS } from "../events.ts";
import {
  assertNonNegativeFinite,
  assertObject,
  assertPolicyName,
  assertPositiveFinite,
  assertPositiveInteger,
  assertUnitRate,
  createEmitter,
  getNeverAbortedSignal,
  sleepWithAbort,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";

/** 退避算法种类。 */
export type RetryBackoffStrategy = "fixed" | "linear" | "exponential";

/** 抖动算法种类，默认 `"full"` 缓解重试惊群效应。 */
export type RetryJitterStrategy = "none" | "full" | "equal" | "decorrelated";

export interface RetryAttemptInfo {
  readonly policy: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly reason: "error" | "result";
  readonly error?: unknown;
  readonly result?: unknown;
}

/** `RetryBudget` 配置选项（基于滑动窗口防止级联重试风暴）。 */
export interface RetryBudgetOptions {
  /** 统计窗口时长（毫秒），默认 `10_000`。 */
  readonly ttlMs?: number;
  /** 允许重试次数占正常请求数的最大比例 `(0, 1]`，默认 `0.2`（20%）。 */
  readonly retryRatio?: number;
  /** 低流量兜底：每秒至少允许的重试次数，默认 `10`。 */
  readonly minRetriesPerSecond?: number;
  /** 时间桶数量（1–60），默认 `10`。 */
  readonly bucketCount?: number;
  /** 可注入时钟。 */
  readonly clock?: ResilienceClock;
}

export interface RetryBudgetStats {
  readonly requests: number;
  readonly retries: number;
  readonly maxRetriesAllowed: number;
  readonly remainingRetries: number;
}

interface BudgetBucket {
  slot: number;
  requests: number;
  retries: number;
}

/**
 * 重试预算器（借鉴 Google SRE / Envoy Retry Budget）：
 * 当下游全面雪崩时将额外重试流量控制在总请求的固定比例内，避免放大故障。
 */
export class RetryBudget {
  readonly #ttlMs: number;
  readonly #retryRatio: number;
  readonly #minRetriesPerWindow: number;
  readonly #bucketCount: number;
  readonly #bucketMs: number;
  readonly #clock: ResilienceClock;
  readonly #buckets: BudgetBucket[];

  constructor(options: RetryBudgetOptions = {}) {
    assertObject(options, "RetryBudget options must be an object.");
    this.#ttlMs =
      options.ttlMs === undefined ? 10_000 : assertPositiveFinite(options.ttlMs, "ttlMs");
    this.#retryRatio =
      options.retryRatio === undefined ? 0.2 : assertUnitRate(options.retryRatio, "retryRatio");
    const minRetriesPerSecond =
      options.minRetriesPerSecond === undefined
        ? 10
        : assertNonNegativeFinite(options.minRetriesPerSecond, "minRetriesPerSecond");
    const bucketCount =
      options.bucketCount === undefined
        ? 10
        : assertPositiveInteger(options.bucketCount, "bucketCount");
    if (bucketCount > 60) {
      throw new ResilienceConfigurationError("RetryBudget bucketCount must be <= 60.");
    }
    this.#bucketCount = bucketCount;
    this.#bucketMs = Math.max(1, this.#ttlMs / bucketCount);
    this.#minRetriesPerWindow = Math.floor(minRetriesPerSecond * (this.#ttlMs / 1000));
    this.#clock = options.clock ?? systemResilienceClock;
    this.#buckets = Array.from({ length: bucketCount }, () => ({
      slot: -1,
      requests: 0,
      retries: 0,
    }));
  }

  /** 记录一次原始请求。 */
  recordRequest(): void {
    const bucket = this.#currentBucket();
    bucket.requests += 1;
  }

  /** 尝试消耗一次重试预算；返回 `true` 表示放行，返回 `false` 表示预算耗尽。 */
  tryAcquireRetry(): boolean {
    const { requests, retries, maxRetriesAllowed } = this.stats();
    if (retries >= maxRetriesAllowed && retries >= Math.floor(requests * this.#retryRatio)) {
      return false;
    }
    const bucket = this.#currentBucket();
    bucket.retries += 1;
    return true;
  }

  /** 读取当前窗口内的请求数、已用重试数与剩余预算快照。 */
  stats(): RetryBudgetStats {
    const nowSlot = Math.floor(this.#clock.now() / this.#bucketMs);
    const oldestValidSlot = nowSlot - this.#bucketCount + 1;
    let requests = 0;
    let retries = 0;
    for (const bucket of this.#buckets) {
      if (bucket.slot >= oldestValidSlot && bucket.slot <= nowSlot) {
        requests += bucket.requests;
        retries += bucket.retries;
      }
    }
    const maxRetriesAllowed = Math.max(
      this.#minRetriesPerWindow,
      Math.floor(requests * this.#retryRatio),
    );
    return Object.freeze({
      requests,
      retries,
      maxRetriesAllowed,
      remainingRetries: Math.max(0, maxRetriesAllowed - retries),
    });
  }

  /** 清空全部统计桶。 */
  reset(): void {
    for (const bucket of this.#buckets) {
      bucket.slot = -1;
      bucket.requests = 0;
      bucket.retries = 0;
    }
  }

  #currentBucket(): BudgetBucket {
    const slot = Math.floor(this.#clock.now() / this.#bucketMs);
    const index = ((slot % this.#bucketCount) + this.#bucketCount) % this.#bucketCount;
    const bucket = this.#buckets[index]!;
    if (bucket.slot !== slot) {
      bucket.slot = slot;
      bucket.requests = 0;
      bucket.retries = 0;
    }
    return bucket;
  }
}

/** `retry()` / `RetryPolicy` 配置选项。 */
export interface RetryPolicyOptions extends ResilienceRuntimeHooks {
  /** 策略名称，默认 `"retry"`。 */
  readonly name?: string;
  /** 最大总尝试次数（含首次，必须 >= 1），默认 `3`。 */
  readonly maxAttempts?: number;
  /** 退避策略，默认 `"exponential"`。 */
  readonly backoff?: RetryBackoffStrategy;
  /** 基础延迟（毫秒），默认 `100`。 */
  readonly baseDelayMs?: number;
  /** 单次最大退避延迟（毫秒），默认 `30_000`。 */
  readonly maxDelayMs?: number;
  /** 指数退避倍增因子，默认 `2`。 */
  readonly factor?: number;
  /** 抖动策略，默认 `"full"`。 */
  readonly jitter?: RetryJitterStrategy;
  /** 可注入随机数源 `[0, 1)`，用于确定性单测。 */
  readonly random?: () => number;
  /** 自定义错误可重试判定；未提供时默认排除配置/关闭/熔断/舱壁/限流/Abort 错误。 */
  readonly shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** 可选返回值可重试判定（例如 HTTP 503/429 响应无需抛错即可触发重试）。 */
  readonly shouldRetryResult?: (result: unknown, attempt: number) => boolean;
  /** 可选服务端 `Retry-After` 覆盖提示（返回非负毫秒数时优先使用，仍受 `maxDelayMs` 上限约束）。 */
  readonly retryAfter?: (error: unknown, result: unknown, attempt: number) => number | undefined;
  /** 可选重试预算器，防止雪崩期重试放大。 */
  readonly budget?: RetryBudget;
  /** 每次重试退避前触发的旁路回调（异常自动隔离）。 */
  readonly onRetry?: (info: RetryAttemptInfo) => void | Promise<void>;
}

/** 计算给定尝试序号与退避策略下的重试延迟（毫秒）。 */
export function calculateRetryDelay(options: {
  readonly attempt: number;
  readonly backoff: RetryBackoffStrategy;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly factor: number;
  readonly jitter: RetryJitterStrategy;
  readonly previousDelayMs?: number;
  readonly random?: () => number;
}): number {
  const rand = options.random ?? Math.random;
  const clampedRand = Math.min(1, Math.max(0, rand()));
  let raw: number;

  if (options.jitter === "decorrelated") {
    const prev = options.previousDelayMs ?? options.baseDelayMs;
    const upper = Math.max(options.baseDelayMs, prev * 3);
    raw = options.baseDelayMs + clampedRand * (upper - options.baseDelayMs);
    return Math.round(Math.min(options.maxDelayMs, Math.max(0, raw)));
  }

  if (options.backoff === "fixed") {
    raw = options.baseDelayMs;
  } else if (options.backoff === "linear") {
    raw = options.baseDelayMs * options.attempt;
  } else {
    raw = options.baseDelayMs * options.factor ** (options.attempt - 1);
  }

  const capped = Math.min(options.maxDelayMs, Math.max(0, raw));
  if (options.jitter === "none" || capped === 0) {
    return Math.round(capped);
  }
  if (options.jitter === "equal") {
    const half = capped / 2;
    return Math.round(half + clampedRand * half);
  }
  // full jitter: [0, capped]
  return Math.round(clampedRand * capped);
}

function defaultShouldRetry(error: unknown): boolean {
  if (
    error instanceof ResilienceConfigurationError ||
    error instanceof ResilienceClosedError ||
    error instanceof ResiliencePolicyNotFoundError ||
    error instanceof CircuitOpenError ||
    error instanceof BulkheadRejectedError ||
    error instanceof RateLimitExceededError
  ) {
    return false;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  ) {
    return false;
  }
  return true;
}

/**
 * 智能重试策略：支持固定/线性/指数退避、多种抖动、异常与结果双判定、
 * `Retry-After` 提示、`RetryBudget` 防风暴与 `AbortSignal` 即时取消。
 */
export class RetryPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "retry" as const;

  readonly #maxAttempts: number;
  readonly #backoff: RetryBackoffStrategy;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #factor: number;
  readonly #jitter: RetryJitterStrategy;
  readonly #random: () => number;
  readonly #shouldRetry: (error: unknown, attempt: number) => boolean;
  readonly #shouldRetryResult: ((result: unknown, attempt: number) => boolean) | undefined;
  readonly #retryAfter:
    ((error: unknown, result: unknown, attempt: number) => number | undefined) | undefined;
  readonly #budget: RetryBudget | undefined;
  readonly #onRetry: ((info: RetryAttemptInfo) => void | Promise<void>) | undefined;
  readonly #emitter: ResilienceEmitter;

  constructor(options: RetryPolicyOptions = {}) {
    assertObject(options, "RetryPolicy options must be an object.");
    this.name = assertPolicyName(options.name, "retry");
    this.#maxAttempts =
      options.maxAttempts === undefined
        ? 3
        : assertPositiveInteger(options.maxAttempts, "maxAttempts");

    const backoff = options.backoff ?? "exponential";
    if (backoff !== "fixed" && backoff !== "linear" && backoff !== "exponential") {
      throw new ResilienceConfigurationError(
        `RetryPolicy backoff must be "fixed", "linear", or "exponential".`,
      );
    }
    const jitter = options.jitter ?? "full";
    if (jitter !== "none" && jitter !== "full" && jitter !== "equal" && jitter !== "decorrelated") {
      throw new ResilienceConfigurationError(
        `RetryPolicy jitter must be "none", "full", "equal", or "decorrelated".`,
      );
    }
    this.#backoff = backoff;
    this.#jitter = jitter;
    this.#baseDelayMs =
      options.baseDelayMs === undefined
        ? 100
        : assertNonNegativeFinite(options.baseDelayMs, "baseDelayMs");
    this.#maxDelayMs =
      options.maxDelayMs === undefined
        ? 30_000
        : assertNonNegativeFinite(options.maxDelayMs, "maxDelayMs");
    this.#factor =
      options.factor === undefined ? 2 : assertPositiveFinite(options.factor, "factor");
    this.#random = options.random ?? Math.random;
    this.#shouldRetry = options.shouldRetry ?? defaultShouldRetry;
    this.#shouldRetryResult = options.shouldRetryResult;
    this.#retryAfter = options.retryAfter;
    this.#budget = options.budget;
    this.#onRetry = options.onRetry;
    this.#emitter = createEmitter(options);
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    if (typeof fn !== "function") {
      throw new ResilienceConfigurationError("execute() requires a function.");
    }
    const signal = options?.signal;
    throwIfAborted(signal);

    this.#budget?.recordRequest();
    const startedAt = this.#emitter.clock.now();
    let previousDelayMs = this.#baseDelayMs;

    for (let attempt = 1; attempt <= this.#maxAttempts; attempt++) {
      throwIfAborted(signal);
      const context: ResilienceContext = Object.freeze({
        signal: signal ?? getNeverAbortedSignal(),
        attempt,
        policyName: this.name,
      });

      try {
        const result = await fn(context);
        const retryResult =
          attempt < this.#maxAttempts &&
          this.#shouldRetryResult !== undefined &&
          !signal?.aborted &&
          this.#shouldRetryResult(result, attempt);

        if (!retryResult) {
          if (this.#emitter.hasObservers) {
            this.#emitter.observe({
              policy: this.name,
              kind: this.kind,
              outcome: "success",
              attempt,
              durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
            });
          }
          return result;
        }

        if (this.#budget && !this.#budget.tryAcquireRetry()) {
          this.#emitExhausted(attempt, true, startedAt);
          return result;
        }

        const delayMs = this.#computeDelay(attempt, previousDelayMs, undefined, result);
        previousDelayMs = delayMs;
        this.#emitRetry({
          policy: this.name,
          attempt,
          maxAttempts: this.#maxAttempts,
          delayMs,
          reason: "result",
          result,
        });
        await sleepWithAbort(delayMs, signal);
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        const canRetry = attempt < this.#maxAttempts && this.#shouldRetry(error, attempt);
        if (!canRetry) {
          if (attempt > 1) {
            this.#emitExhausted(attempt, false, startedAt, error);
          } else if (this.#emitter.hasObservers) {
            this.#emitter.observe({
              policy: this.name,
              kind: this.kind,
              outcome: "failure",
              attempt,
              durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
              error,
            });
          }
          throw error;
        }

        if (this.#budget && !this.#budget.tryAcquireRetry()) {
          this.#emitExhausted(attempt, true, startedAt, error);
          throw error;
        }

        const delayMs = this.#computeDelay(attempt, previousDelayMs, error, undefined);
        previousDelayMs = delayMs;
        this.#emitRetry({
          policy: this.name,
          attempt,
          maxAttempts: this.#maxAttempts,
          delayMs,
          reason: "error",
          error,
        });
        await sleepWithAbort(delayMs, signal);
      }
    }

    // 不可达：循环内最后一次尝试必返回或抛错
    throw new ResilienceConfigurationError("RetryPolicy exited unexpectedly.");
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        maxAttempts: this.#maxAttempts,
        backoff: this.#backoff,
        baseDelayMs: this.#baseDelayMs,
        maxDelayMs: this.#maxDelayMs,
        jitter: this.#jitter,
        ...(this.#budget ? { budget: this.#budget.stats() } : {}),
      }),
    });
  }

  #computeDelay(attempt: number, previousDelayMs: number, error: unknown, result: unknown): number {
    if (this.#retryAfter) {
      const hinted = this.#retryAfter(error, result, attempt);
      if (typeof hinted === "number" && Number.isFinite(hinted) && hinted >= 0) {
        return Math.round(Math.min(this.#maxDelayMs, hinted));
      }
    }
    return calculateRetryDelay({
      attempt,
      backoff: this.#backoff,
      baseDelayMs: this.#baseDelayMs,
      maxDelayMs: this.#maxDelayMs,
      factor: this.#factor,
      jitter: this.#jitter,
      previousDelayMs,
      random: this.#random,
    });
  }

  #emitRetry(info: RetryAttemptInfo): void {
    if (this.#onRetry) {
      try {
        silenceRejection(this.#onRetry(info));
      } catch {
        // 隔离旁路异常
      }
    }
    if (this.#emitter.hasEventBus) {
      this.#emitter.emitEvent(RESILIENCE_EVENTS.RetryAttempted, {
        policy: info.policy,
        attempt: info.attempt,
        maxAttempts: info.maxAttempts,
        delayMs: info.delayMs,
        reason: info.reason,
      });
    }
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "retry",
        attempt: info.attempt,
        durationMs: info.delayMs,
        event: RESILIENCE_EVENTS.RetryAttempted,
        metadata: {
          maxAttempts: info.maxAttempts,
          delayMs: info.delayMs,
          reason: info.reason,
        },
        ...(info.error !== undefined ? { error: info.error } : {}),
      });
    }
    if (this.#emitter.hasLogger) {
      this.#emitter.logWarn(
        `Resilience retry "${this.name}" attempt ${info.attempt}/${info.maxAttempts} scheduled in ${info.delayMs}ms`,
        {
          event: RESILIENCE_EVENTS.RetryAttempted,
          policy: this.name,
          attempt: info.attempt,
          maxAttempts: info.maxAttempts,
          delayMs: info.delayMs,
          reason: info.reason,
        },
      );
    }
  }

  #emitExhausted(
    attempts: number,
    budgetDenied: boolean,
    startedAt: number,
    error?: unknown,
  ): void {
    const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
    if (this.#emitter.hasEventBus) {
      this.#emitter.emitEvent(RESILIENCE_EVENTS.RetryExhausted, {
        policy: this.name,
        attempts,
        budgetDenied,
      });
    }
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "failure",
        attempt: attempts,
        durationMs,
        event: RESILIENCE_EVENTS.RetryExhausted,
        metadata: { attempts, budgetDenied },
        ...(error !== undefined ? { error } : {}),
      });
    }
    if (this.#emitter.hasLogger) {
      this.#emitter.logWarn(
        `Resilience retry "${this.name}" exhausted after ${attempts} attempts${budgetDenied ? " (budget denied)" : ""}`,
        {
          event: RESILIENCE_EVENTS.RetryExhausted,
          policy: this.name,
          attempts,
          budgetDenied,
          durationMs,
        },
      );
    }
  }
}

/** 创建智能重试策略。 */
export function retry(options: RetryPolicyOptions = {}): RetryPolicy {
  return new RetryPolicy(options);
}
