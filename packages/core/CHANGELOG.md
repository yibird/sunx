# @sunxjs/core

## 0.0.6

### Patch Changes

- Harden cross-package integration, security, type safety, and performance across 27 real-world fixes:
  
  - `@sunxjs/observability`: remove static runtime imports of optional peers (`@sunxjs/http`, `@sunxjs/schedule`, `@sunxjs/queue`) from root entry and strip trailing separators from Prometheus metric `prefix`.
  - `@sunxjs/http`: honor `pathPrefix`/`matchPaths`/`matchMethods` on `unmatchedChain`, add compile-time `matchRoute?(route)` middleware pruning, expose decoded `ctx.params` on dynamic `@WebSocket` gateways (`UpgradeContext` & `SocketContext`), expose `Symbol.for("sunx:http:raw-context")` on `HandlerInput`, and refine verb decorator overloads.
  - `@sunxjs/auth` & `@sunxjs/idempotency`: share `Symbol.for("sunx:auth:http:session")`, auto-mount `IdempotencyMiddleware` after `HttpAuthMiddleware` (`order: 150 > 100`), isolate idempotency keys per authenticated subject by default (`scopeByAuth: true`) with custom `scope(ctx)`, add compile-time `matchRoute` pruning, and support `global?: boolean` on `AuthModule.forRealm()` / `forRealmAsync()`.
  - `@sunxjs/openapi`, `@sunxjs/devtools`, `@sunxjs/mcp`: fix `generateTypeScriptClient()` strict `bun check` errors (`TS2339`/`TS2698`) including `tanstackQuery: true`, allow per-request `headers`, and exclude internal DevTools (`/__sunx/*`) & MCP (`/mcp`) routes via `Symbol.for("sunx:openapi:exclude")`.
  - `@sunxjs/graphql`, `@sunxjs/queue`, `@sunxjs/logger`, `@sunxjs/resilience`, `@sunxjs/cli`, `@sunxjs/transform`: add `pathPrefix` to `GraphQLMiddleware` (restoring fast/static REST routes), detach queue workers from producer `AsyncLocalStorage` via `AsyncLocalStorage.snapshot()`, unwrap `HandlerInput` in `getRequestLogger()`/`getRequestTrace()`, fix `resilience.compose()` return type inference, auto-register `@sunxjs/transform` and silence noisy app stdout in `sunx routes`/`sunx graph`, and align `createApp({ logger: false })` & `bodyLimit({ skip })`.
  - `@sunxjs/core`, `@sunxjs/storage`, `@sunxjs/drizzle`, `@sunxjs/rpc`, `@sunxjs/cache`, `@sunxjs/email`, `@sunxjs/testing`, `@sunxjs/http-webhook`: fail-closed config/option validation, cross-module `ProviderNotFoundError` hints, `useFactory` TS7023 fix, direct `StorageDriver` support, `RpcModule` `path` alias, and `createEventRecorder(existingBus)` interception.

## 0.0.5

No changes in this release.

## 0.0.4

### Patch Changes

- Add internal type guards and consolidated promise/object helpers in `@sunxjs/core/internal`, adopt them across workspace packages, and optimize `@sunxjs/http` request dispatch, middleware invocation (`canElideThis`), and async settlement hot paths.

## 0.0.3

### Patch Changes

- 3c468c7: Share internal validation, async, and diagnostic helpers across Sunx packages through `@sunxjs/core/internal`. The application-facing exports stay unchanged.

## 0.0.2

### Patch Changes

- Release `0.0.2` across all 22 `@sunxjs/*` packages:
  
  - **New packages**: `@sunxjs/sql`, `@sunxjs/drizzle`, `@sunxjs/prisma`, `@sunxjs/typeorm`, `@sunxjs/graphql`, `@sunxjs/testing`, and `@sunxjs/cli`.
  - **Toolchain**: Require Bun `>= 1.5.0` across workspace and all `@sunxjs/*` packages; replace `vite-plus` with Bun built-in `bun fmt` and `bun lint`.
  - **Core & HTTP**: Upgrade DI metadata, config, lifecycle, module design, HTTP routing, validation, response schema, server, and AOT benchmarks.
  - **API, Data & Infra**: Upgrade `auth`, `rpc`, `graphql`, `openapi`, `sql`, `drizzle`, `prisma`, `typeorm`, `logger`, `observability` (SQL bridge & auto-instrumentation), `cli`, `testing`, and global/telemetry upgrades across infra packages.
