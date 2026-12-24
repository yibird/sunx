import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResiliencePolicyNotFoundError,
} from "../errors.ts";
import { isObject } from "@sunxjs/core/internal";

/** 退避算法种类。 */
export type RetryBackoffStrategy = "fixed" | "linear" | "exponential";

/** 抖动算法种类，默认 `"full"` 缓解重试惊群效应。 */
export type RetryJitterStrategy = "none" | "full" | "equal" | "decorrelated";

/** 计算给定尝试序号与退避策略下的重试延迟（毫秒）。 */
export function calculateRetryDelay(options: {
  readonly attempt: number;
  readonly backoff: RetryBackoffStrategy;
  readonly baseDelay: number;
  readonly maxDelay: number;
  readonly factor: number;
  readonly jitter: RetryJitterStrategy;
  readonly previousDelay?: number;
  readonly random?: () => number;
}): number {
  const rand = options.random ?? Math.random;
  const clampedRand = Math.min(1, Math.max(0, rand()));
  let raw: number;

  if (options.jitter === "decorrelated") {
    const prev = options.previousDelay ?? options.baseDelay;
    const upper = Math.max(options.baseDelay, prev * 3);
    raw = options.baseDelay + clampedRand * (upper - options.baseDelay);
    return Math.round(Math.min(options.maxDelay, Math.max(0, raw)));
  }

  if (options.backoff === "fixed") {
    raw = options.baseDelay;
  } else if (options.backoff === "linear") {
    raw = options.baseDelay * options.attempt;
  } else {
    raw = options.baseDelay * options.factor ** (options.attempt - 1);
  }

  const capped = Math.min(options.maxDelay, Math.max(0, raw));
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
  if (isObject(error) && (error as { name?: unknown }).name === "AbortError") {
    return false;
  }
  return true;
}
