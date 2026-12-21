# Changelog

All notable changes to the `@sunxjs/*` packages will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and all `@sunxjs/*` packages follow [Semantic Versioning](https://semver.org/) under a fixed version group managed by Changesets.

## [Unreleased]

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
