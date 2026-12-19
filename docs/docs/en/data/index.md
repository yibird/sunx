---
title: Data Overview
---

# Data

Sunx groups database clients and caching under **Data**. Every module shares the same `@sunxjs/core` conventions: `forRoot` / `forRootAsync`, lifecycle management, typed domain errors, and stable event names.

## Choosing a Module

| Use Case | Package | Highlights |
|---|---|---|
| Entities, relations, repositories & declarative transactions | [`@sunxjs/typeorm`](./typeorm) | TypeORM 1.x with TC39 Stage 3 entity decorators, `BunSqliteDriver` (`bun:sqlite`), SQLite turn serialization, `autoLoadEntities`, and `@Transactional()` |
| Hot-key caching, thundering-herd coalescing, L1/L2 consistency | [`@sunxjs/cache`](./cache) | Zero-dependency `MemoryStore` (O(1) LRU), Singleflight coalescing, cross-node invalidation, and pluggable remote stores |

## Shared Lifecycle & Observability

- **Boot verification & graceful teardown**: Clients verify or initialize during `init()` and close cleanly on `stop()`, `close()`, or boot rollback.
- **Structured events & logging**: Emit logs via `packageLogger(logger, "<package>")` and publish stable events on the Core `EventBus`.
- **Zero hidden coupling**: Install only the drivers and ORMs you use; unused integrations add zero runtime overhead.
