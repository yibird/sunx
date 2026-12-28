# Changelog

All notable changes to the `@sunxjs/*` packages will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and all `@sunxjs/*` packages follow [Semantic Versioning](https://semver.org/) under a fixed version group managed by Changesets.

## [0.0.5] - 2026-12-28

### Added

- Add 2 new `@sunxjs/*` packages, expanding the monorepo to **40 packages**:
  - `@sunxjs/devtools` — development-only visual inspector dashboard (DI graph, routes, traces, schedules, and live SSE logs).
  - `@sunxjs/mcp` — Model Context Protocol (MCP) server support with DI, Standard Schema validation, Streamable HTTP, and stdio transports.
- Add `cluster`, `pubsub`, `client`, and `hmr` capabilities to `@sunxjs/http`.
- Add lossless dev HMR resource retention helpers in `@sunxjs/core`.
- Add Memory, Redis, and PostgreSQL advisory distributed locks in `@sunxjs/schedule`.
- Add TypeScript Fetch SDK and TanStack Query codegen (`--client`, `--tanstack`) in `@sunxjs/openapi`.
- Add `add`, `routes`, `graph`, and `doctor` commands plus compile auto-transform in `@sunxjs/cli`.
- Add `saas-api`, `realtime-collab`, and `monorepo-fullstack` reference examples.

### Changed

- Optimize `@sunxjs/http` runtime, tighten route/middleware contracts and handler/response schema types, gate readiness, and manage streaming resource lifetimes.
- Preserve validated `undefined` values, reject unknown route options / mismatched metadata, and check context/continuation variance on middleware callbacks.
- Upgrade GitHub Actions (`checkout@v7`, `upload-pages-artifact@v5`, `configure-pages@v6`), ignore standalone `evaluation/**` in root lint, and use the GitHub Pages logo URL in READMEs.

### Fixed

- Replace hardcoded local paths in `@sunxjs/openapi` (`codegen-client.test.ts`) and `@sunxjs/cli` (`workflow-commands.test.ts`) tests.

## [0.0.4] - 2026-12-24

### Added

- Add startup banner in `@sunxjs/http` (`HttpModule.forRoot({ banner })` / `HttpFactory.create({ banner })`), enabled by default outside `production` and `test`.

### Changed

- Add internal type guards (`is.ts`) and consolidate promise/object helpers (`promise.ts`, `number.ts`) in `@sunxjs/core/internal`, adopting them across workspace packages.
- Optimize `@sunxjs/http` hot paths: request dispatch, middleware chains (`canElideThis` direct invocation for stateless middlewares), async settlement, and dead-code cleanups.
- Format `http.request.completed` in `@sunxjs/logger` `prettyFormat()` in Go Gin style (local timestamp, status color, `ms` unit, padded method, quoted path, short trace tag) and hide noisy `event` / `traceFlags` tokens in dev terminals (JSON output unchanged).
- Default `sunx new` in `@sunxjs/cli` to `transform: true` (emitting `preload = ["@sunxjs/transform/preload"]` in `bunfig.toml`), add `--no-transform`, and remove duplicate `Application is running` log from template `main.ts`.
- Refresh WSL2 Linux (`Bun 1.5.0`, `taskset` core-isolated) JIT & AOT HTTP benchmark snapshots and docs; sort `p99` latency and RSS charts low to high.

## [0.0.3] - 2026-12-23

### Added

- Add 16 standalone HTTP middleware packages (`@sunxjs/http-basic-auth`, `@sunxjs/http-body-limit`, `@sunxjs/http-cache`, `@sunxjs/http-compress`, `@sunxjs/http-cors`, `@sunxjs/http-csrf`, `@sunxjs/http-etag`, `@sunxjs/http-health`, `@sunxjs/http-helmet`, `@sunxjs/http-ip-filter`, `@sunxjs/http-msgpack`, `@sunxjs/http-proxy`, `@sunxjs/http-rate-limit`, `@sunxjs/http-static`, `@sunxjs/http-timing`, `@sunxjs/http-webhook`), expanding the monorepo to 38 packages.
- Add session middleware with pluggable store in `@sunxjs/http` and enhanced transports/sanitization in `@sunxjs/logger`.
- Expand HTTP benchmark suite to 7 workloads (`GET /hello`, `GET /json`, `GET /users/:id`, `POST /hello`, `POST /json`, `POST /json/large`, `GET /mw`) with Hyper comparison and WSL2 Bun 1.5.0 JIT/AOT snapshots.

### Changed

- Optimize `@sunxjs/http` hot-path dispatch: remove ES `#private` fields on hot-path classes, shrink `RequestContext` to 6 inline slots with outlined cold initialization for JSC FTL scalar replacement, fuse native middleware pools, specialize `AsyncFunction` handlers/steps, and elide `this` binding for stateless route handlers.
- Rename `Input` to `RouteContext`, standardize millisecond duration option fields across all packages and middlewares by dropping redundant `Ms` suffixes, and share internal helpers via `@sunxjs/core/internal`.
- Rename CLI standard template directory from `modules` to `features` and reorganize documentation guides.

## [0.0.2] - 2026-12-21

### Added

- Add 7 new `@sunxjs/*` packages, expanding the monorepo to 22 packages:
  - `@sunxjs/sql` — Bun-native SQL pooling and query utilities.
  - `@sunxjs/drizzle` — Drizzle ORM 1.0 integration with shared pools and `@Transactional()`.
  - `@sunxjs/prisma` — Prisma 8 integration for `@sunxjs/core`.
  - `@sunxjs/typeorm` — TypeORM integration for `@sunxjs/core`.
  - `@sunxjs/graphql` — code-first & schema-first GraphQL module for `@sunxjs/core` and `@sunxjs/http`.
  - `@sunxjs/testing` — testing module builder and live HTTP/WebSocket test server ergonomics.
  - `@sunxjs/cli` — CLI to scaffold, generate, run, and build `@sunxjs/*` applications.
- Add SQL bridge and auto-instrumentation support in `@sunxjs/observability`.
- Add HTTP AOT benchmarks and documentation updates.

### Changed

- Require Bun `>= 1.5.0` across workspace and all `@sunxjs/*` packages (`engines.bun`, `@types/bun` peer constraint, and CI/release workflows).
- Replace `vite-plus` with Bun 1.5 built-in `bun fmt` and `bun lint` configured in `bunfig.toml`.
- Upgrade `@sunxjs/core` DI metadata, config, lifecycle, and module design.
- Upgrade `@sunxjs/http` routing, validation, response schema, server, and AOT bench.
- Upgrade `auth`, `rpc`, `graphql`, `openapi`, `sql`, `drizzle`, `prisma`, `typeorm`, `logger`, `cli`, `testing`, and global/telemetry upgrades across infra packages.

## [0.0.1] - 2026-12-15

### Added

- Initial pre-1.0 release of all 15 `@sunxjs/*` packages targeting Bun `>=1.4.4`:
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
  - `@sunxjs/logger` — zero-dependency structured logger with redaction, rotation, AsyncLocalStorage context, and HTTP/Queue bridges.
  - `@sunxjs/observability` — dependency-free telemetry bridges, OpenTelemetry adapters, and Prometheus exporter.
  - `@sunxjs/idempotency` — `@Idempotent` HTTP middleware and programmatic idempotency with memory and Redis stores.
  - `@sunxjs/resilience` — timeout, retry with budget, circuit breaker, bulkhead, memory/Redis rate limiter, fallback, and hedge policies.
