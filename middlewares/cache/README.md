# @sunxjs/http-cache

Zero-dependency HTTP response cache middleware for `@sunxjs/http` featuring **`stale-while-revalidate` (SWR)**, automatic SHA-256 weak `ETag` & `304 Not Modified` negotiation, **single-flight stampede protection**, and persistent storage backed by Bun's native `bun:sqlite`.

## Installation

```bash
bun add @sunxjs/http-cache
```

## Quick Start

```ts
import { HttpModule } from "@sunxjs/http";
import { cache, SqliteResponseCacheStore } from "@sunxjs/http-cache";

// In-memory LRU + SWR + single-flight (with optional total byte budget)
const memoryHttp = HttpModule.forRoot({
  middleware: [
    cache({
      ttl: 30_000, // Fresh for 30s (X-Cache: HIT)
      swr: 120_000, // Serve stale immediately for up to 120s while refreshing in background (X-Cache: STALE)
      maxEntries: 1_000,
      maxTotalBytes: 64 * 1024 * 1024, // Optional 64 MiB memory budget (also honored when passing a custom MemoryResponseCacheStore; bounded expired probe + LRU eviction; oversized responses stream BYPASS)
      vary: ["accept-language"],
    }),
  ],
});

// Persistent SQLite response cache (survives restarts)
const cacheStore = new SqliteResponseCacheStore({
  path: "./data/http-cache.sqlite",
  maxEntries: 5_000,
});

const sqliteHttp = HttpModule.forRoot({
  middleware: [
    cache({
      ttl: 60_000,
      swr: 300_000,
      store: cacheStore,
    }),
  ],
});
```

## Highlights

- **Zero-Promise `sync: true` Fast Path**: Non-`GET`/`HEAD` requests, synchronous `MemoryResponseCacheStore` & `SqliteResponseCacheStore` cache `HIT`s, `STALE` responses, and `304 Not Modified` conditional responses return synchronously without allocating a single `Promise`.
- **Bounded Memory Budget (`maxTotalBytes`) & Store Precedence**: `MemoryResponseCacheStore` supports an optional `maxTotalBytes` cap (measured by `entry.body.byteLength`). When over capacity, eviction probes at most **16** entries from the LRU head to reclaim expired entries before evicting LRU entries, keeping writes O(1) amortized with no full-table scans. Passing an external `store` takes precedence over the middleware's `maxEntries` / `maxTotalBytes` store-creation shortcuts (and is mutually exclusive with `sqlite`); when `store` is a custom `MemoryResponseCacheStore` with `maxTotalBytes`, `cache()` automatically clamps its streaming read limit to `Math.min(maxBytes, store.maxTotalBytes)` so oversized responses stream straight through with `X-Cache: BYPASS`.
- **`stale-while-revalidate` (SWR)**: Stale responses within `swr` return immediately with zero upstream latency while a deduplicated background revalidation updates the store (deferring DI request scope disposal cleanly until background completion, and supporting RFC 9111 §4.3.4 `304` freshening).
- **Single-Flight Stampede Protection**: Concurrent cold misses on the same cache key collapse into a single upstream handler execution; private, `Set-Cookie`, or oversized streaming responses safely isolate per request without cross-user leakage.
- **Native `bun:sqlite` Persistence**: `SqliteResponseCacheStore` (or the `sqlite: "./cache.sqlite"` option) uses WAL mode and precompiled `Statement`s with zero third-party dependencies.
