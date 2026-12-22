import { HttpError, HttpStatus } from "@sunxjs/http";
import { systemResilienceClock, type ResilienceClock } from "../contracts.ts";
import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceStoreError,
  ResilienceTimeoutError,
} from "../errors.ts";
import { type RateLimitHeaderStyle, buildRateLimitHeaders } from "./headers.ts";

/**
 * 将 `@sunxjs/resilience` 错误映射为标准 `@sunxjs/http` `HttpError`（含 `Retry-After` 与 `RateLimit-*` 头）。
 * 非弹性保护错误返回 `undefined`，适合在自定义 `ErrorFilter` 中复用。
 */
export function resilienceErrorToHttp(
  error: unknown,
  headerStyle: RateLimitHeaderStyle = "standard",
  clock: ResilienceClock = systemResilienceClock,
): HttpError | undefined {
  if (error instanceof RateLimitExceededError) {
    const pairs = buildRateLimitHeaders(error, headerStyle, true, clock);
    return new HttpError(HttpStatus.TOO_MANY_REQUESTS, "Too Many Requests", {
      cause: error,
      headers: Object.fromEntries(pairs),
      details: {
        policy: error.policyName,
        limit: error.limit,
        remaining: error.remaining,
        retryAfterMs: error.retryAfterMs,
      },
    });
  }

  if (error instanceof CircuitOpenError) {
    const retryAfterSec = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
    return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", {
      cause: error,
      headers: { "retry-after": String(retryAfterSec) },
      details: {
        policy: error.policyName,
        state: error.state,
        retryAfterMs: error.retryAfterMs,
      },
    });
  }

  if (error instanceof BulkheadRejectedError) {
    return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", {
      cause: error,
      headers: { "retry-after": "1" },
      details: {
        policy: error.policyName,
        reason: error.reason,
      },
    });
  }

  if (error instanceof ResilienceTimeoutError) {
    return new HttpError(HttpStatus.GATEWAY_TIMEOUT, "Gateway Timeout", {
      cause: error,
      details: {
        policy: error.policyName,
        timeoutMs: error.timeoutMs,
      },
    });
  }

  if (error instanceof ResilienceStoreError || error instanceof ResilienceClosedError) {
    return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", {
      cause: error,
      expose: false,
    });
  }

  return undefined;
}
