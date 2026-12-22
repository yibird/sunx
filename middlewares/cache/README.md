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

// In-memory LRU + SWR + single-flight
const memoryHttp = HttpModule.forRoot({
  middleware: [
    cache({
      ttlMs: 30_000, // Fresh for 30s (X-Cache: HIT)
      swrMs: 120_000, // Serve stale immediately for up to 120s while refreshing in background (X-Cache: STALE)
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
      ttlMs: 60_000,
      swrMs: 300_000,
      store: cacheStore,
    }),
  ],
});
```

## Highlights

- **Zero-Promise `sync: true` Fast Path**: Non-`GET`/`HEAD` requests, synchronous `MemoryResponseCacheStore` & `SqliteResponseCacheStore` cache `HIT`s, `STALE` responses, and `304 Not Modified` conditional responses return synchronously without allocating a single `Promise`.
- **`stale-while-revalidate` (SWR)**: Stale responses within `swrMs` return immediately with zero upstream latency while a deduplicated background revalidation updates the store (deferring DI request scope disposal cleanly until background completion, and supporting RFC 9111 §4.3.4 `304` freshening).
- **Single-Flight Stampede Protection**: Concurrent cold misses on the same cache key collapse into a single upstream handler execution; private, `Set-Cookie`, or oversized streaming responses safely isolate per request without cross-user leakage.
- **Native `bun:sqlite` Persistence**: `SqliteResponseCacheStore` (or the `sqlite: "./cache.sqlite"` option) uses WAL mode and precompiled `Statement`s with zero third-party dependencies.
