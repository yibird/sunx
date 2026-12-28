# @sunxjs/observability

## 0.0.6

### Patch Changes

- Harden cross-package integration, security, type safety, and performance across 27 real-world fixes:
  
  - `@sunxjs/observability`: remove static runtime imports of optional peers (`@sunxjs/http`, `@sunxjs/schedule`, `@sunxjs/queue`) from root entry and strip trailing separators from Prometheus metric `prefix`.
  - `@sunxjs/http`: honor `pathPrefix`/`matchPaths`/`matchMethods` on `unmatchedChain`, add compile-time `matchRoute?(route)` middleware pruning, expose decoded `ctx.params` on dynamic `@WebSocket` gateways (`UpgradeContext` & `SocketContext`), expose `Symbol.for("sunx:http:raw-context")` on `HandlerInput`, and refine verb decorator overloads.
  - `@sunxjs/auth` & `@sunxjs/idempotency`: share `Symbol.for("sunx:auth:http:session")`, auto-mount `IdempotencyMiddleware` after `HttpAuthMiddleware` (`order: 150 > 100`), isolate idempotency keys per authenticated subject by default (`scopeByAuth: true`) with custom `scope(ctx)`, add compile-time `matchRoute` pruning, and support `global?: boolean` on `AuthModule.forRealm()` / `forRealmAsync()`.
  - `@sunxjs/openapi`, `@sunxjs/devtools`, `@sunxjs/mcp`: fix `generateTypeScriptClient()` strict `bun check` errors (`TS2339`/`TS2698`) including `tanstackQuery: true`, allow per-request `headers`, and exclude internal DevTools (`/__sunx/*`) & MCP (`/mcp`) routes via `Symbol.for("sunx:openapi:exclude")`.
  - `@sunxjs/graphql`, `@sunxjs/queue`, `@sunxjs/logger`, `@sunxjs/resilience`, `@sunxjs/cli`, `@sunxjs/transform`: add `pathPrefix` to `GraphQLMiddleware` (restoring fast/static REST routes), detach queue workers from producer `AsyncLocalStorage` via `AsyncLocalStorage.snapshot()`, unwrap `HandlerInput` in `getRequestLogger()`/`getRequestTrace()`, fix `resilience.compose()` return type inference, auto-register `@sunxjs/transform` and silence noisy app stdout in `sunx routes`/`sunx graph`, and align `createApp({ logger: false })` & `bodyLimit({ skip })`.
  - `@sunxjs/core`, `@sunxjs/storage`, `@sunxjs/drizzle`, `@sunxjs/rpc`, `@sunxjs/cache`, `@sunxjs/email`, `@sunxjs/testing`, `@sunxjs/http-webhook`: fail-closed config/option validation, cross-module `ProviderNotFoundError` hints, `useFactory` TS7023 fix, direct `StorageDriver` support, `RpcModule` `path` alias, and `createEventRecorder(existingBus)` interception.
- Updated dependencies
  - @sunxjs/core@0.0.6
  - @sunxjs/http@0.0.6
  - @sunxjs/auth@0.0.6
  - @sunxjs/idempotency@0.0.6
  - @sunxjs/queue@0.0.6
  - @sunxjs/resilience@0.0.6
  - @sunxjs/rpc@0.0.6
  - @sunxjs/storage@0.0.6
  - @sunxjs/cache@0.0.6
  - @sunxjs/email@0.0.6
  - @sunxjs/schedule@0.0.6
  - @sunxjs/sql@0.0.6

## 0.0.5

### Patch Changes

- Updated dependencies [02bd02b]
  - @sunxjs/http@0.0.5
  - @sunxjs/auth@0.0.5
  - @sunxjs/idempotency@0.0.5
  - @sunxjs/resilience@0.0.5
  - @sunxjs/rpc@0.0.5
  - @sunxjs/cache@0.0.5
  - @sunxjs/core@0.0.5
  - @sunxjs/email@0.0.5
  - @sunxjs/queue@0.0.5
  - @sunxjs/schedule@0.0.5
  - @sunxjs/sql@0.0.5
  - @sunxjs/storage@0.0.5

## 0.0.4

### Patch Changes

- Updated dependencies
  - @sunxjs/core@0.0.4
  - @sunxjs/http@0.0.4
  - @sunxjs/auth@0.0.4
  - @sunxjs/cache@0.0.4
  - @sunxjs/email@0.0.4
  - @sunxjs/idempotency@0.0.4
  - @sunxjs/queue@0.0.4
  - @sunxjs/resilience@0.0.4
  - @sunxjs/rpc@0.0.4
  - @sunxjs/schedule@0.0.4
  - @sunxjs/sql@0.0.4
  - @sunxjs/storage@0.0.4

## 0.0.3

### Patch Changes

- Updated dependencies [3c468c7]
  - @sunxjs/core@0.0.3
  - @sunxjs/auth@0.0.3
  - @sunxjs/cache@0.0.3
  - @sunxjs/email@0.0.3
  - @sunxjs/http@0.0.3
  - @sunxjs/idempotency@0.0.3
  - @sunxjs/queue@0.0.3
  - @sunxjs/resilience@0.0.3
  - @sunxjs/rpc@0.0.3
  - @sunxjs/schedule@0.0.3
  - @sunxjs/sql@0.0.3
  - @sunxjs/storage@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies
  - @sunxjs/core@0.0.2
  - @sunxjs/auth@0.0.2
  - @sunxjs/cache@0.0.2
  - @sunxjs/email@0.0.2
  - @sunxjs/http@0.0.2
  - @sunxjs/idempotency@0.0.2
  - @sunxjs/queue@0.0.2
  - @sunxjs/resilience@0.0.2
  - @sunxjs/rpc@0.0.2
  - @sunxjs/schedule@0.0.2
  - @sunxjs/sql@0.0.2
  - @sunxjs/storage@0.0.2
