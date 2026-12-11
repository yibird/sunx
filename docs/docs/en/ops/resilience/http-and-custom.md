---
title: HTTP Guards, Redis & Custom Extensions
---

# HTTP Guards, Redis & Custom Extensions

This chapter covers three production essentials beyond the core policies:

1. **HTTP inbound protection (`@sunx/resilience/http`)**: Middleware and declarative controller/route decorators with automatic `429` / `503` / `504` mapping and standard `RateLimit-*` / `Retry-After` headers.
2. **Distributed Redis rate limiting (`@sunx/resilience/redis`)**: Zero-dependency atomic Lua scripts running on Bun's native `Bun.RedisClient` across multi-pod clusters.
3. **Custom extensions & contract testing**: Authoring a custom `ResiliencePolicy`, building a custom `RateLimitStore`, and verifying it with `@sunx/resilience/testing`.

---

## 1. HTTP Inbound Protection (`@sunx/resilience/http`)

`@sunx/resilience/http` ships **2 global middlewares**, **5 declarative decorators**, and **1 standard error mapper**. It automatically wires `ctx.signal` into every resilience policy and caches composed per-route pipelines in a `WeakMap` so there is zero per-request assembly overhead.

### The 5 Declarative Decorators (Class or Route Method)

| Decorator | Accepted Arguments | Purpose |
|---|---|---|
| `@UseResilience(policyOrName)` | `string \| PolicyKey \| ResiliencePolicy` | Bind a named policy or typed `createPolicyKey()` from `ResilienceRegistry`, or an inline policy instance |
| `@RateLimit(options)` | `RateLimiterOptions \| RateLimiterPolicy` | Attach per-route or shared rate limiting |
| `@CircuitBreaker(options)` | `CircuitBreakerOptions \| CircuitBreakerPolicy` | Protect a route with a circuit breaker |
| `@Bulkhead(options)` | `BulkheadPolicyOptions \| BulkheadPolicy` | Cap concurrent executions and queue depth for a route |
| `@Timeout(options)` | `number \| TimeoutPolicyOptions \| TimeoutPolicy` | Apply a resilience timeout (complementary to `@sunx/http`'s built-in `timeoutMs`) |

When a global policy and multiple decorators coexist on the same route, `httpResilience()` composes and caches them automatically in this fixed **outside-in** order:

```text
global options.policy  →  @UseResilience  →  @RateLimit  →  @CircuitBreaker  →  @Bulkhead  →  @Timeout  →  Handler
```

### Comparing the Two Middlewares

- **`httpRateLimit(options)`**: Dedicated HTTP rate-limiting middleware. **Writes quota headers on allowed (2xx) responses as well** (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`), and supports dynamic `cost: (ctx) => number`, `skip(ctx)`, and custom `onRejected(ctx, decision)`.
- **`httpResilience(options)`**: Unified resilience middleware. Discovers all 5 route decorators, resolves named policies from `registry`, supports a global default `policy`, `skip`, `keyGenerator`, `mapErrors` (default `true`), and `headers`.

Both default to `defaultHttpRateLimitKey(ctx)`, which scopes keys by `${ctx.method}:${route}:${ip}` (preferring `ctx.ip`, then first `x-forwarded-for`, `x-real-ip`, and `"anonymous"`).

### Standard Rate-Limit Headers (`RateLimitHeaderStyle`)

Control emitted headers via `headers` (defaults to `"standard"`):

| `headers` Value | Headers on Allowed Responses | Added on 429 Rejection |
|---|---|---|
| `"standard"` (default) | `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset` (seconds remaining, IETF style) | `retry-after` (rounded up seconds, min `1`) |
| `"legacy"` | `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset` (Unix epoch seconds) | `retry-after` |
| `"both"` | Both `"standard"` and `"legacy"` header sets | `retry-after` |
| `"none"` | No quota headers | `retry-after` still included on rejection |

### Standard HTTP Error Mapping: `resilienceErrorToHttp()`

Both middlewares convert resilience exceptions into `@sunx/http` `HttpError` instances via `resilienceErrorToHttp(error, headerStyle)` (non-resilience errors return `undefined`, making it reusable inside custom `ErrorFilter`s):

| Resilience Error | Error Code | HTTP Status | Attached Headers |
|---|---|---|---|
| `RateLimitExceededError` | `SXR11005` | `429 Too Many Requests` | `RateLimit-*` (per `headers` style) + `Retry-After` |
| `CircuitOpenError` | `SXR11004` | `503 Service Unavailable` | `Retry-After` (seconds from `retryAfterMs`) |
| `BulkheadRejectedError` | `SXR11003` | `503 Service Unavailable` | `Retry-After: 1` |
| `ResilienceTimeoutError` | `SXR11002` | `504 Gateway Timeout` | — |
| `ResilienceStoreError` / `ResilienceClosedError` | `SXR11008` / `SXR11007` | `503 Service Unavailable` (`expose: false`) | — |

### Complete Example: HTTP Controller and Middleware

```ts
import { defineModule, Injectable } from "@sunx/core";
import { Controller, Get, HttpFactory, HttpModule, Post } from "@sunx/http";
import {
  bulkhead,
  pipeline,
  rateLimiter,
  ResilienceModule,
  ResilienceRegistry,
  timeout,
} from "@sunx/resilience";
import {
  Bulkhead,
  CircuitBreaker,
  httpRateLimit,
  httpResilience,
  RateLimit,
  Timeout,
  UseResilience,
} from "@sunx/resilience/http";

// 1) Register reusable named policies in ResilienceModule
const resilienceModule = ResilienceModule.forRoot({
  policies: {
    heavyReports: (hooks) =>
      pipeline("heavy-reports")
        .use(
          bulkhead({ ...hooks, maxConcurrent: 4, maxQueue: 8, queueTimeoutMs: 2_000 }),
          timeout({ ...hooks, timeoutMs: 10_000 }),
        )
        .build(),
  },
});

// 2) Annotate controllers or routes declaratively
@Injectable()
@Controller("/orders")
export class OrdersController {
  @Post("/")
  @RateLimit({ limit: 30, windowMs: 60_000 })
  @CircuitBreaker({ failureThreshold: 5, openDurationMs: 15_000 })
  @Bulkhead({ maxConcurrent: 20, maxQueue: 10 })
  @Timeout(5_000)
  create() {
    return { created: true };
  }

  // Bind a named policy registered in ResilienceRegistry
  @Get("/reports")
  @UseResilience("heavyReports")
  reports() {
    return { items: [] };
  }
}

const AppModule = defineModule({
  name: "OrdersApp",
  imports: [resilienceModule, HttpModule.forRoot()],
  providers: [OrdersController],
});

// 3) Mount global rate-limit & resilience middleware
const globalLimiter = rateLimiter({
  name: "api-global",
  algorithm: "sliding-window",
  limit: 120,
  windowMs: 60_000,
});

const app = await HttpFactory.create(AppModule);

const skipHealth = (ctx: { readonly path: string }) =>
  ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics";

app.use(
  httpRateLimit({
    limiter: globalLimiter,
    headers: "standard",
    skip: skipHealth,
  }),
  httpResilience({
    registry: app.get(ResilienceRegistry),
    headers: "standard",
    skip: skipHealth,
  }),
);

// Test in-memory with app.inject() or start serving with app.listen(3000)
const res = await app.inject({ method: "POST", path: "/orders" });
console.log(res.status, res.headers.get("ratelimit-remaining")); // 201 "119"
await app.close();
```

---

## 2. Distributed Redis Rate Limiting (`@sunx/resilience/redis`)

`MemoryRateLimitStore` lives inside a single process. Across multiple pods in Kubernetes, pass `RedisRateLimitStore` so all replicas enforce one shared quota:

- **Zero third-party dependencies**: Speaks natively to Bun 1.4.4+ `Bun.RedisClient` (`send(command, args)`), and also accepts `ioredis`-style clients implementing `call(command, ...args)`.
- **Single atomic Lua `EVAL`**: Both smooth sliding window (`SLIDING_WINDOW_LUA`) and token bucket (`TOKEN_BUCKET_LUA`) execute atomically in one Redis round-trip with `PEXPIRE`, eliminating cross-pod races.
- **Strict client ownership (`ownsClient`)**:
  - When passing a shared `client`, `ownsClient` **defaults to `false`** — calling `store.close()` or `limiter.dispose()` will never accidentally close your application's shared Redis connection.
  - When passing `url` so the store constructs its own `Bun.RedisClient`, `ownsClient` is always `true` and closes cleanly on shutdown.

```ts
import { rateLimiter } from "@sunx/resilience";
import { RedisRateLimitStore } from "@sunx/resilience/redis";

// Reuse the app's shared Bun.RedisClient (or pass an ioredis instance)
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisStore = new RedisRateLimitStore({
  client: sharedRedis,
  ownsClient: false,       // default when passing client — never closes shared connections
  keyPrefix: "myapp:rl",   // Redis keys look like "myapp:rl:GET:/orders:203.0.113.10"
});

export const clusterApiLimiter = rateLimiter({
  name: "cluster-api-limit",
  algorithm: "sliding-window", // or "token-bucket"
  limit: 120,
  windowMs: 60_000,
  store: redisStore,
  ownsStore: false,            // let app shutdown close the shared store once
  failureMode: "fail-open",    // warn & admit on transient Redis blips; use "fail-closed" for strict gates
});
```

---

## 3. Custom Extensions

`@sunx/resilience` keeps policies, rate-limit stores, and observers behind small, strongly typed contracts so extending them takes very little code.

### 3.1 Custom `ResiliencePolicy`: Slow-Call Alert & Latency Tracker

Any object implementing `ResiliencePolicy` (`name`, `kind`, `execute()`, plus optional `snapshot()` and `dispose()`) plugs straight into `pipeline()`, `compose()`, and `ResilienceRegistry`.

:::tip Typing `kind` on Custom Policies

`ResiliencePolicyKind` is a closed string union (`"timeout" | "retry" | "circuit-breaker" | "bulkhead" | "rate-limiter" | "fallback" | "hedge" | "pipeline"`). For custom wrapper or observability policies, set `readonly kind = "pipeline" as const` to satisfy strict TypeScript checks cleanly.

:::

Here is a reusable `SlowCallAlertPolicy` that tracks call latency, alerts when calls cross a threshold, and publishes metrics inside `pipeline.snapshot()`:

```ts
// slow-call-policy.ts — composes cleanly inside pipeline() and ResilienceRegistry
import {
  pipeline,
  retry,
  timeout,
  type ExecuteOptions,
  type ResilienceContext,
  type ResiliencePolicy,
  type ResiliencePolicySnapshot,
} from "@sunx/resilience";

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
      if (durationMs > this.#maxDurationMs) {
        this.#maxDurationMs = durationMs;
      }
      if (durationMs >= this.#thresholdMs) {
        this.#slowCalls += 1;
        try {
          this.#onSlowCall({
            policy: this.name,
            durationMs,
            attempt: context.attempt,
          });
        } catch {
          // Isolate side-channel errors so business results are never disrupted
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

// Compose seamlessly inside a standard pipeline
const catalogPipeline = pipeline("catalog-api")
  .use(
    retry({ maxAttempts: 2, baseDelayMs: 20 }),
    new SlowCallAlertPolicy({
      name: "catalog-sla-watch",
      thresholdMs: 50,
      onSlowCall: ({ policy, durationMs }) => {
        console.warn(`[SLA] ${policy} slow call: ${durationMs}ms`);
      },
    }),
    timeout(500),
  )
  .build();
```

### 3.2 Custom `RateLimitStore` (SQLite) + Official Contract Verifier (`@sunx/resilience/testing`)

To persist rate-limit state in SQLite, PostgreSQL, or a custom KV store, implement the 3-method `RateLimitStore` interface:

```ts
export interface RateLimitStore {
  readonly name: string;
  consume(input: RateLimitConsumeInput): Promise<RateLimitDecision>;
  reset(key: string): Promise<void>;
  close?(): void | Promise<void>;
}
```

Below is a complete, zero-dependency `SqliteRateLimitStore` powered by Bun's built-in `bun:sqlite` that implements both `"sliding-window"` and `"token-bucket"` transactionally, paired with the official `verifyRateLimitStoreContract()` suite from `@sunx/resilience/testing`:

```ts
// sqlite-rate-limit-store.ts
import { Database } from "bun:sqlite";
import {
  ResilienceClosedError,
  systemResilienceClock,
  type RateLimitConsumeInput,
  type RateLimitDecision,
  type RateLimitStore,
  type ResilienceClock,
} from "@sunx/resilience";

export class SqliteRateLimitStore implements RateLimitStore {
  readonly name = "sqlite";
  readonly #db: Database;
  readonly #clock: ResilienceClock;
  #closed = false;

  constructor(options: { readonly filename?: string; readonly clock?: ResilienceClock } = {}) {
    this.#db = new Database(options.filename ?? ":memory:");
    this.#clock = options.clock ?? systemResilienceClock;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        algorithm TEXT NOT NULL,
        v1 REAL NOT NULL,
        v2 REAL NOT NULL,
        v3 REAL NOT NULL,
        expires_at REAL NOT NULL
      );
    `);
  }

  async consume(input: RateLimitConsumeInput): Promise<RateLimitDecision> {
    this.#assertOpen();
    const now = this.#clock.now();

    const run = this.#db.transaction((): RateLimitDecision => {
      const row = this.#db
        .query<{ algorithm: string; v1: number; v2: number; v3: number; expires_at: number }, [string]>(
          "SELECT algorithm, v1, v2, v3, expires_at FROM rate_limits WHERE key = ?",
        )
        .get(input.key);

      if (input.algorithm === "token-bucket") {
        const ratePerSec = input.refillPerSecond ?? input.limit / (input.windowMs / 1000);
        const tokensPerMs = ratePerSec / 1000;
        const ttlMs = Math.ceil(input.limit / tokensPerMs) + input.windowMs;

        let tokens = input.limit;
        let lastRefillAt = now;
        if (row && row.algorithm === "token-bucket" && row.expires_at > now) {
          const elapsed = Math.max(0, now - row.v2);
          tokens = Math.min(input.limit, row.v1 + elapsed * tokensPerMs);
          lastRefillAt = now;
        }

        const allowed = tokens >= input.cost;
        if (allowed) tokens -= input.cost;

        this.#db
          .query(
            "INSERT OR REPLACE INTO rate_limits (key, algorithm, v1, v2, v3, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(input.key, "token-bucket", tokens, lastRefillAt, 0, now + ttlMs);

        const msToFull = Math.ceil((input.limit - tokens) / tokensPerMs);
        return Object.freeze({
          allowed,
          limit: input.limit,
          remaining: Math.max(0, Math.floor(tokens)),
          resetAt: now + msToFull,
          retryAfterMs: allowed ? 0 : Math.max(1, Math.ceil((input.cost - tokens) / tokensPerMs)),
        });
      }

      // sliding-window
      const windowStart = Math.floor(now / input.windowMs) * input.windowMs;
      const elapsed = now - windowStart;
      let prev = 0;
      let curr = 0;
      if (row && row.algorithm === "sliding-window" && row.expires_at > now) {
        if (row.v1 === windowStart) {
          prev = row.v2;
          curr = row.v3;
        } else if (windowStart - row.v1 === input.windowMs) {
          prev = row.v3;
        }
      }

      const weight = Math.max(0, (input.windowMs - elapsed) / input.windowMs);
      const estimated = prev * weight + curr;
      const allowed = estimated + input.cost <= input.limit;
      if (allowed) curr += input.cost;

      this.#db
        .query(
          "INSERT OR REPLACE INTO rate_limits (key, algorithm, v1, v2, v3, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(input.key, "sliding-window", windowStart, prev, curr, windowStart + input.windowMs * 2);

      const resetAt = windowStart + input.windowMs;
      if (allowed) {
        return Object.freeze({
          allowed: true,
          limit: input.limit,
          remaining: Math.max(0, Math.floor(input.limit - (estimated + input.cost))),
          resetAt,
          retryAfterMs: 0,
        });
      }

      const deficit = estimated + input.cost - input.limit;
      const rawWait =
        prev > 0 && curr + input.cost <= input.limit
          ? Math.ceil((deficit / prev) * input.windowMs)
          : Math.ceil(input.windowMs - elapsed);
      return Object.freeze({
        allowed: false,
        limit: input.limit,
        remaining: 0,
        resetAt,
        retryAfterMs: Math.max(1, Math.min(Math.ceil(input.windowMs), rawWait)),
      });
    });

    return run();
  }

  async reset(key: string): Promise<void> {
    this.#assertOpen();
    this.#db.query("DELETE FROM rate_limits WHERE key = ?").run(key);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ResilienceClosedError("SqliteRateLimitStore is closed.");
    }
  }
}
```

Verify sliding window, token bucket, key isolation, `cost > 1` consumption, `reset()`, and idempotent `close()` in one call with `@sunx/resilience/testing`:

```ts
// sqlite-rate-limit-store.test.ts — run with: bun test sqlite-rate-limit-store.test.ts
import { verifyRateLimitStoreContract } from "@sunx/resilience/testing";
import { SqliteRateLimitStore } from "./sqlite-rate-limit-store.ts";

verifyRateLimitStoreContract("SqliteRateLimitStore", (clock) => ({
  store: new SqliteRateLimitStore({ filename: ":memory:", clock }),
  // verifyRateLimitStoreContract advances the passed-in clock automatically
  advance() {},
}));
```

### 3.3 Side-Channel Observers (`ResilienceObserver`) & Deterministic Clocks (`ResilienceClock`)

- **`ResilienceObserver`**: Pass `{ onObservation(obs) { ... } }` via `ResilienceModule.forRoot({ observer })` or any individual policy to forward `success`, `failure`, `timeout`, `retry`, `rejected`, `fallback`, `hedge`, and `state-change` observations into Prometheus or OpenTelemetry. Synchronous throws and async rejections from observers are isolated automatically.
- **`ResilienceClock`**: Inject a virtual `{ now: () => fakeNow }` into `circuitBreaker`, `RetryBudget`, `MemoryRateLimitStore`, or `RedisRateLimitStore` for instant, 0ms deterministic unit tests.

---

## 4. Stable Error Codes (`RESILIENCE_ERROR_CODES`)

Every error extends `ResilienceError` and carries a permanent `code` (`SXR11000`–`SXR11008`):

| Code | Constant Key | Error Class | Extra Properties | Meaning |
|---|---|---|---|---|
| `SXR11000` | `Resilience` | `ResilienceError` | `code` | Base error class for `@sunx/resilience` |
| `SXR11001` | `Configuration` | `ResilienceConfigurationError` | — | Invalid policy, pipeline, registry, or module configuration |
| `SXR11002` | `Timeout` | `ResilienceTimeoutError` | `timeoutMs`, `policyName` | Execution exceeded `timeoutMs` |
| `SXR11003` | `BulkheadRejected` | `BulkheadRejectedError` | `maxConcurrent`, `maxQueue`, `policyName`, `reason` | Bulkhead slots/queue saturated (`"capacity"`), queue wait expired (`"queue-timeout"`), or disposed (`"disposed"`) |
| `SXR11004` | `CircuitOpen` | `CircuitOpenError` | `state`, `retryAfterMs`, `policyName` | Circuit breaker is `"open"`, `"isolated"`, or `"half-open"` probe capacity is full |
| `SXR11005` | `RateLimitExceeded` | `RateLimitExceededError` | `limit`, `remaining`, `resetAt`, `retryAfterMs`, `key`, `policyName` | Rate-limit quota exceeded |
| `SXR11006` | `PolicyNotFound` | `ResiliencePolicyNotFoundError` | `policyName` | Named policy not found in `ResilienceRegistry` |
| `SXR11007` | `Closed` | `ResilienceClosedError` | — | Operation attempted on a closed registry, policy, or store |
| `SXR11008` | `Store` | `ResilienceStoreError` | `store`, `operation` | Underlying rate-limit store (e.g. Redis) operation failed |

---

## 5. Core `EventBus` Events (`RESILIENCE_EVENTS`)

When registered via `ResilienceModule` or given an `eventBus`, policies emit strongly typed Core events (mapped in `ResilienceEventPayloadMap`):

| Constant Key | Event Name | Payload Fields |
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
