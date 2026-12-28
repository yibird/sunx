# @sunxjs/core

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
