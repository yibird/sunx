---
title: Redis Rate Limit
---

# Redis Rate Limit

`MemoryRateLimitStore` only applies within a single process. In multi-replica Kubernetes deployments, swap `store` to **`RedisRateLimitStore`** (`@sunxjs/resilience/redis`) so every replica shares one consistent quota.

---

## 1. Key Design Properties

- **Zero third-party dependencies**: Drives Bun 1.5+ native `Bun.RedisClient` (`send(command, args)`) and also supports `ioredis` (`call(command, ...args)`).
- **Single-round-trip atomic Lua `EVAL`**: Both sliding window (`SLIDING_WINDOW_LUA`) and token bucket (`TOKEN_BUCKET_LUA`) read, compute, write, and `PEXPIRE` atomically in one Lua call, eliminating cross-node races.
- **Strict connection ownership (`ownsClient`)**:
  - Passing an external `client` defaults `ownsClient` to **`false`**, so closing the store never terminates your shared application Redis connection;
  - Passing `url` creates an owned client (`ownsClient: true`) that closes automatically on `close()`.

---

## 2. `RedisRateLimitStoreOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `client` | `RedisRateLimitClient` | `undefined` | Reuse a shared `Bun.RedisClient` or `ioredis` instance (recommended) |
| `url` | `string` | `undefined` | Connection URL for creating an internal `Bun.RedisClient` when `client` is omitted |
| `ownsClient` | `boolean` | `false` with `client`; `true` with `url` | Whether `store.close()` closes the underlying Redis client |
| `keyPrefix` | `string` | `"sunx:ratelimit"` | Redis key prefix (final key: `${keyPrefix}:${key}`) |
| `clock` | `ResilienceClock` | `systemResilienceClock` | Injectable clock for deterministic unit tests |

---

## 3. Production Wiring (Shared `Bun.RedisClient`)

```ts
import { rateLimiter } from "@sunxjs/resilience";
import { RedisRateLimitStore } from "@sunxjs/resilience/redis";

// Reuse the application's shared Bun.RedisClient (or an ioredis instance)
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisStore = new RedisRateLimitStore({
  client: sharedRedis,
  ownsClient: false,       // Shared connection: never closed by store.close()
  keyPrefix: "myapp:rl",   // Redis keys look like "myapp:rl:GET:/orders:203.0.113.10"
});

export const clusterApiLimiter = rateLimiter({
  name: "cluster-api-limit",
  algorithm: "sliding-window", // Or "token-bucket"
  limit: 120,
  windowMs: 60_000,
  store: redisStore,
  ownsStore: false,            // Keep false when multiple limiters share one store
  // Degradation strategy during Redis outages:
  // - "fail-open" (default): log warning and allow traffic for availability
  // - "fail-closed": throw ResilienceStoreError (503) for strict abuse protection
  failureMode: "fail-open",
});
```

---

## Next Steps

- [Custom Extensions](./custom-extensions) — Author custom `ResiliencePolicy` and `RateLimitStore` implementations.
- [Contract Testing](./testing) — Verify custom stores with `verifyRateLimitStoreContract()`.
- [Events & Errors](./events-and-errors) — Complete reference for `RESILIENCE_EVENTS` and `ResilienceError`.
