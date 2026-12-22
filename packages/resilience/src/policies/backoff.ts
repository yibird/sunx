import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResiliencePolicyNotFoundError,
} from "../errors.ts";

/** 退避算法种类。 */
export type RetryBackoffStrategy = "fixed" | "linear" | "exponential";

/** 抖动算法种类，默认 `"full"` 缓解重试惊群效应。 */
export type RetryJitterStrategy = "none" | "full" | "equal" | "decorrelated";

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

export function defaultShouldRetry(error: unknown): boolean {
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
