---
title: Custom Extensions, Events, Errors & Testing
---

# Custom Extensions, Events, Errors & Testing

`@sunxjs/resilience` exposes minimal TypeScript contracts for custom policies, custom rate-limit stores, out-of-band observers, and deterministic clocks.

---

## 1. Custom `ResiliencePolicy` (Slow-Call Alerting)

Any object implementing `ResiliencePolicy` (`name`, `kind`, `execute()`, plus optional `snapshot()` / `dispose()`) plugs directly into `pipeline()`, `compose()`, and `ResilienceRegistry`. Declare `readonly kind = "pipeline" as const` for custom wrapper/observer policies under strict TypeScript.

```ts
import {
  pipeline,
  retry,
  timeout,
  type ExecuteOptions,
  type ResilienceContext,
  type ResiliencePolicy,
  type ResiliencePolicySnapshot,
} from "@sunxjs/resilience";

export interface SlowCallAlertOptions {
  readonly name?: string;
  readonly thresholdMs: number;
  readonly onSlowCall: (info: {
    readonly policy: string;
    readonly durationMs: number;
    readonly attempt: number;
  }) => void;
}

export class SlowCallAlertPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "pipeline" as const;

  readonly #thresholdMs: number;
  readonly #onSlowCall: SlowCallAlertOptions["onSlowCall"];
  #totalCalls = 0;
  #slowCalls = 0;
  #maxDurationMs = 0;

  constructor(options: SlowCallAlertOptions) {
    this.name = options.name ?? "slow-call-alert";
    this.#thresholdMs = options.thresholdMs;
    this.#onSlowCall = options.onSlowCall;
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    const startedAt = performance.now();
    const context: ResilienceContext = Object.freeze({
      signal: options?.signal ?? new AbortController().signal,
      attempt: 1,
      policyName: this.name,
    });

    try {
      return await fn(context);
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      this.#totalCalls += 1;
      if (durationMs > this.#maxDurationMs) this.#maxDurationMs = durationMs;
      if (durationMs >= this.#thresholdMs) {
        this.#slowCalls += 1;
        try {
          this.#onSlowCall({ policy: this.name, durationMs, attempt: context.attempt });
        } catch {
          // Isolate observer errors from the business call
        }
      }
    }
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        thresholdMs: this.#thresholdMs,
        totalCalls: this.#totalCalls,
        slowCalls: this.#slowCalls,
        maxDurationMs: this.#maxDurationMs,
      }),
    });
  }
}

const catalogPipeline = pipeline("catalog-api")
  .use(
    retry({ maxAttempts: 2, baseDelayMs: 20 }),
    new SlowCallAlertPolicy({
      name: "catalog-sla-watch",
      thresholdMs: 50,
      onSlowCall: ({ policy, durationMs }) => console.warn(`[SLA] ${policy} slow: ${durationMs}ms`),
    }),
    timeout(500),
  )
  .build();
```

---

## 2. Custom `RateLimitStore` & Contract Suite (`@sunxjs/resilience/testing`)

Implement 3 methods (`name`, `consume`, `reset`, plus optional `close`) and verify sliding-window, token-bucket, key isolation, weighted `cost > 1`, `reset()`, and idempotent `close()` in one call:

```ts
import { verifyRateLimitStoreContract } from "@sunxjs/resilience/testing";
import { SqliteRateLimitStore } from "./sqlite-rate-limit-store.ts";

verifyRateLimitStoreContract("SqliteRateLimitStore", (clock) => ({
  store: new SqliteRateLimitStore({ filename: ":memory:", clock }),
  // verifyRateLimitStoreContract advances the injected virtual clock automatically
  advance() {},
}));
```

- **`ResilienceObserver`**: Pass `{ onObservation(obs) { ... } }` to `ResilienceModule.forRoot({ observer })` to forward `success` / `failure` / `timeout` / `retry` / `rejected` / `fallback` / `hedge` / `state-change` metrics to Prometheus or OpenTelemetry with fault isolation.
- **`ResilienceClock`**: Inject `{ now: () => fakeNow }` into `circuitBreaker`, `RetryBudget`, `MemoryRateLimitStore`, or `RedisRateLimitStore` for 0ms deterministic tests.

---

## 3. Error Hierarchy (`ResilienceError`)

| Error Class | Key Properties | Description |
|---|---|---|
| `ResilienceError` | `cause?` | Base class for all `@sunxjs/resilience` errors |
| `ResilienceConfigurationError` | — | Invalid policy, pipeline, registry, or module configuration |
| `ResilienceTimeoutError` | `timeoutMs`, `policyName` | Execution exceeded `timeoutMs` |
| `BulkheadRejectedError` | `maxConcurrent`, `maxQueue`, `policyName`, `reason` | Rejected due to `"capacity"`, `"queue-timeout"`, or `"disposed"` |
| `CircuitOpenError` | `state`, `retryAfterMs`, `policyName` | Circuit is `"open"`, `"isolated"`, or `"half-open"` probe slots are full |
| `RateLimitExceededError` | `limit`, `remaining`, `resetAt`, `retryAfterMs`, `key`, `policyName` | Rate-limit quota exceeded |
| `ResiliencePolicyNotFoundError` | `policyName` | Named policy missing from `ResilienceRegistry` |
| `ResilienceClosedError` | — | Operation attempted on a closed registry, policy, or store |
| `ResilienceStoreError` | `store`, `operation` | Underlying rate-limit store (e.g. Redis) failed |

---

## 4. Core `EventBus` Events (`RESILIENCE_EVENTS`)

| Constant | Event Name | Payload Fields |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | `policy`, `timeoutMs`, `durationMs`, `strategy` |
| `RetryAttempted` | `resilience.retry.attempted` | `policy`, `attempt`, `maxAttempts`, `delayMs`, `reason` (`"error" \| "result"`) |
| `RetryExhausted` | `resilience.retry.exhausted` | `policy`, `attempts`, `budgetDenied` |
| `CircuitOpened` | `resilience.circuit.opened` | `policy`, `from`, `to`, `failureRate?`, `totalCalls?`, `openDurationMs?` |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | `policy`, `from`, `to` |
| `CircuitClosed` | `resilience.circuit.closed` | `policy`, `from`, `to` |
| `CircuitIsolated` | `resilience.circuit.isolated` | `policy`, `from`, `to` |
| `CircuitRejected` | `resilience.circuit.rejected` | `policy`, `state`, `retryAfterMs` |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | `policy`, `active`, `queued`, `maxConcurrent`, `maxQueue`, `reason` |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | `policy`, `key`, `limit`, `remaining`, `retryAfterMs`, `resetAt` |
| `FallbackTriggered` | `resilience.fallback.triggered` | `policy`, `durationMs` |
| `HedgeSpawned` | `resilience.hedge.spawned` | `policy`, `hedgeIndex`, `delayMs` |
