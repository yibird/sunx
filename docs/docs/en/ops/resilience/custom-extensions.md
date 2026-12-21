---
title: Custom Extensions
---

# Custom Extensions

`@sunxjs/resilience` exposes minimal TypeScript contracts for custom policies, custom rate-limit stores, out-of-band observers, and deterministic clocks. This page covers custom `ResiliencePolicy` implementations, the `RateLimitStore` interface, `ResilienceObserver`, and `ResilienceClock`.

---

## 1. Custom `ResiliencePolicy` (Slow-Call Alerting)

Any object implementing `ResiliencePolicy` (`name`, `kind`, `execute()`, plus optional `snapshot()` and `dispose()`) plugs directly into `pipeline()`, `compose()`, and `ResilienceRegistry`.

:::tip On the `kind` union type

`ResiliencePolicyKind` is a literal union type (`"timeout" | "retry" | "circuit-breaker" | "bulkhead" | "rate-limiter" | "fallback" | "hedge" | "pipeline"`). Declare `readonly kind = "pipeline" as const` for custom wrapper/observer policies to satisfy strict TypeScript checks.

:::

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

// Plug directly into a standard pipeline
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

## 2. Custom `RateLimitStore` Interface

Implement 3 core methods (plus optional `close()`) to plug into `rateLimiter()` (see [Redis Rate Limiting](./redis-rate-limit) for the built-in Redis store and [Contract Testing](./testing) for verification):

```ts
export interface RateLimitStore {
  readonly name: string;
  consume(input: RateLimitConsumeInput): Promise<RateLimitDecision>;
  reset(key: string): Promise<void>;
  close?(): void | Promise<void>;
}
```

---

## 3. `ResilienceObserver` & `ResilienceClock`

- **`ResilienceObserver`**: Pass `{ onObservation(obs) { ... } }` to `ResilienceModule.forRoot({ observer })` or individual policy options to forward `success` / `failure` / `timeout` / `retry` / `rejected` / `fallback` / `hedge` / `state-change` metrics to Prometheus or OpenTelemetry; synchronous throws and async rejections are automatically isolated.
- **`ResilienceClock`**: Inject `{ now: () => fakeNow }` into `circuitBreaker`, `RetryBudget`, `MemoryRateLimitStore`, or `RedisRateLimitStore` for 0ms deterministic time-window unit tests (see [Contract Testing](./testing)).

---

## Related Docs

- [Contract Testing](./testing)
- [Events & Errors](./events-and-errors)
- [Redis Rate Limiting](./redis-rate-limit)
- [HTTP Protection](./http-protection)
