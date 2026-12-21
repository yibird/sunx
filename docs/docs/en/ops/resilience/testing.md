---
title: Contract Testing
---

# Contract Testing

`@sunxjs/resilience/testing` exports `verifyRateLimitStoreContract()` so you can verify custom rate-limit stores and time-window policies deterministically in 0ms alongside an injectable `ResilienceClock`.

---

## 1. `RateLimitStore` Contract Suite (`@sunxjs/resilience/testing`)

After implementing a custom `RateLimitStore` (see [Custom Extensions](./custom-extensions)), run `verifyRateLimitStoreContract()` to verify sliding-window, token-bucket, key isolation, weighted `cost > 1`, `reset()`, and idempotent `close()` in one call:

```ts
import { verifyRateLimitStoreContract } from "@sunxjs/resilience/testing";
import { SqliteRateLimitStore } from "./sqlite-rate-limit-store.ts";

verifyRateLimitStoreContract("SqliteRateLimitStore", (clock) => ({
  store: new SqliteRateLimitStore({ filename: ":memory:", clock }),
  // verifyRateLimitStoreContract advances the injected virtual clock automatically
  advance() {},
}));
```

---

## 2. Deterministic `ResilienceClock` Unit Testing

Inject `{ now: () => fakeNow }` into any of the following components for 0ms deterministic time-window unit tests without waiting on real timers:

- `circuitBreaker`
- `RetryBudget`
- `MemoryRateLimitStore`
- `RedisRateLimitStore`

---

## Related Docs

- [Custom Extensions](./custom-extensions)
- [Events & Errors](./events-and-errors)
- [Redis Rate Limiting](./redis-rate-limit)
