# Custom Caches in Practice

Most production backend services quickly outgrow a single global default cache:

- **Multiple independent cache instances**: Product pages benefit from **L1 + L2 multi-level caching (5-minute TTL)**, user sessions require **L2-only remote caching (7-day TTL, never held in local heap)**, and feature flags want **L1-only local memory caching (zero network RTT)**.
- **Replacing the default memory store**: Swap `MemoryStore` with a disk-backed store (such as Bun's native `bun:sqlite`) so hot entries survive process restarts.
- **Typed domain cache wrappers**: Centralize key naming conventions, cache-penetration protection (negative caching), and O(1) tag-based invalidation inside injectable domain classes instead of scattering raw string keys across services.

This chapter walks through **4 complete, runnable demos** built directly on `@sunxjs/cache` and `@sunxjs/core`.

:::tip Building a remote Redis adapter, Pub/Sub notifier, or custom serializer?

If you need low-level pluggable contracts (`RedisCacheStore` on `Bun.RedisClient`, `RedisPubSubCacheNotifier`, `CompressedJsonSerializer`, `CacheObserver`) and the official contract test suite, continue to [Custom Drivers & Contracts](./custom-extensions).

:::

---

## 1. Custom Named Multi-Instance Caches (Custom DI Tokens)

`CacheModule.forRoot()` registers a single global `Cache` class token. When an application needs **several caches with distinct topologies, namespaces, or TTL defaults**, combine `@sunxjs/core`'s `createToken<Cache>()` with `createCache()` inside a shared module.

Because `Cache` implements `onApplicationShutdown()`, `onModuleDestroy()`, and `dispose()`, every instance created via `useFactory` is **automatically closed in reverse dependency order** during `app.close()` or startup rollback.

### Complete Example: `CacheInfraModule` with 3 Specialized Caches

```ts
import {
  createApp,
  createToken,
  defineModule,
  Injectable,
  LOGGER,
  type Logger,
} from "@sunxjs/core";
import { Cache, createCache, MemoryStore, type CacheStore } from "@sunxjs/cache";

// 1. Define strongly typed domain cache tokens
export const PRODUCT_CACHE = createToken<Cache>("cache:product");
export const SESSION_CACHE = createToken<Cache>("cache:session");
export const CONFIG_CACHE = createToken<Cache>("cache:config");

// Shared L2 remote store (swap for RedisCacheStore in production)
export const SHARED_REMOTE_STORE = createToken<CacheStore>("cache:shared-remote-store");

// 2. Assemble multiple specialized cache instances in one module
export const CacheInfraModule = defineModule({
  name: "CacheInfraModule",
  providers: [
    {
      provide: SHARED_REMOTE_STORE,
      useFactory: () => new MemoryStore({ maxEntries: 100_000 }),
    },

    // ① Product cache: L1 + L2 multi-level (read-heavy catalog traffic)
    {
      provide: PRODUCT_CACHE,
      inject: [SHARED_REMOTE_STORE, LOGGER],
      useFactory: (remoteStore: CacheStore, logger: Logger) =>
        createCache({
          namespace: "product",
          defaultTtl: 5 * 60_000, // 5 min in L2
          local: {
            maxEntries: 5_000,
            defaultTtl: 30_000, // 30s local L1 cap
          },
          remote: {
            store: remoteStore,
            ownsStore: false, // Shared L2 — never closed by a single Cache instance
          },
          logger,
        }),
    },

    // ② Session cache: L2-only (L1 disabled so logout takes effect immediately across nodes)
    {
      provide: SESSION_CACHE,
      inject: [SHARED_REMOTE_STORE, LOGGER],
      useFactory: (remoteStore: CacheStore, logger: Logger) =>
        createCache({
          namespace: "session",
          defaultTtl: 7 * 24 * 3_600_000, // 7 days
          local: { enabled: false },
          remote: {
            store: remoteStore,
            ownsStore: false,
          },
          logger,
        }),
    },

    // ③ Local config cache: L1-only in-process memory (zero network RTT)
    {
      provide: CONFIG_CACHE,
      inject: [LOGGER],
      useFactory: (logger: Logger) =>
        createCache({
          namespace: "config",
          defaultTtl: 15_000,
          local: { maxEntries: 500, sweepIntervalMs: 30_000 },
          logger,
        }),
    },
  ],
  exports: [PRODUCT_CACHE, SESSION_CACHE, CONFIG_CACHE],
});

// 3. Inject only the specific caches each service needs
@Injectable(PRODUCT_CACHE, SESSION_CACHE, CONFIG_CACHE)
class CheckoutService {
  constructor(
    private readonly productCache: Cache,
    private readonly sessionCache: Cache,
    private readonly configCache: Cache,
  ) {}

  async canCheckout(sessionId: string, sku: string) {
    const [session, product, maintenanceMode] = await Promise.all([
      this.sessionCache.get<{ userId: string }>(sessionId),
      this.productCache.getOrSet(sku, async () => ({ sku, price: 9900 })),
      this.configCache.getOrSet("maintenance", () => false),
    ]);
    return {
      allowed: Boolean(session) && !maintenanceMode,
      userId: session?.userId,
      price: product.price,
    };
  }
}

const CheckoutModule = defineModule({
  name: "CheckoutModule",
  imports: [CacheInfraModule],
  providers: [CheckoutService],
  exports: [CheckoutService],
});

const app = createApp(
  defineModule({
    name: "Root",
    imports: [CacheInfraModule, CheckoutModule],
  }),
);

await app.init();
await app.start();

// Keys are strictly isolated by namespace even on the same shared L2 backend
await app.get(SESSION_CACHE).set("sess-1", { userId: "u-42" });
console.log(await app.get(CheckoutService).canCheckout("sess-1", "sku-pro"));
// => { allowed: true, userId: "u-42", price: 9900 }

await app.close(); // Gracefully disposes all 3 custom Cache instances and the shared store
```

:::info Ownership & Namespace Isolation Rules

- When multiple custom `Cache` instances share one remote `CacheStore` (such as a single `RedisClient`), assign a **distinct `namespace`** to each instance and keep `remote.ownsStore: false` (the default) so the outer owner closes the underlying connection once.
- Calling `clear()` on `PRODUCT_CACHE` only removes `product:*` and **never touches `session:*`**.

:::

---

## 2. Custom Persistent Local Cache (`SqliteCacheStore`)

The default `MemoryStore` lives purely in RAM and resets on restart. Using Bun's built-in `bun:sqlite`, you can build a **zero-dependency, restart-persistent `SqliteCacheStore`** with exact TTL and Glob pattern support in under 100 lines:

- **Standalone persistent cache**: pass directly to `local: { store: sqliteStore, ownsStore: true }`.
- **Custom disk-backed L1**: pair with remote Redis (`SQLite L1 + Redis L2`) for large, expensive-to-recompute payloads (e.g., AI inference results or compiled assets).

### Complete Example: `SqliteCacheStore` on `bun:sqlite`

```ts
import { Database } from "bun:sqlite";
import {
  createCache,
  type CacheStore,
  type CacheStoreSetEntry,
  type CacheStoreSetOptions,
  type CacheStoreValueWithTtl,
} from "@sunxjs/cache";

/** Convert Sunx Glob (* and ?) into an exact Unicode RegExp */
function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "*") out += "[\\s\\S]*";
    else if (ch === "?") out += "[\\s\\S]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`, "u");
}

export class SqliteCacheStore implements CacheStore {
  readonly #db: Database;
  #closed = false;

  constructor(filename = ":memory:") {
    this.#db = new Database(filename, { create: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS sunx_cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.#db.run("CREATE INDEX IF NOT EXISTS idx_sunx_cache_exp ON sunx_cache(expires_at)");
  }

  #readLiveRow(key: string): { value: string; expires_at: number } | undefined {
    const row = this.#db
      .query<{ value: string; expires_at: number }, [string]>(
        "SELECT value, expires_at FROM sunx_cache WHERE key = ?",
      )
      .get(key);
    if (!row) return undefined;
    if (row.expires_at > 0 && row.expires_at <= Date.now()) {
      this.#db.run("DELETE FROM sunx_cache WHERE key = ?", [key]);
      return undefined;
    }
    return row;
  }

  async get(key: string): Promise<string | undefined> {
    return this.#readLiveRow(key)?.value;
  }

  async getWithTtl(key: string): Promise<CacheStoreValueWithTtl | undefined> {
    const row = this.#readLiveRow(key);
    if (!row) return undefined;
    if (row.expires_at === 0) return { value: row.value, ttl: -1 };
    const remaining = row.expires_at - Date.now();
    return remaining > 0 ? { value: row.value, ttl: remaining } : undefined;
  }

  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> {
    const ttl = options?.ttl ?? 0;
    const expiresAt = ttl > 0 ? Date.now() + Math.ceil(ttl) : 0;
    this.#db.run(
      "INSERT OR REPLACE INTO sunx_cache (key, value, expires_at) VALUES (?, ?, ?)",
      [key, value, expiresAt],
    );
  }

  async mset(entries: readonly CacheStoreSetEntry[]): Promise<void> {
    const now = Date.now();
    const stmt = this.#db.prepare(
      "INSERT OR REPLACE INTO sunx_cache (key, value, expires_at) VALUES (?, ?, ?)",
    );
    const tx = this.#db.transaction((items: readonly CacheStoreSetEntry[]) => {
      for (const entry of items) {
        const ttl = entry.ttl ?? 0;
        stmt.run(entry.key, entry.value, ttl > 0 ? now + Math.ceil(ttl) : 0);
      }
    });
    tx(entries);
  }

  async del(key: string): Promise<boolean> {
    const live = this.#readLiveRow(key);
    if (!live) return false;
    this.#db.run("DELETE FROM sunx_cache WHERE key = ?", [key]);
    return true;
  }

  async has(key: string): Promise<boolean> {
    return this.#readLiveRow(key) !== undefined;
  }

  async getTtl(key: string): Promise<number> {
    const row = this.#readLiveRow(key);
    if (!row) return 0;
    if (row.expires_at === 0) return -1;
    return Math.max(0, row.expires_at - Date.now());
  }

  async keys(pattern: string): Promise<string[]> {
    const now = Date.now();
    this.#db.run("DELETE FROM sunx_cache WHERE expires_at > 0 AND expires_at <= ?", [now]);
    const re = globToRegExp(pattern);
    const rows = this.#db.query<{ key: string }, []>("SELECT key FROM sunx_cache").all();
    return rows.map((r) => r.key).filter((k) => re.test(k));
  }

  async delByPattern(pattern: string): Promise<number> {
    const matched = await this.keys(pattern);
    if (matched.length === 0) return 0;
    const delStmt = this.#db.prepare("DELETE FROM sunx_cache WHERE key = ?");
    const tx = this.#db.transaction((ks: readonly string[]) => {
      for (const k of ks) delStmt.run(k);
    });
    tx(matched);
    return matched.length;
  }

  async clear(): Promise<void> {
    this.#db.run("DELETE FROM sunx_cache");
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}

// Mount directly as a persistent local cache (survives restarts via ./data/local-cache.sqlite)
await using cache = await createCache({
  namespace: "catalog",
  defaultTtl: 10 * 60_000,
  local: {
    store: new SqliteCacheStore("./data/local-cache.sqlite"),
    ownsStore: true, // Cache.close() automatically closes the SQLite handle
  },
});

await cache.set("sku:1001", { title: "Sunx T-Shirt", price: 12900 });
console.log(await cache.get("sku:1001"));
```

:::tip Verify your custom store with one line

Pass `new SqliteCacheStore(":memory:")` to `verifyCacheStoreContract(store, { close: true })` from `@sunxjs/cache/testing` to verify reads, writes, TTL expiration, `-1`/`0` semantics, Glob deletion, `keys()`, and idempotent `close()`.

:::

---

## 3. Custom Typed Domain Cache Wrapper (With Negative Caching)

Scattering raw calls like ``cache.get<User>(`user:${id}`)`` across a codebase leads to three recurring bugs:

1. **Key drift**: reading `"user:1"` while invalidating `"users:1"`.
2. **Cache penetration**: probing non-existent IDs repeatedly hits your database because `@sunxjs/cache` intentionally skips caching `undefined` factory results.
3. **Weak type safety**: nothing enforces that reads and writes share the same value shape.

Wrap `Cache` inside a reusable strongly typed base class to solve all three cleanly:

### Complete Example: `TypedCache<T>` with Short-TTL Penetration Guard

```ts
import { Cache } from "@sunxjs/cache";

const NEGATIVE_SENTINEL = { __sunxNullCache: true } as const;
type CachedBox<T> = T | typeof NEGATIVE_SENTINEL;

function isNegativeSentinel(value: unknown): value is typeof NEGATIVE_SENTINEL {
  return (
    typeof value === "object" &&
    value !== null &&
    "__sunxNullCache" in value &&
    (value as { __sunxNullCache?: unknown }).__sunxNullCache === true
  );
}

export interface TypedCacheOptions {
  /** Key prefix (e.g. "user"), formatted as "user:<id>" */
  readonly prefix: string;
  /** Default TTL (ms) for found entities */
  readonly ttlMs: number;
  /** Short TTL (ms) for missing-key sentinels; default 10s, 0 disables negative caching */
  readonly negativeTtlMs?: number;
}

/**
 * Strongly typed domain cache with consistent key prefixes and cache-penetration defense.
 */
export class TypedCache<T> {
  readonly #cache: Cache;
  readonly #prefix: string;
  readonly #ttlMs: number;
  readonly #negativeTtlMs: number;

  constructor(cache: Cache, options: TypedCacheOptions) {
    this.#cache = cache;
    this.#prefix = options.prefix;
    this.#ttlMs = options.ttlMs;
    this.#negativeTtlMs = options.negativeTtlMs ?? 10_000;
  }

  #key(id: string): string {
    return `${this.#prefix}:${id}`;
  }

  async getOrLoad(id: string, loader: (id: string) => Promise<T | undefined>): Promise<T | undefined> {
    const physicalKey = this.#key(id);

    const cached = await this.#cache.get<CachedBox<T>>(physicalKey);
    if (cached !== undefined) {
      return isNegativeSentinel(cached) ? undefined : cached;
    }

    let loadedMissing = false;
    const result = await this.#cache.getOrSet<CachedBox<T> | undefined>(
      physicalKey,
      async () => {
        const entity = await loader(id);
        if (entity === undefined) {
          loadedMissing = true;
          return this.#negativeTtlMs > 0 ? NEGATIVE_SENTINEL : undefined;
        }
        return entity;
      },
      { ttl: this.#ttlMs },
    );

    if (loadedMissing && this.#negativeTtlMs > 0 && this.#negativeTtlMs < this.#ttlMs) {
      await this.#cache.set(physicalKey, NEGATIVE_SENTINEL, { ttl: this.#negativeTtlMs });
    }

    if (result === undefined || isNegativeSentinel(result)) return undefined;
    return result;
  }

  async set(id: string, value: T, ttlMs = this.#ttlMs): Promise<void> {
    await this.#cache.set(this.#key(id), value, { ttl: ttlMs });
  }

  async invalidate(id: string): Promise<boolean> {
    return await this.#cache.del(this.#key(id));
  }

  async invalidateAll(): Promise<number> {
    return await this.#cache.delByPattern(`${this.#prefix}:*`);
  }
}
```

Register your domain cache as a regular `@Injectable()` provider:

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import { Cache, CacheModule } from "@sunxjs/cache";

interface UserProfile {
  readonly id: string;
  readonly nickname: string;
}

@Injectable(Cache)
export class UserProfileCache extends TypedCache<UserProfile> {
  constructor(cache: Cache) {
    super(cache, {
      prefix: "user-profile",
      ttlMs: 5 * 60_000,
      negativeTtlMs: 10_000, // Cache missing user lookups for 10s to shield the DB
    });
  }
}

const cacheModule = CacheModule.forRoot({ namespace: "app" });

export const UsersCacheModule = defineModule({
  name: "UsersCacheModule",
  imports: [cacheModule],
  providers: [UserProfileCache],
  exports: [UserProfileCache],
});
```

---

## 4. Custom Tag-Based Invalidation Cache (`TaggedCache`)

When one record needs to be invalidated across **multiple business dimensions** (e.g., invalidating every SKU belonging to a category or merchant without scanning all keys), build an **O(1) Tag Generation Cache** on top of `Cache`:

- Each tag stores a monotonic version counter (`__tag_ver:merchant:m-9 -> 2`).
- Cache keys embed the current version numbers of all associated tags.
- Invalidating a tag simply increments its counter in **O(1) time**—older entries immediately become unreachable and expire via TTL.

### Complete Example: `TaggedCache`

```ts
import { Cache, createCache } from "@sunxjs/cache";

export class TaggedCache {
  readonly #cache: Cache;

  constructor(cache: Cache) {
    this.#cache = cache;
  }

  #tagVersionKey(tag: string): string {
    return `__tag_ver:${tag}`;
  }

  async #buildTaggedKey(key: string, tags: readonly string[]): Promise<string> {
    if (tags.length === 0) return key;
    const sorted = [...new Set(tags)].sort();
    const versionKeys = sorted.map((t) => this.#tagVersionKey(t));
    const versionMap = await this.#cache.mget<number>(versionKeys);
    const stamp = sorted
      .map((tag, i) => `${tag}=${versionMap.get(versionKeys[i]!) ?? 1}`)
      .join(",");
    return `${key}|tags:${stamp}`;
  }

  async getOrSet<T>(
    key: string,
    tags: readonly string[],
    factory: () => T | Promise<T>,
    options?: { ttl?: number },
  ): Promise<T> {
    const taggedKey = await this.#buildTaggedKey(key, tags);
    return await this.#cache.getOrSet(taggedKey, factory, options);
  }

  /** O(1) logical invalidation of all entries associated with `tag` */
  async invalidateTag(tag: string): Promise<number> {
    const verKey = this.#tagVersionKey(tag);
    const current = (await this.#cache.get<number>(verKey)) ?? 1;
    const next = current + 1;
    await this.#cache.set(verKey, next, { ttl: 0 });
    return next;
  }
}

// Runnable verification
await using cache = await createCache({ namespace: "mall", defaultTtl: 60_000 });
const tagged = new TaggedCache(cache);

let dbHits = 0;
const loadSku = () =>
  tagged.getOrSet(
    "sku:book-42",
    ["category:books", "merchant:m-9"],
    async () => ({ id: "book-42", version: ++dbHits }),
    { ttl: 60_000 },
  );

console.log(await loadSku()); // { id: "book-42", version: 1 }
console.log(await loadSku()); // { id: "book-42", version: 1 } (cache hit)

// Merchant m-9 updates prices — O(1) tag bump invalidates all linked entries
await tagged.invalidateTag("merchant:m-9");

console.log(await loadSku()); // { id: "book-42", version: 2 } (fresh reload)
```

:::warning Always assign finite TTLs to tagged entries

Because `invalidateTag()` performs O(1) logical invalidation, superseded entries remain in the store until they expire or get evicted by LRU. Always set a bounded `ttl` on tagged items (avoid `ttl: 0`).

:::

---

## Decision Guide: Picking the Right Custom Cache Pattern

| Requirement | Recommended Pattern | Where to Look |
|---|---|---|
| Multiple independent caches in one app (different TTL / topology / namespace) | `createToken<Cache>()` + `createCache()` multi-instance module | Section 1 above |
| Restart-persistent local cache or disk-backed L1 | Custom `CacheStore` (`SqliteCacheStore`) passed to `local.store` | Section 2 above |
| Consistent key prefixes, strong types & penetration defense | `TypedCache<T>` wrapper class registered in DI | Section 3 above |
| O(1) multi-dimensional invalidation by category / tenant / merchant | `TaggedCache` version-generation wrapper | Section 4 above |
| Redis / Valkey / Memcached L2, Pub/Sub invalidation, compression codecs | Implement `CacheStore` / `CacheNotifier` / `CacheSerializer` + contract suite | [Custom Drivers & Contracts](./custom-extensions) |

## Next Steps

- [Custom Drivers & Contracts](./custom-extensions) — Build production `RedisCacheStore`, `RedisPubSubCacheNotifier`, `CompressedJsonSerializer`, and verify them with `@sunxjs/cache/testing`.
- [Multi-Tier & Production](./multi-tier) — Dive deep into L1 + L2 consistency, epoch tokens, Singleflight, and failure policies.
