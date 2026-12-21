---
title: Data Overview
---

# Data

Sunx groups database clients and caching under **Data**. Every module shares the same `@sunxjs/core` conventions: `forRoot` / `forRootAsync`, lifecycle management, typed domain errors, and stable event names.

## Choosing a Module

| Use Case | Package | Highlights |
|---|---|---|
| Raw SQL, maximum speed, zero dependencies | [`@sunxjs/sql`](./sql) | Exposes the real `Bun.SQL` client (`instanceof SQL`), startup `SELECT 1` verification, health checks, named connections, sanitized query tracing, and `unwrapSql` / `bindSqlHandle` |
| Type-safe SQL builder, relational queries & Bun native drivers | [`@sunxjs/drizzle`](./drizzle) | Drizzle ORM `1.0.0-rc.6` over `bun-sql/*` & `bun-sqlite`, shared `@sunxjs/sql` pools, `DrizzleTransactionHost`, `@Transactional()`, SQLite async guard & `drizzleInMemory()` |
| Contract-based pure-TS ORM & interactive transactions | [`@sunxjs/prisma`](./prisma) | Prisma 8 (`@prisma/orm-postgres` / `@prisma/orm-sqlite`), lazy runtime loading, `PrismaTransactionHost`, `@Transactional()`, error classification & health checks |
| Entities, relations, repositories & declarative transactions | [`@sunxjs/typeorm`](./typeorm) | TypeORM 1.x with TC39 Stage 3 entity decorators, `BunSqliteDriver` (`bun:sqlite`), SQLite turn serialization, `autoLoadEntities`, and `@Transactional()` |
| Hot-key caching, thundering-herd coalescing, L1/L2 consistency | [`@sunxjs/cache`](./cache) | Zero-dependency `MemoryStore` (O(1) LRU), Singleflight coalescing, cross-node invalidation, and pluggable remote stores |

## Shared Lifecycle & Observability

- **Boot verification & graceful teardown**: Clients verify or initialize during `init()` and close cleanly on `stop()`, `close()`, or boot rollback.
- **Structured events & logging**: Emit logs via `packageLogger(logger, "<package>")` and publish stable events on the Core `EventBus`.
- **Zero hidden coupling**: Install only the drivers and ORMs you use; unused integrations add zero runtime overhead.
