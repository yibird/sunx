# Changelog

This page summarizes what shipped in each `@sunxjs/*` release. All `@sunxjs/*` packages are published together as a fixed version group managed by [Changesets](https://github.com/changesets/changesets), following [Semantic Versioning](https://semver.org/) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

For the raw repository log, see [`CHANGELOG.md`](https://github.com/yibird/sunx/blob/master/CHANGELOG.md).

---

## v0.0.6 — 2026-12-28

[GitHub Release `v0.0.6`](https://github.com/yibird/sunx/releases/tag/v0.0.6)

### Added

- **`@sunxjs/http`**: Added compile-time `HttpMiddleware.matchRoute?(route: RouteInfo): boolean` pruning hook (adopted by `IdempotencyMiddleware` and `HttpAuthMiddleware` to keep non-matching static/fast routes at zero middleware overhead) and decoded dynamic route `params` on `@WebSocket` `UpgradeContext` and `SocketContext`.
- **`@sunxjs/auth`**: Added `global?: boolean` support to `AuthModule.forRealm()` and `AuthModule.forRealmAsync()`.
- **`@sunxjs/idempotency`**: Added `AUTO_MIDDLEWARE` (`order: 150`, strictly after `HttpAuthMiddleware` `100`), default per-subject `scopeByAuth: true` key isolation, custom `scope(ctx)`, and `autoMount`.
- **Ergonomics**: Added `logger: false` to `createApp()`, sync/async `skip` to `@sunxjs/http-body-limit`, `--format <ascii|json|mermaid|dot>` to `sunx graph`, `path` alias to `RpcModule.forRoot()`, and 46 standalone consumer verification projects under `sunx-examples/`.

### Changed

- **`@sunxjs/observability`**: Removed static runtime imports of optional peers (`@sunxjs/http`, `@sunxjs/schedule`, `@sunxjs/queue`) from the root entry and added a zero-optional-peer consumer audit to `pack:check`.
- **`@sunxjs/graphql`**: Exposed `pathPrefix: server.path` on `GraphQLMiddleware` and preferred `ctx.path`, restoring fast/static throughput on co-hosted REST routes.
- **`@sunxjs/cli` & `@sunxjs/transform`**: Made `@sunxjs/transform/preload` idempotent; `sunx routes` and `sunx graph` now auto-register `@sunxjs/transform` and silence noisy application stdout for clean `--json` output.
- **`@sunxjs/devtools` & `@sunxjs/mcp`**: Excluded internal `/__sunx/*` and `/mcp` routes from `@sunxjs/openapi` using `Symbol.for("sunx:openapi:exclude")`.
- **Fail-Closed Validation**: Allowed direct `StorageDriver` instances in `StorageModule.forRoot({ disks })` and added eager option validation across `@sunxjs/core`, `@sunxjs/drizzle`, `@sunxjs/cache`, `@sunxjs/email`, `@sunxjs/graphql`, `@sunxjs/resilience`, and `@sunxjs/http-webhook`.

### Fixed

- Fixed `@sunxjs/http` `unmatchedChain` ignoring `pathPrefix`/`matchPaths`/`matchMethods`, preventing scoped middlewares from intercepting `/graphql`, `/rpc`, static assets, or proxy routes.
- Fixed `@sunxjs/logger/http` `getRequestLogger()` and `getRequestTrace()` returning `undefined` on schema-validated routes (`HandlerInput`).
- Fixed `@sunxjs/queue` workers inheriting producer `AsyncLocalStorage` (preventing Drizzle `TransactionFinishedError` and auth context leaks) via `AsyncLocalStorage.snapshot()`.
- Fixed `@sunxjs/openapi` `generateTypeScriptClient()` (including `tanstackQuery: true`) strict `bun check` errors (`TS2339`/`TS2698`) and added per-request `headers` support.
- Fixed `@sunxjs/resilience` `compose()` / `pipeline()` widening fallback return unions to `Promise<unknown>`.
- Fixed `@sunxjs/observability` Prometheus double-underscore metric prefixes (`saas__http_*`), `@sunxjs/core` `useFactory` TS7023 inference and cross-module `ProviderNotFoundError` hints, and `@sunxjs/testing` `createEventRecorder(existingBus)` interception.

---

## v0.0.5 — 2026-12-28

[GitHub Release `v0.0.5`](https://github.com/yibird/sunx/releases/tag/v0.0.5)

### Added

- **2 new `@sunxjs/*` packages**, expanding the monorepo to **40 packages**:
  - `@sunxjs/devtools` — development-only visual inspector dashboard (DI graph, routes, traces, schedules, and live SSE logs).
  - `@sunxjs/mcp` — Model Context Protocol (MCP) server support with DI, Standard Schema validation, Streamable HTTP, and stdio transports.
- **`@sunxjs/http`**: Added `cluster`, `pubsub`, `client`, and `hmr` capabilities.
- **`@sunxjs/core`**: Added lossless dev HMR resource retention helpers.
- **`@sunxjs/schedule`**: Added Memory, Redis, and PostgreSQL advisory distributed locks.
- **`@sunxjs/openapi`**: Added TypeScript Fetch SDK and TanStack Query codegen (`--client`, `--tanstack`).
- **`@sunxjs/cli`**: Added `add`, `routes`, `graph`, and `doctor` commands plus compile auto-transform.
- **Examples**: Added `saas-api`, `realtime-collab`, and `monorepo-fullstack` reference applications.

### Changed

- **`@sunxjs/http`**: Optimized runtime, tightened route and middleware contracts (preserve validated `undefined`, reject unknown route options and mismatched metadata, check middleware context/continuation variance), aligned handler types and response schemas, gated readiness, and managed streaming resource lifetimes.
- **CI & Docs**: Upgraded GitHub Actions (`checkout@v7`, `upload-pages-artifact@v5`, `configure-pages@v6`), ignored standalone `evaluation/**` in root lint, and switched README logos to the GitHub Pages URL.

### Fixed

- Replaced hardcoded local paths in `@sunxjs/openapi` (`codegen-client.test.ts`) and `@sunxjs/cli` (`workflow-commands.test.ts`) tests.

---

## v0.0.4 — 2026-12-24

[GitHub Release `v0.0.4`](https://github.com/yibird/sunx/releases/tag/v0.0.4)

### Added

- **`@sunxjs/http`**: Added startup banner (`HttpModule.forRoot({ banner })` / `HttpFactory.create({ banner })`), enabled by default when `NODE_ENV !== "production"` and `NODE_ENV !== "test"` (`Sunx ready in N ms`, local URL, Bun version, HTTP/WS route counts, and environment).

### Changed

- **`@sunxjs/core`**: Added internal type guards (`internal/is.ts`) and consolidated numeric/async helpers (`internal/number.ts`, `internal/promise.ts`), adopting them across workspace packages.
- **`@sunxjs/http`**:
  - Further optimized request dispatch, middleware chains, and async settlement hot paths.
  - Applied `canElideThis()` in `compileFusedStep`, `buildFusedNativeMiddlewareHandler`, and `buildIgnoreNextNativeMiddlewareHandler` so stateless middlewares invoke directly without `.call(current, ...)`.
  - Cleaned up dead hot-path code and adopted modern ES / Bun runtime APIs.
- **`@sunxjs/logger`**: Updated `prettyFormat()` for `http.request.completed` to use a Go Gin-inspired format (local `YYYY/MM/DD - HH:MM:SS` timestamp, color-coded status, duration with `ms` unit, padded method, quoted path, and short `[trace:...]`), hiding noisy `event` and `traceFlags` tokens in dev terminals while keeping structured JSON logs unchanged.
- **`@sunxjs/cli`**: Enabled `transform` by default in `sunx new` (emitting top-level and `[test]` `preload = ["@sunxjs/transform/preload"]` in `bunfig.toml`), added `--no-transform` to opt out, and removed the duplicate `Application is running` log line from `standard` and `minimal` `main.ts` templates.
- **Benchmarks & Docs**:
  - Re-ran the 7-workload WSL2 Linux (`Bun 1.5.0`, `oha 1.17.0`) JIT & AOT HTTP benchmark suite with real `taskset` physical core isolation and synced snapshots and docs.
  - `@sunxjs/http` scales monotonically across `c = 10 → 32 → 50 → 100` (JIT avg `67,472 req/s`, AOT avg `71,603 req/s`, #1 overall in both modes).
  - Updated benchmark charts to sort `p99 (ms)` and RSS memory bars from low to high (lower is better).

---

## v0.0.3 — 2026-12-23

[GitHub Release `v0.0.3`](https://github.com/yibird/sunx/releases/tag/v0.0.3)

### Added

- **16 standalone HTTP middleware packages**, expanding the monorepo to **38 packages**:
  - `@sunxjs/http-basic-auth`, `@sunxjs/http-body-limit`, `@sunxjs/http-cache`, `@sunxjs/http-compress`, `@sunxjs/http-cors`, `@sunxjs/http-csrf`, `@sunxjs/http-etag`, `@sunxjs/http-health`, `@sunxjs/http-helmet`, `@sunxjs/http-ip-filter`, `@sunxjs/http-msgpack`, `@sunxjs/http-proxy`, `@sunxjs/http-rate-limit`, `@sunxjs/http-static`, `@sunxjs/http-timing`, `@sunxjs/http-webhook`.
- **`@sunxjs/http`**: Session middleware with pluggable stores.
- **`@sunxjs/logger`**: Enhanced transports and sensitive-field sanitization.
- **HTTP Benchmarks**: Expanded to 7 workloads (`GET /hello`, `GET /json`, `GET /users/:id`, `POST /hello`, `POST /json`, `POST /json/large`, `GET /mw`) with Hyper comparison and WSL2 `Bun 1.5.0` JIT/AOT snapshots.

### Changed

- **`@sunxjs/http` hot-path optimizations**: Removed ES `#private` fields on hot-path classes, shrank `RequestContext` to 6 inline slots with outlined cold initialization for JSC FTL scalar replacement, fused native middleware pools, specialized `AsyncFunction` handlers/steps, and elided `this` binding for stateless route handlers.
- **API standardization**: Renamed `Input` to `RouteContext`, dropped redundant `Ms` suffixes from millisecond duration options across all packages and middlewares, and shared internal helpers via `@sunxjs/core/internal`.
- **CLI & Docs**: Renamed the standard CLI template directory from `modules` to `features` and reorganized documentation guides and middleware references.

---

## v0.0.2 — 2026-12-21

[GitHub Release `v0.0.2`](https://github.com/yibird/sunx/releases/tag/v0.0.2)

### Added

- **7 new `@sunxjs/*` packages**, expanding the monorepo to **22 packages**:
  - `@sunxjs/sql` — Bun-native SQL pooling and query utilities.
  - `@sunxjs/drizzle` — Drizzle ORM 1.0 integration with shared pools and `@Transactional()`.
  - `@sunxjs/prisma` — Prisma 8 integration for `@sunxjs/core`.
  - `@sunxjs/typeorm` — TypeORM integration for `@sunxjs/core`.
  - `@sunxjs/graphql` — code-first & schema-first GraphQL module.
  - `@sunxjs/testing` — testing module builder and live HTTP/WebSocket test server ergonomics.
  - `@sunxjs/cli` — CLI to scaffold, generate, run, and build `@sunxjs/*` applications.
- **`@sunxjs/observability`**: SQL bridge and auto-instrumentation support.
- **Benchmarks**: HTTP AOT benchmark suite and documentation updates.

### Changed

- **Runtime requirement**: Required `Bun >= 1.5.0` across workspace and all `@sunxjs/*` packages (`engines.bun`, `@types/bun` peer constraint, and CI/release workflows).
- **Tooling**: Replaced `vite-plus` with Bun 1.5 built-in `bun fmt` and `bun lint` configured in `bunfig.toml`.
- **Core & ecosystem upgrades**: Upgraded `@sunxjs/core` DI metadata, config, lifecycle, and module design; upgraded `@sunxjs/http` routing, validation, response schemas, and server; aligned `auth`, `rpc`, `graphql`, `openapi`, `sql`, `drizzle`, `prisma`, `typeorm`, `logger`, `cli`, `testing`, and infrastructure telemetry.

---

## v0.0.1 — 2026-12-15

[GitHub Release `v0.0.1`](https://github.com/yibird/sunx/releases/tag/v0.0.1)

### Added

Initial pre-1.0 release targeting `Bun >= 1.4.4` with **15 `@sunxjs/*` packages**:

- `@sunxjs/core` — zero-reflection DI container, strict module boundaries, 12-Factor config, lifecycle hooks, scopes, and event bus.
- `@sunxjs/transform` — optional OXC-powered Bun preload/build plugin with zero-dependency lexical fast path.
- `@sunxjs/http` — Bun-native HTTP server with native route table + Segment Trie, onion middleware, 3-state lazy request tracking, Standard Schema validation, SSE, and WebSockets.
- `@sunxjs/rpc` — dual-mode TypeScript RPC (unary + SSE streaming) and Connect / gRPC-Web protocol support.
- `@sunxjs/openapi` — OpenAPI 3.1/3.2 document generator, Scalar & Swagger renderers, and `sunx-openapi` CLI.
- `@sunxjs/auth` — multi-realm authentication & authorization (stateful/JWT/hybrid-JWT sessions, concurrency/kickout, wildcard RBAC/policies, HTTP/RPC/Redis adapters).
- `@sunxjs/cache` — O(1) LRU memory store, multi-level cache, singleflight, and cross-instance invalidation.
- `@sunxjs/storage` — unified memory, local filesystem, and Bun-native S3 object storage.
- `@sunxjs/queue` — Memory, Redis Streams, BullMQ, and RabbitMQ job queues with retries, DLQ, and interceptors.
- `@sunxjs/schedule` — cron, interval, and one-shot scheduler with cooperative cancellation.
- `@sunxjs/email` — Memory, Log, Resend, Webhook, and optional SMTP transports with templates and CRLF protection.
- `@sunxjs/logger` — zero-dependency structured logger with redaction, rotation, `AsyncLocalStorage` context, and HTTP/Queue bridges.
- `@sunxjs/observability` — dependency-free telemetry bridges, OpenTelemetry adapters, and Prometheus exporter.
- `@sunxjs/idempotency` — `@Idempotent` HTTP middleware and programmatic idempotency with memory and Redis stores.
- `@sunxjs/resilience` — timeout, retry with budget, circuit breaker, bulkhead, memory/Redis rate limiter, fallback, and hedge policies.
