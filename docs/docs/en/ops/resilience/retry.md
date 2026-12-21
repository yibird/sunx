---
title: Retry & Budget
---

# Retry & Budget

`retry` combines exponential backoff, jitter, and `RetryBudget` to recover from transient failures without triggering retry storms during full outages.

**Analogy: Polite redial + anti-storm budget** — wait progressively longer between redials (exponential backoff), stagger everyone's timing randomly so callers do not collide on the exact same millisecond (jitter), and stop piling on if the entire downstream exchange is down (retry budget).

## Why Exponential Backoff + Full Jitter + `RetryBudget` Matter

1. **Why Exponential Backoff + Full Jitter (`jitter: "full"`, default)?**
   Suppose a downstream blips for 1 second and 1,000 requests fail together. With fixed or unjittered backoff (100ms, 200ms, 400ms), all 1,000 clients retry in synchronized waves — a classic **thundering herd**. `jitter: "full"` spreads each retry uniformly across `[0, cappedDelay]`, smoothing spikes out.
2. **Why add `RetryBudget` on high-traffic calls?**
   Retries turn a 1% transient glitch into 99.99% reliability, **but during a total outage**, blind 3-attempt retries instantly multiply traffic by **3×**, preventing a struggling service from recovering. Inspired by Google SRE and Envoy, `new RetryBudget(...)` caps retries to a fixed ratio of normal requests (e.g., `retryRatio: 0.2` = at most +20% retry traffic) over a sliding window while guaranteeing `minRetriesPerSecond` at low traffic!

## Key Options

- `maxAttempts`: Total attempts **including the initial call** (default `3`).
- `backoff`: `"fixed" | "linear" | "exponential"` (default `"exponential"`), with `baseDelayMs` (default `100`), `maxDelayMs` (default `30_000`), and `factor` (default `2`).
- `jitter`: `"none" | "full"` (default) `| "equal" | "decorrelated"`. The standalone helper `calculateRetryDelay()` is also exported.
- `shouldRetry`: Automatically skips `CircuitOpenError`, `BulkheadRejectedError`, `RateLimitExceededError`, `ResilienceConfigurationError`, `ResilienceClosedError`, `ResiliencePolicyNotFoundError`, and `AbortError` by default so retries never hammer an already-tripped circuit or exhausted quota.
- `shouldRetryResult` & `retryAfter`: Retry on returned values (such as HTTP `429` / `503` `Response` objects) without throwing, and honor server-provided `Retry-After` hints.

## Runnable Example

```ts
// retry-demo.ts — run with: bun run retry-demo.ts
import { retry, RetryBudget } from "@sunxjs/resilience";

// Allow retries up to 20% of normal requests over 10s (minimum floor: 10 retries/sec)
const paymentRetryBudget = new RetryBudget({
  ttlMs: 10_000,
  retryRatio: 0.2,
  minRetriesPerSecond: 10,
  bucketCount: 10,
});

const gatewayRetry = retry({
  name: "payment-retry",
  maxAttempts: 3,
  backoff: "exponential",
  baseDelayMs: 50,
  maxDelayMs: 2_000,
  factor: 2,
  jitter: "full",
  budget: paymentRetryBudget,
  // Retry non-throwing HTTP 429 / 5xx responses too
  shouldRetryResult: (res) => res instanceof Response && (res.status === 429 || res.status >= 500),
  retryAfter: (_err, res) => {
    if (res instanceof Response) {
      const sec = Number(res.headers.get("retry-after"));
      return Number.isFinite(sec) ? sec * 1_000 : undefined;
    }
    return undefined;
  },
  onRetry: ({ attempt, maxAttempts, delayMs, reason }) => {
    console.log(`Retry #${attempt}/${maxAttempts} in ${delayMs}ms (reason=${reason})`);
  },
});

let attemptCount = 0;
const payload = await gatewayRetry.execute(async ({ attempt }) => {
  attemptCount += 1;
  if (attemptCount < 3) {
    throw new Error(`temporary 503 on attempt ${attempt}`);
  }
  return { ok: true, succeededOnAttempt: attempt };
});

console.log("Result:", payload); // { ok: true, succeededOnAttempt: 3 }
console.log("Budget stats:", paymentRetryBudget.stats());
```

## Next Steps

- [Timeout](./timeout) — Bound each individual attempt so retries never hang indefinitely.
- [Circuit Breaker](./circuit-breaker) — Stop retrying and fail fast when failures persist.
- [Hedge](./hedge) — Cut P99 tail latency on idempotent reads with staggered backup requests.
- [Testing](./testing) — Test backoff calculations and retry budgets with `calculateRetryDelay()`.
