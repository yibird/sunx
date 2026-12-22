# Response Cache (`stale-while-revalidate`)

`@sunxjs/http-cache` is a zero-dependency HTTP response cache middleware implementing **`stale-while-revalidate` (SWR)**, automatic SHA-256 weak `ETag` generation, `If-None-Match` → `304 Not Modified` negotiation, **single-flight stampede protection**, and persistent storage powered by Bun's native `bun:sqlite`.

## Installation

```bash
bun add @sunxjs/http-cache
```

## Quick Start

### In-Memory LRU + SWR Cache

```ts
import { HttpModule } from "@sunxjs/http";
import { cache } from "@sunxjs/http-cache";

export const http = HttpModule.forRoot({
  middleware: [
    cache({
      ttlMs: 30_000, // Fresh for 30s (X-Cache: HIT)
      swrMs: 120_000, // Serve stale immediately for 120s while refreshing in background (X-Cache: STALE)
      vary: ["accept-language"],
    }),
  ],
});
```

### Persistent `bun:sqlite` Storage

Survive process restarts and rolling deployments with WAL-enabled `bun:sqlite` prepared statements:

```ts
import { Controller, Get, Middleware } from "@sunxjs/http";
import { cache, SqliteResponseCacheStore } from "@sunxjs/http-cache";

const reportCacheStore = new SqliteResponseCacheStore({
  path: "./data/http-cache.sqlite",
  maxEntries: 5_000,
});

@Controller("/reports")
@Middleware(
  cache({
    ttlMs: 60_000,
    swrMs: 300_000,
    store: reportCacheStore,
  }),
)
export class ReportsController {
  @Get("/summary")
  async summary() {
    return { revenue: 128_400, generatedAt: Date.now() };
  }
}
```

You can also pass a file path shorthand directly: `cache({ sqlite: "./data/http-cache.sqlite", ttlMs: 60_000 })`.

## Architecture Highlights

1. **Zero-Promise `sync: true` Fast Path**: Non-`GET` / `HEAD` requests, `skip`-bypassed requests, and synchronous `MemoryResponseCacheStore` / `SqliteResponseCacheStore` `HIT`, `STALE`, and `304 Not Modified` responses execute **synchronously without allocating a `Promise`**.
2. **`stale-while-revalidate` (SWR) & Scope Safety**: Requests arriving during `[freshUntil, staleUntil)` receive the cached snapshot (or `304`) immediately at zero upstream latency while a single background `next()` refreshes the store. Request DI `ScopeContext` disposal is automatically deferred until background revalidation completes, and RFC 9111 §4.3.4 upstream `304` responses freshen stored timestamps in place.
3. **Single-Flight Stampede Protection**: Concurrent cold misses on the same key collapse into **one** upstream execution. Responses carrying `Set-Cookie`, `Cache-Control: private` / `no-store`, or streaming bodies exceeding `maxBytes` automatically isolate per caller without truncating streams or leaking private payloads.
4. **Automatic Weak `ETag` & `304`**: Responses without an upstream `ETag` automatically receive `W/"<hexLen>-<sha256>"` and answer matching `If-None-Match` headers with RFC 9110 §15.4.5 `304 Not Modified`.

## Options (`HttpCacheOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `ttlMs` | `number` | `60_000` | Default freshness lifetime in ms (overridden by response `s-maxage` / `max-age` when `respectCacheControl` is enabled) |
| `swrMs` | `number` | `60_000` | Default `stale-while-revalidate` grace window in ms (`0` disables serving stale) |
| `maxBytes` | `number` | `5_242_880` | Max cacheable response body size (`5 MiB`; larger streams pass through unbuffered with `BYPASS`) |
| `maxEntries` | `number` | `1_000` | Max stored entries for the default memory or `sqlite` shorthand store |
| `vary` | `readonly string[]` | `[]` | Request header names appended to the default cache key |
| `keyGenerator` | `(ctx: HttpContext) => string` | Path + query + `vary` | Custom cache key builder |
| `statuses` | `readonly number[]` | `[200]` | Cacheable HTTP status codes |
| `respectCacheControl` | `boolean` | `true` | Honor upstream `Cache-Control` (`no-store`, `private`, `no-cache`, `s-maxage`, `max-age`, `stale-while-revalidate`) |
| `emitCacheControl` | `boolean` | `true` | Synthesize `public, max-age=..., stale-while-revalidate=...` when upstream omits `Cache-Control` |
| `cacheAuthenticated` | `boolean` | `false` | Allow caching requests carrying an `Authorization` header |
| `cacheSetCookie` | `boolean` | `false` | Allow caching responses carrying `Set-Cookie` headers |
| `cacheHeader` | `string \| false` | `"x-cache"` | Cache status header (`HIT` / `MISS` / `STALE` / `BYPASS`; `false` disables) |
| `store` | `ResponseCacheStore` | `MemoryResponseCacheStore` | Custom cache store instance (mutually exclusive with `sqlite`) |
| `sqlite` | `string \| SqliteCacheStoreOptions` | — | Native `bun:sqlite` file path or options (mutually exclusive with `store`) |
| `skip` | `(ctx: HttpContext) => boolean` | — | Per-request bypass predicate |
| `now` | `() => number` | `Date.now` | Custom clock function (ms) for deterministic tests |
