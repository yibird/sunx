# Multi-Tier & Production

When a service scales out across multiple replicas, an in-process `MemoryStore` alone drifts between nodes, while hitting Redis on every read adds unnecessary network latency and serialization overhead. `@sunx/cache` **L1 + L2 multi-tier mode** pairs sub-microsecond local reads with a shared authoritative remote store — protected by per-key epoch tokens, a serialized L1 write queue, and cross-instance invalidation broadcasts.

## Production Multi-Tier Configuration

A complete production setup configures `local`, `remote`, `consistency`, `singleflight`, `failures`, and `observers` together:

```ts
import { RedisClient } from "bun";
import { CacheModule } from "@sunx/cache";
import { cacheTelemetry } from "@sunx/observability";
import { RedisCacheStore, RedisPubSubCacheNotifier } from "./redis-cache";

const redis = new RedisClient(process.env.REDIS_URL!);
const subRedis = new RedisClient(process.env.REDIS_URL!);

export const cacheModule = CacheModule.forRoot({
  namespace: "catalog",
  defaultTtl: 5 * 60_000, // 5m default write TTL
  maxKeyLength: 1024,
  local: {
    enabled: true,
    maxEntries: 50_000,
    defaultTtl: 30_000, // Cap L1 backfill TTL at 30s
    sweepIntervalMs: 60_000,
  },
  remote: {
    enabled: true,
    store: new RedisCacheStore({ client: redis, ownsClient: false }),
    ownsStore: false, // Shared RedisClient is closed at app root
  },
  consistency: {
    notifier: new RedisPubSubCacheNotifier({ pub: redis, sub: subRedis }),
    ownsNotifier: false,
    onReconnect: "clear-local",
  },
  singleflight: {
    enabled: true,
  },
  failures: {
    onReadError: "miss", // Log and degrade to origin on transient remote read errors
    onWriteError: "throw", // Authoritative write failures must always throw
    onNotifyError: "log", // Log publish hiccups; local.defaultTtl bounds convergence
  },
  observers: [
    cacheTelemetry(telemetry, { namespace: "catalog" }),
  ],
});
```

### Complete Options Reference (`CacheOptions`)

| Option | Type | Default | Description |
|---|---|---|---|
| `namespace` | `string` | `""` | Logical namespace; non-empty values forbid `:`, whitespace, `*`, and `?` |
| `defaultTtl` | `number` | `0` | Default write TTL in ms when `{ ttl }` is omitted (`0` = no expiry) |
| `maxKeyLength` | `number` | `1024` | Maximum character length for logical keys and patterns (positive integer) |
| `serializer` | `CacheSerializer` | `JsonCacheSerializer` | Sync or async custom serializer |
| `local.enabled` | `boolean` | `true` | Enables local L1 caching (when `false`, `remote` must be enabled) |
| `local.store` | `CacheStore` | Auto-created `MemoryStore` | Custom local L1 store instance |
| `local.ownsStore` | `boolean` | `false` (custom store) | Whether `Cache.close()` closes an external `local.store` (valid only with custom store) |
| `local.maxEntries` | `number` | `10_000` | Max entries for the auto-created `MemoryStore` only |
| `local.defaultTtl` | `number` | `30_000` | Max L1 backfill TTL in ms on L2 hits (`0` allows infinite L1 when L2 has no expiry) |
| `local.sweepIntervalMs` | `number` | `0` | Periodic sweep interval in ms for auto-created `MemoryStore` (max `2,147,483,647`) |
| `remote.enabled` | `boolean` | Inferred from `remote.store` | Enables remote L2 caching |
| `remote.store` | `CacheStore` | `undefined` | Remote L2 `CacheStore` instance (required when `remote.enabled` is `true`) |
| `remote.ownsStore` | `boolean` | `false` | Whether `Cache.close()` closes an external `remote.store` |
| `consistency.notifier` | `CacheNotifier` | `undefined` | Cross-instance L1 invalidation notifier; omitting in multi-tier mode logs `cache.notifierMissing` and relies on L1 TTL |
| `consistency.ownsNotifier` | `boolean` | `false` | Whether `Cache.close()` closes an external `notifier` (valid only when `notifier` is provided) |
| `consistency.localTtl` | `number` | — | Legacy `@deprecated` alias for `local.defaultTtl`; must match if both are specified |
| `consistency.onReconnect` | `"clear-local"` | `"clear-local"` | Clears the current `namespace` in L1 whenever the notifier reconnects |
| `singleflight.enabled` | `boolean` | `true` | Enables in-process `getOrSet()` miss coalescing |
| `failures.onReadError` | `"throw" \| "miss"` | `"throw"` | Read error strategy: throw `CacheStoreError` or log and continue as a cache miss |
| `failures.onWriteError` | `"throw"` | `"throw"` | Authoritative write error strategy: `"throw"` only (never silently succeed) |
| `failures.onNotifyError` | `"log" \| "throw"` | `"log"` | Broadcast publish failure strategy: log or throw `CacheNotifierError` |
| `observer` / `observers` | `CacheObserver` / `readonly CacheObserver[]` | `[]` | Public API operation observers (`observer` runs before `observers[]`, errors isolated per observer) |
| `logger` | `Logger` | Silent logger (`LOGGER` in DI mode) | Logger automatically wrapped via `packageLogger(logger, "cache")` |

:::warning Running Multi-Tier Without `consistency.notifier`

When both `local` and `remote` are enabled without a `consistency.notifier`, `Cache` logs a `cache.notifierMissing` warning on startup. Writes on replica A will not notify replica B, so sibling L1 caches expire only after `local.defaultTtl`. Always configure a `CacheNotifier` (such as Redis Pub/Sub) for multi-instance production deployments.

:::

## Why Writes Clear L1 → Write L2 → Broadcast (Never Eagerly Backfill L1)

In multi-tier mode, every `set()` and `mset()` follows a strict four-step sequence:

**1. Bump epoch & detach in-flight Singleflight → 2. Clear local L1 → 3. Write authoritative L2 → 4. Broadcast invalidation to peers**

Notice that **writes deliberately never backfill local L1 with the newly written value**. Consider two concurrent writes (`A = "v1"` and `B = "v2"`) arriving on the same node milliseconds apart:

1. If writes populated local L1 directly, async scheduling could land `v1 → v2` in remote L2 (so L2's authoritative winner is `v2`) while applying `v2 → v1` in local L1 (leaving stale `v1` in memory).
2. Because nodes skip their own `origin` on incoming broadcasts, that node would continue serving stale `v1` for the entire L1 TTL window with nothing to correct it.

By clearing local L1 before writing L2, concurrent writes can never freeze a reversed winner into local memory. The very next read misses L1, fetches the authoritative winner from L2, and backfills L1 safely under epoch protection.

## Same-Instance Concurrency Safety: Epoch Tokens (`KeyToken`) & Serial L1 Write Queue

While `CacheNotifier` synchronizes across nodes, **intra-node races** — such as a slow L2 fetch or slow `factory()` overlapping with a concurrent `set()`, `del()`, or `clear()` — are eliminated by a lightweight **epoch state machine** and **serialized L1 write queue**:

### 1. Preventing Stale L2 → L1 Backfills

Each `Cache` instance tracks two levels of generations and active mutation counters:

- **Physical key epochs**: `#keyEpochs` is allocated on demand only while at least one read/load is active (`#keyReaders > 0`) and immediately removed when the last reader finishes, keeping memory flat regardless of historical key cardinality.
- **Namespace epoch**: `#namespaceEpoch` increments on `delByPattern()`, `clear()`, incoming pattern/clear invalidations, notifier reconnects, and `close()`, instantly invalidating every in-flight token in that namespace.

When a multi-tier read misses L1 and queries L2:

1. `Cache` captures a `KeyToken` recording the current physical key epoch and namespace epoch.
2. It reads L2 (using optional `getWithTtl()` to combine value + TTL in one round-trip, or `get()` followed by `getTtl()` only if the token is still fresh).
3. Inside the L1 serial write queue, right before writing to L1, `Cache` **re-checks `KeyToken` freshness and active mutation counts**. Any intervening `set`, `mset`, `del`, `mdel`, `delByPattern`, `clear`, remote invalidation, or `close()` causes the stale backfill to be discarded immediately.
4. Backfill TTL deducts elapsed remote-fetch and queue-wait time and is capped by `local.defaultTtl` (ensuring an expiring L2 key can never turn into `0` / infinite TTL), so L1 never outlives L2.

### 2. Preventing Stale `getOrSet()` Overwrites

Consider this timeline:

1. Request 1 calls `getOrSet("price:1", loadFromDb)`, misses cache, and starts querying the DB (takes 150ms, reads old price `100`).
2. At 50ms, an admin updates the price to `80` and calls `cache.del("price:1")` or `cache.set("price:1", 80)`.
3. At 150ms, Request 1's `factory()` resolves to `100`.

`@sunx/cache` preserves both linearization and cache integrity:

- Request 1 **still receives `100`** (valid for the point when the read began);
- Because its `KeyToken` is no longer fresh, `Cache` **refuses to write `100` back** over the newer state;
- Conversely, if a `del()` or `clear()` finishes *before* `factory()` starts (during the initial probe read), `getOrSet()` releases the old token, captures a fresh token, and re-checks the cache once — so post-delete loads still cache cleanly.

### 3. Serial L1 Write Queue: Non-Blocking Reads & Concurrent L2

All L1 mutations (writes, deletes, backfills, clears) enqueue onto `#localTail`, executing strictly in FIFO order without async interleaving:

- **L1 reads never block** on the write queue;
- **Remote L2 calls run concurrently** and never pass through `#localTail`;
- `close()` drains pending `#localTail` operations before closing a managed `MemoryStore`.

## `Singleflight` Coalescing & Re-Entrancy Deadlock Detection

When a hot key expires under heavy traffic, uncoordinated misses can stampede your database. `getOrSet()` layers four safeguards:

1. **Zero-overhead L1 hit fast-path**: When L1 is enabled and no singleflight is currently active for that physical key, `getOrSet()` reads L1 directly — bypassing `Singleflight`, `AsyncLocalStorage`, and `KeyToken` allocation altogether.
2. **In-process miss coalescing (`Singleflight`)**: Concurrent `getOrSet()` misses for the same key within the same `Cache` instance execute `factory()` once and share the same Promise. Uncontended cold misses perform only a single underlying store read.
3. **Re-entrancy deadlock detection**: `Singleflight` tracks active flights per async call chain via `AsyncLocalStorage`. Direct (`A → A`) or indirect (`A → B → A`) re-entrant `getOrSet()` cycles throw `CacheError` (`SXC3000`) immediately instead of hanging forever:

```ts
import { CACHE_ERROR_CODES, CacheError } from "@sunx/cache";

try {
  await cache.getOrSet("node:a", async () => {
    // Indirect cycle: node:a -> node:b -> node:a
    return cache.getOrSet("node:b", async () => {
      return cache.getOrSet("node:a", async () => "never-reached");
    });
  });
} catch (error) {
  if (error instanceof CacheError && error.code === CACHE_ERROR_CODES.Cache) {
    // Immediately caught: "Reentrant getOrSet detected for the same cache key."
    console.error("Detected cyclic cache loader:", error.message);
  }
}
```

4. **Safe value & error semantics**:
   - Returning `undefined` from `factory()` **skips caching**; returning `null`, `false`, `0`, or `""` caches normally (useful for negative caching).
   - Errors thrown by `factory()` are **never cached**, clean up the in-flight entry in `finally`, and propagate to all coalesced callers.
   - Any write, delete, or invalidation detaches the old flight via `singleflight.forget(key)` / `clear()` so subsequent requests never attach to stale in-flight work.

If a workload intentionally needs independent `factory()` execution per caller, disable coalescing via:

```ts
const cache = await createCache({
  singleflight: { enabled: false },
});
```

## Failure Handling Strategies (`failures`)

Caches should accelerate requests without becoming a brittle single point of failure. `CacheFailureOptions` (`options.failures`) sets explicit boundaries for reads, writes, and broadcasts:

| Option | Allowed Values | Default | Behavior & Production Guidance |
|---|---|---|---|
| `failures.onReadError` | `"throw"` \| `"miss"` | `"throw"` | `"throw"` (fail-closed): throws `CacheStoreError` (`SXC3003`) on L1/L2 read failures; `"miss"` (fail-open / degrade): logs `event: "cache.readFailed"` and treats the error as a miss — L1 errors fall through to L2, L2 errors return `undefined` so `getOrSet()` transparently falls back to origin. **Recommended: `"miss"` in production** |
| `failures.onWriteError` | `"throw"` | `"throw"` | Authoritative write/delete failures (L2 in multi-tier, L1 in local-only) **must** throw `CacheStoreError` (`SXC3003`). Silent write success is intentionally disallowed so callers never assume an update or invalidation succeeded when stale data remains |
| `failures.onNotifyError` | `"log"` \| `"throw"` | `"log"` | `"log"` (default): logs `event: "cache.notifyPublishFailed"` without failing an already-committed L2 write, letting `local.defaultTtl` bound eventual convergence; `"throw"`: raises `CacheNotifierError` (`SXC3005`) when strict broadcast failure visibility is required |

:::tip Built-In Multi-Tier Safety Nets

Beyond explicit `failures` settings, multi-tier `Cache` enforces three automatic anti-staleness guards:

1. **Best-effort L1 backfill**: Transient `remote.getTtl()` or `local.set()` failures during L2 → L1 backfill are logged (`cache.l1BackfillFailed`) and never fail a successful L2 read.
2. **Fail-safe invalidation handling**: Malformed, oversized (`> 1,024` keys), or corrupted `CacheInvalidationMessage` payloads — as well as L1 errors while applying an invalidation — automatically fall back to **clearing the current `namespace` in L1** (`cache.invalidationMessageInvalid` / `cache.invalidationFailed`).
3. **Notifier reconnect flush**: When your `CacheNotifier` implements `onReconnect()`, re-establishing a dropped subscription automatically flushes the current `namespace` in L1 (`consistency.onReconnect: "clear-local"`) to wipe any updates missed while disconnected.

:::

## Graceful Shutdown & Resource Ownership (`ownsStore` / `ownsNotifier`)

Production applications frequently share a single `RedisClient` across caching, queues, and rate limiters. To prevent one module's shutdown from tearing down a shared client, `@sunx/cache` enforces explicit resource ownership:

- **Auto-created defaults are owned**: When `local.store` is omitted, the internal `MemoryStore` is always owned and closed by `Cache.close()`.
- **External adapters default to `false`**: External `local.store`, `remote.store`, and `consistency.notifier` instances default to `local.ownsStore: false`, `remote.ownsStore: false`, and `consistency.ownsNotifier: false`. Set `true` only when the adapter is dedicated to that `Cache` instance.
- **Invalid ownership flags fail closed**: Setting `local.ownsStore` without a custom `local.store`, `consistency.ownsNotifier` without `consistency.notifier`, or `remote.ownsStore` when `remote.enabled` is `false` throws `CacheConfigurationError` (`SXC3001`) at creation time.

### Deterministic `close()` Shutdown Order

`Cache` implements `@sunx/core` and TC39 disposal hooks (`onApplicationShutdown()`, `onModuleDestroy()`, `dispose()`, and `[Symbol.asyncDispose]()`), all delegating to idempotent `close()`:

1. Marks the instance closed, bumps `namespace` epoch, and clears `Singleflight` so no in-flight backfill or `getOrSet()` can write back;
2. Unsubscribes `onReconnect` and `notifier.subscribe` listeners;
3. Drains pending operations in the L1 serial write queue (`#localTail`);
4. Closes only owned stores and notifiers (deduplicating if `local.store === remote.store`);
5. Collects any cleanup errors without aborting remaining steps, throwing a single `AggregateError` if any failed.

Inside `@sunx/core`, both normal shutdown (`app.stop()` / `app.close()`) and startup rollbacks on `app.init()` / `app.start()` failure automatically invoke these hooks with zero leaked timers or subscriptions.

## Error Codes (`CACHE_ERROR_CODES`)

`@sunx/cache` owns the stable `SXC3xxx` error code range. Every error inherits from `CacheError`, exposes readonly `code` and underlying `cause`, and **never includes raw business keys in messages or logs**. Always branch on `error.code` or `instanceof`, never on message strings:

| Code | Constant (`CACHE_ERROR_CODES.*`) | Error Class | Extra Properties | Typical Cause |
|---|---|---|---|---|
| `SXC3000` | `CACHE_ERROR_CODES.Cache` | `CacheError` | `cause?` | Operating on a closed `Cache` / `MemoryStore`, or re-entrant `getOrSet()` cycle deadlock |
| `SXC3001` | `CACHE_ERROR_CODES.Configuration` | `CacheConfigurationError` | `cause?` | Invalid options, writing top-level `undefined`, invalid TTL, invalid `mget`/`mset`/`mdel` arguments, or calling `getKeys()` when store lacks `keys()` |
| `SXC3002` | `CACHE_ERROR_CODES.Key` | `CacheKeyError` | — | Empty, non-string, or over-length key/pattern, or `namespace` containing `:`, whitespace, `*`, or `?` |
| `SXC3003` | `CACHE_ERROR_CODES.Store` | `CacheStoreError` | `operation`, `store`, `cause?` | Underlying L1 or L2 store read/write/delete/enum/clear failure (`store` is `"local"` or `"remote"`) |
| `SXC3004` | `CACHE_ERROR_CODES.Serialization` | `CacheSerializationError` | `operation` (`"serialize" \| "deserialize"`), `cause?` | `CacheSerializer.serialize()` threw or returned a non-string, or `deserialize()` failed |
| `SXC3005` | `CACHE_ERROR_CODES.Notifier` | `CacheNotifierError` | `operation` (`"subscribe" \| "publish" \| "unsubscribe" \| "reconnect"`), `cause?` | Notifier subscribe/reconnect registration failure, or publish failure under `failures.onNotifyError: "throw"` |

### Branching on Stable Error Codes

```ts
import {
  CACHE_ERROR_CODES,
  CacheError,
  CacheStoreError,
  CacheSerializationError,
} from "@sunx/cache";

try {
  await cache.set("session:42", payload, { ttl: 60_000 });
} catch (error) {
  if (error instanceof CacheStoreError) {
    logger.error("Cache store unavailable", error.cause, {
      code: error.code,       // "SXC3003"
      store: error.store,     // "local" | "remote"
      operation: error.operation,
    });
  } else if (error instanceof CacheSerializationError) {
    logger.error("Invalid cache payload", error.cause, {
      code: error.code,       // "SXC3004"
      phase: error.operation, // "serialize" | "deserialize"
    });
  } else if (error instanceof CacheError && error.code === CACHE_ERROR_CODES.Key) {
    // Caller-provided key format is invalid ("SXC3002")
    throw new BadRequestError("Invalid cache key");
  } else {
    throw error;
  }
}
```

## Next Steps

- [Custom Caches in Practice](./custom-cache) — Build multi-token named caches, persistent SQLite local caches, typed penetration-safe caches, and O(1) tag invalidation.
- [Custom Drivers & Contracts](./custom-extensions) — Build production Redis `CacheStore` and `CacheNotifier` adapters, a compressing `CacheSerializer`, custom `CacheObserver` hooks, and verify them with `@sunx/cache/testing`.
- [Back to Architecture & Quick Start](./) — Review core APIs, single-tier setup, and `MemoryStore` tuning.
