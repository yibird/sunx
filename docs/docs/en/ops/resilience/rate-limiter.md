---
title: Rate Limiter
---

# Rate Limiter

`rateLimiter` caps how many requests each user, tenant, or IP can make per time window to protect APIs from abusive traffic and third-party quota exhaustion.

**Analogy: Theme-park entry turnstile** — caps how many requests a user, tenant, or IP can make per time window so traffic spikes or abusive clients cannot overwhelm your service or burn through third-party API quotas.

## Fixed Window vs. Sliding Window vs. Token Bucket

Before configuring a limiter, understand how the three classic algorithms compare:

| Algorithm | How It Works | Supported in `@sunxjs/resilience` |
|---|---|---|
| **Fixed Window** | Splits time into rigid buckets (e.g., reset every minute). Simple, but suffers from the classic **2× boundary burst**: a client sends 100 requests at `00:59` and 100 more at `01:01`, slipping 200 requests through in 2 seconds. | **Intentionally omitted** (avoids boundary spikes) |
| **Smooth Sliding Window (`"sliding-window"`, default)** | Tracks only the previous and current window counts and estimates rolling load as `prev * weight + curr`. Eliminates 2× boundary bursts in `O(1)` memory. | **Built-in default** |
| **Token Bucket (`"token-bucket"`)** | Continuously refills tokens at `refillPerSecond` up to bucket capacity `limit`. Allows controlled short bursts while enforcing a smooth long-term rate, and supports weighted `cost > 1` consumption (e.g., per LLM token or batch size). | **Built-in** |

## Key Options & Capabilities

- **Exceed behavior (`mode`)**:
  - `"reject"` (default): Immediately throws `RateLimitExceededError` (with `limit`, `remaining`, `resetAt`, `retryAfterMs`, and `key`).
  - `"wait"`: Smoothly sleeps for `retryAfterMs` up to `maxWaitMs` (defaults to `windowMs`) while honoring `AbortSignal`, throwing `RateLimitExceededError` only if quota will not recover in time.
- **Pluggable store with leak protection**: Defaults to an in-process `MemoryRateLimitStore` with bounded LRU eviction (`maxKeys: 10_000` by default) to prevent high-cardinality IP attacks from exhausting RAM. For multi-pod deployments, swap in [`RedisRateLimitStore`](./redis-rate-limit).
- **Store failure handling (`failureMode`)**: Defaults to `"fail-open"` (logs a warning and admits traffic if Redis blips so core APIs stay up). Use `"fail-closed"` for strict billing/abuse gates to throw `ResilienceStoreError`.

## Runnable Example

```ts
// rate-limiter-demo.ts — run with: bun run rate-limiter-demo.ts
import { rateLimiter, RateLimitExceededError } from "@sunxjs/resilience";

// 1) Smooth sliding window: max 2 login attempts per IP per minute, reject immediately
const loginLimiter = rateLimiter({
  name: "login-limit",
  algorithm: "sliding-window",
  limit: 2,
  windowMs: 60_000,
  mode: "reject",
});

await loginLimiter.execute(() => "ok-1", { key: "ip:203.0.113.10" });
await loginLimiter.execute(() => "ok-2", { key: "ip:203.0.113.10" });

try {
  await loginLimiter.execute(() => "ok-3", { key: "ip:203.0.113.10" });
} catch (err) {
  if (err instanceof RateLimitExceededError) {
    console.log("Rejected!", {
      error: err.name,              // "RateLimitExceededError"
      remaining: err.remaining,     // 0
      retryAfterMs: err.retryAfterMs,
    });
  }
}

// 2) Token bucket + wait mode + weighted cost > 1
const llmLimiter = rateLimiter({
  name: "llm-tokens",
  algorithm: "token-bucket",
  limit: 10,             // burst capacity of 10 units
  windowMs: 1_000,
  refillPerSecond: 10,   // smoothly refills 10 tokens/sec
  mode: "wait",          // wait up to 500ms for tokens to refill
  maxWaitMs: 500,
});

// First batch spends 6 tokens; second batch smoothly waits ~200ms and succeeds
await llmLimiter.execute(() => "batch-1", { key: "tenant:acme", cost: 6 });
await llmLimiter.execute(() => "batch-2", { key: "tenant:acme", cost: 6 });

await loginLimiter.dispose();
await llmLimiter.dispose();
```

## Next Steps

- [Distributed Redis Rate Limiting](./redis-rate-limit) — Share atomic Lua rate-limit quotas across replicas.
- [HTTP Guards & Route Decorators](./http-protection) — Guard incoming HTTP routes with decorators and middleware.
- [Bulkhead](./bulkhead) — Pair rate limiting with bounded concurrency slots and queues.
- [Events & Errors](./events-and-errors) — Inspect `RateLimitExceededError` and `ResilienceStoreError` fields.
