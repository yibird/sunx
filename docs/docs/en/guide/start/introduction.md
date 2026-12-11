# Introduction

Sunx is a modular backend infrastructure framework built specifically for **Bun + TypeScript**. It combines **NestJS-style module discipline** with **Dunx's zero-reflection, runtime-native philosophy**, hardened for production workloads across 13 orthogonal packages — spanning dependency injection, native HTTP/SSE/WebSocket, OpenAPI, structured logging, observability, multi-level caching, durable queues, idempotency, and resilience.

Core packages ship with **zero third-party runtime dependencies**, giving large engineering teams crisp architectural boundaries without surrendering Bun's raw throughput or code transparency.

## Design Goals & Background

Backend teams adopting Bun and modern TypeScript typically hit an awkward trade-off:

- **Minimalist routers** feel fast and ergonomic on day one, but as a service grows past a dozen endpoints and multiple engineers, teams end up re-implementing dependency wiring, config validation, request scoping, graceful shutdown, retries, circuit breakers, and trace-correlated logging by hand — quietly building an untested ad-hoc framework.
- **Traditional enterprise frameworks** offer proven modularity, yet rely heavily on `reflect-metadata`, legacy `experimentalDecorators`, `emitDecoratorMetadata`, and Node-era adapter layers. They struggle to exploit Bun-native primitives (`Bun.serve` route tables, `Bun.YAML`, native S3/Redis) and often surface wiring mistakes only at runtime.

Sunx bridges that gap: **strict, compile-time-verified modular architecture at Bun-native speed — with zero hidden magic.**

## Three Zero-Overhead Principles

### 1. Zero `reflect-metadata`

Sunx never requires a global reflection polyfill or `emitDecoratorMetadata`. Dependency metadata follows two explicit, inspectable paths:

- **Runtime-explicit declarations**: standard `@Injectable(...)` class decorators, `static inject = [...]`, or provider-level `inject` arrays — works with zero build tooling.
- **Optional build-time AST analysis**: enable [`@sunx/transform`](/en/guide/core/transform) (powered by OXC) at load time or in `Bun.build` to extract constructor parameters and `Injected<typeof TOKEN>` annotations ahead of time. Production bundles carry zero reflection library or AST parser overhead.

### 2. Zero `experimentalDecorators`

`@Module`, `@Injectable`, `@Controller`, `@Get`, `@Post`, `@UseMiddleware`, and `@Idempotent` all use **standard TC39 Stage 3 decorators**. You do not need legacy `experimentalDecorators` or `emitDecoratorMetadata` flags in `tsconfig.json`, keeping full compatibility with Bun and modern TypeScript.

### 3. Zero JavaScript Router

`@sunx/http` does not build another regex or radix-tree router in userland JavaScript. At startup, it compiles `@Controller` classes and route methods **directly onto Bun's native `Bun.serve` route table**, layering on Standard Schema validation, typed middleware pipelines, graceful draining, and zero-port `app.inject()` testing.

:::tip Performance as an architectural consequence

By compiling the dependency graph ahead of time, caching monomorphic instance slots, and compiling routes straight onto `Bun.serve`, `@sunx/core` achieves 200M+ ops/s on hot singleton gets while keeping HTTP request paths lean. See [Framework Benchmarks](/en/reference/benchmarks) and [Performance & Tuning](/en/reference/performance) for full numbers.

:::

## Layered Architecture (13 Orthogonal Packages)

Sunx organizes its ecosystem into **13 focused, composable packages**. The microkernel has zero upward dependencies on infrastructure packages, and every integration follows the same `forRoot()` / `forRootAsync()` module contract, reserved error code range, and explicit disposal semantics.

```text
+-----------------------------------------------------------------------------+
|                       Application Layer (Feature Modules)                    |
|     OrdersModule  |  BillingModule  |  UsersModule  |  NotificationsModule  |
+-----------------------------------------------------------------------------+
                                      │ Explicit exports & typed DI tokens only
+-----------------------------------------------------------------------------+
|                    Transport & API Layer (Web & Contracts)                   |
|        @sunx/http (HTTP/SSE/WS)       |     @sunx/openapi (OpenAPI 3.1/3.2) |
+-----------------------------------------------------------------------------+
|                 Data & Async Infrastructure Layer (Infra)                    |
|  @sunx/cache  |  @sunx/storage  |  @sunx/queue  |  @sunx/schedule  | @sunx/email
+-----------------------------------------------------------------------------+
|              Observability & Reliability Layer (Ops & Resilience)            |
|  @sunx/logger | @sunx/observability | @sunx/idempotency |  @sunx/resilience |
+-----------------------------------------------------------------------------+
|                           Microkernel Layer (Core)                           |
|   @sunx/core (Module/DI/Scope/Lifecycle/Config/EventBus) | @sunx/transform  |
+-----------------------------------------------------------------------------+
|                       Runtime Foundation (Bun Native)                        |
|           Bun.serve  |  Bun.YAML  |  Bun.S3  |  Bun.redis  |  Web APIs      |
+-----------------------------------------------------------------------------+
```

### Package Matrix

| Layer | Package | Primary Responsibility | Guide |
|---|---|---|---|
| Microkernel | `@sunx/core` | Module boundaries, compiled DI, scopes, 6-phase lifecycle, multi-env config, EventBus, graph diagnostics | [Core Concepts](/en/guide/core/concepts) |
| Microkernel | `@sunx/transform` | Optional OXC AST plugin for constructor & `Injected<typeof TOKEN>` build-time metadata | [Build-Time DI (Transform)](/en/guide/core/transform) |
| Transport | `@sunx/http` | Native `Bun.serve` routing, Standard Schema validation, middleware, CORS/rate-limit/health, SSE/WS, `app.inject()` | [HTTP Overview](/en/web/overview) |
| Transport | `@sunx/openapi` | App-wide route/schema discovery generating OpenAPI 3.1/3.2 specs and Scalar/Swagger renderers | [OpenAPI](/en/openapi) |
| Infrastructure | `@sunx/cache` | Memory & remote stores, O(1) eviction, L1+L2 multi-level cache, invalidation pub/sub, Singleflight | [Multi-Level Cache](/en/infra/cache) |
| Infrastructure | `@sunx/storage` | Unified object/file storage: Memory, atomic LocalFs, Bun-native S3, multi-disk registry | [Object Storage](/en/infra/storage) |
| Infrastructure | `@sunx/queue` | Durable background queues: Memory, Bun-native Redis Streams, BullMQ/RabbitMQ, retries & DLQ | [Task Queues](/en/infra/queue) |
| Infrastructure | `@sunx/schedule` | Auto-discovered Cron/Interval/Once jobs, dynamic scheduling, timeout & cooperative cancellation | [Scheduled Jobs](/en/infra/schedule) |
| Infrastructure | `@sunx/email` | Unified email delivery: Memory/Log/Resend/Webhook/SMTP, templates, CRLF protection | [Email Delivery](/en/infra/email) |
| Ops & Reliability | `@sunx/logger` | Flat JSON/Pretty formatting, reserved-field collision protection, redaction, rotation, ALS trace correlation | [Structured Logging](/en/ops/logger) |
| Ops & Reliability | `@sunx/observability` | Zero-dep metrics/tracing bridge, OpenTelemetry adapters, Prometheus `/metrics` export | [Metrics & Tracing](/en/ops/observability) |
| Ops & Reliability | `@sunx/idempotency` | `@Idempotent` decorator, Redis atomic Lua + fencing tokens, request fingerprinting & lock wait | [Idempotency](/en/ops/idempotency) |
| Ops & Reliability | `@sunx/resilience` | Timeout, Retry, CircuitBreaker, Bulkhead, RateLimiter, Fallback, Hedge policies & HTTP guards | [Resilience Policies](/en/ops/resilience) |

## Production-First Guarantees

Across all 13 packages, Sunx enforces four cross-cutting contracts (documented in full in [Error Codes, Events & Logging Contracts](/en/reference/conventions)):

1. **Fail fast during startup**: missing providers, unexported cross-module tokens, dependency cycles, singleton-to-scoped captive dependencies, and invalid configuration schemas fail immediately in `app.init()` with exact resolution paths.
2. **Machine-readable contracts**: every package owns a disjoint, frozen error code range (`SXL1000`–`SXR11999`) and dot-separated event constants. Alerting and error handling branch on `error.code`, never brittle message text.
3. **Explicit resource ownership**: instances created by the container are disposed in reverse creation order on `app.close()` with `Symbol.asyncDispose` support; externally supplied clients (such as an external logger or shared Redis connection) are never closed behind your back.
4. **Isolated side-channel failures**: exceptions thrown by loggers, diagnostics sinks, metrics observers, or event subscribers are isolated so side-channels never corrupt business logic.

## When to Use Sunx

:::info Sunx is a strong fit when

- **You are building medium-to-large APIs, BFFs, or microservices** where multiple developers collaborate and explicit `exports` boundaries prevent accidental coupling.
- **You want cohesive production infrastructure on Bun** — HTTP, structured logging, trace propagation, caching, queues, scheduling, idempotency, and resilience sharing one DI container and lifecycle.
- **Your team comes from NestJS or Spring Boot** and values modular structure and testability, while wanting Bun-native performance without `reflect-metadata`.
- **You care about fast, reliable integration tests** using `overrides` and zero-port `app.inject()` with no port collisions.

:::

:::warning When a simpler tool makes more sense

- **Tiny 50-line scripts or single-endpoint webhooks**: calling `Bun.serve()` directly is simpler and requires zero scaffolding.
- **Non-Bun edge runtimes (e.g., Cloudflare Workers / Deno Deploy)**: Sunx intentionally targets Bun server runtimes and builds directly on Bun-native APIs (`Bun.serve`, `Bun.YAML`, etc.).

:::

## Next Steps

- Follow the [5-Minute Quick Start](/en/guide/start/quick-start) to build a real Orders API with Zod validation, structured logging, and zero-port tests.
- Review [Project Structure & Layering](/en/guide/start/project-structure) for feature-first layout and graceful shutdown conventions.
- Dive into [Modules & Dependency Injection](/en/guide/core/modules-and-di) to master the Sunx microkernel.
