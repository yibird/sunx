---
title: HTTP Decorators & Middleware
---

# HTTP Decorators & Middleware

`@sunxjs/resilience/http` ships **2 global middlewares**, **5 declarative route decorators**, and **1 standard error mapper**. It automatically wires HTTP `ctx.signal` into every policy and caches compiled per-route pipelines in a `WeakMap` for zero hot-path re-assembly.

---

## 1. The 5 Declarative Decorators & Composition Order

Apply any decorator at the `@Controller` class level or individual route method level:

| Decorator | Accepted Argument | Purpose |
|---|---|---|
| `@UseResilience(policyOrName)` | `string \| PolicyKey \| ResiliencePolicy` | Bind a named policy from `ResilienceRegistry`, a typed `createPolicyKey()`, or an inline policy |
| `@RateLimit(options)` | `RateLimiterOptions \| RateLimiterPolicy` | Attach a dedicated or shared rate limiter |
| `@CircuitBreaker(options)` | `CircuitBreakerOptions \| CircuitBreakerPolicy` | Attach a circuit breaker |
| `@Bulkhead(options)` | `BulkheadPolicyOptions \| BulkheadPolicy` | Limit concurrent executions and queue depth |
| `@Timeout(options)` | `number \| TimeoutPolicyOptions \| TimeoutPolicy` | Enforce a resilience timeout (complementary to `@sunxjs/http`'s `timeoutMs`) |

When global policies and multiple decorators coexist on one route, `httpResilience()` composes them from **outermost to innermost**:

```text
Global options.policy  →  @UseResilience  →  @RateLimit  →  @CircuitBreaker  →  @Bulkhead  →  @Timeout  →  Handler
```

---

## 2. Middleware Roles & Options

| Middleware | Role | Key Options |
|---|---|---|
| `httpRateLimit(options)` | Dedicated inbound rate-limit guard; **emits quota headers even on 2xx responses** | `limiter` (required), `headers` (`"standard"`), `keyGenerator` (`defaultHttpRateLimitKey`), `cost: (ctx) => number`, `skip(ctx)`, `onRejected(ctx, decision)` |
| `httpResilience(options)` | Unified decorator & registry middleware | `registry`, `policy` (global default), `headers` (`"standard"`), `keyGenerator`, `skip(ctx)`, `mapErrors` (`true`) |

Both default to `defaultHttpRateLimitKey(ctx)`: `${ctx.method}:${route}:${ip}` (prefers `ctx.ip`, falling back to first `x-forwarded-for`, `x-real-ip`, and `"anonymous"`).

---

## 3. Quota Headers & Standard Error Mapping

### Header Styles (`RateLimitHeaderStyle`)

| `headers` | Allowed Response Headers | Added on Rejection |
|---|---|---|
| `"standard"` (default) | `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset` (seconds remaining, IETF draft) | `retry-after` (ceiling seconds, min `1`) |
| `"legacy"` | `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset` (Unix epoch seconds) | `retry-after` |
| `"both"` | Both `"standard"` and `"legacy"` sets | `retry-after` |
| `"none"` | No quota headers | Still emits `retry-after` on `429` |

### `resilienceErrorToHttp(error, headerStyle?)`

| Resilience Error | HTTP Status | Headers Attached |
|---|---|---|
| `RateLimitExceededError` | `429 Too Many Requests` | `RateLimit-*` (per `headers`) + `Retry-After` |
| `CircuitOpenError` | `503 Service Unavailable` | `Retry-After` (ceiling of `retryAfterMs`) |
| `BulkheadRejectedError` | `503 Service Unavailable` | `Retry-After: 1` |
| `ResilienceTimeoutError` | `504 Gateway Timeout` | — |
| `ResilienceStoreError` / `ResilienceClosedError` | `503 Service Unavailable` (`expose: false`) | — |

---

## 4. Full Example: Controller Decorators + Global Middleware

```ts
import { defineModule } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post } from "@sunxjs/http";
import {
  bulkhead,
  pipeline,
  rateLimiter,
  ResilienceModule,
  ResilienceRegistry,
  timeout,
} from "@sunxjs/resilience";
import {
  Bulkhead,
  CircuitBreaker,
  httpRateLimit,
  httpResilience,
  RateLimit,
  Timeout,
  UseResilience,
} from "@sunxjs/resilience/http";

// 1. Register reusable named policies in ResilienceModule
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

// 2. Declare resilience guards on controller routes
@Controller("/orders")
export class OrdersController {
  @Post("/")
  @RateLimit({ limit: 30, windowMs: 60_000 })                // Max 30 orders/min per key
  @CircuitBreaker({ failureThreshold: 5, openDurationMs: 15_000 }) // Open for 15s after 5 failures
  @Bulkhead({ maxConcurrent: 20, maxQueue: 10 })            // Cap 20 active + 10 queued
  @Timeout(5_000)                                           // 5s per-request timeout
  create() {
    return { created: true };
  }

  // Reuse named policy from ResilienceRegistry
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

// 3. Mount global rate limiter and unified resilience middleware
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

const res = await app.inject({ method: "POST", path: "/orders" });
console.log(res.status, res.headers.get("ratelimit-remaining")); // 201 "119"
await app.close();
```

---

## Next Steps

- [Redis Rate Limit](./redis-rate-limit) — Share atomic Lua rate-limit quotas across replicas.
- [Custom Extensions](./custom-extensions) — Author custom policies and stores.
- [Events & Errors](./events-and-errors) — Reference tables for `RESILIENCE_EVENTS` and `ResilienceError`.
- [Contract Testing](./testing) — Run `verifyRateLimitStoreContract()` against custom stores.
