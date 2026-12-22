import { type ResilienceClock, systemResilienceClock } from "../contracts.ts";
import { ResilienceConfigurationError } from "../errors.ts";
import {
  assertNonNegativeFinite,
  assertObject,
  assertPositiveFinite,
  assertPositiveInteger,
  assertUnitRate,
} from "../internal/utils.ts";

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
