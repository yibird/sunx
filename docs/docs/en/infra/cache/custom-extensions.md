# Custom Drivers & Contracts

`@sunx/cache` keeps zero third-party runtime dependencies by organizing every integration boundary around four minimal, orthogonal contracts:

1. **`CacheStore`** — Pluggable L1/L2 storage driver (Redis, Valkey, SQLite, Memcached, etc.).
2. **`CacheNotifier`** — Cross-instance L1 invalidation broadcaster (Redis Pub/Sub, NATS, Kafka, etc.).
3. **`CacheSerializer`** — Custom payload encoder/decoder (compressed JSON, SuperJSON, MessagePack, etc.).
4. **`CacheObserver`** — Low-cardinality, zero-key-leakage operation hooks for metrics and slow logs.

Paired with the framework-agnostic verification suite exported from `@sunx/cache/testing`, you can build and validate custom production adapters in minutes.

---

## 1. `CacheStore` — Custom Storage Driver

Both L1 and L2 backends implement the same `CacheStore` interface. `Cache` handles `namespace:` prefixing and value serialization centrally, so a `CacheStore` always receives **physical keys / physical patterns** and **raw serialized strings**.

### Required vs. Optional Fast-Path Methods

| Method | Requirement | Semantics & Fallback When Omitted |
|---|---|---|
| `get(key)` | **Required** | Returns the serialized string for a physical key, or `undefined` if missing/expired |
| `set(key, value, options?)` | **Required** | Stores a physical key and serialized string; `options?.ttl === 0` or omitted means never expire |
| `del(key)` | **Required** | Deletes a physical key; returns `true` if it existed and was live before deletion, otherwise `false` |
| `has(key)` | **Required** | Returns whether a physical key exists and is not expired |
| `getTtl(key)` | **Required** | Returns remaining TTL in ms: `> 0` remaining, `0` missing/expired, `-1` no expiry |
| `delByPattern(pattern)` | **Required** | Deletes physical keys matching Glob pattern (`*`, `?`) and returns the number of live entries deleted |
| `clear()` | **Required** | Clears all entries in the store (when `namespace` is non-empty, `Cache` calls `delByPattern("${namespace}:*")` instead) |
| `getWithTtl?(key)` | Optional fast-path | Reads `{ value, ttl }` in a single call; multi-tier L2 hits prefer this to eliminate separate `get` + `getTtl` round-trips |
| `mget?(keys)` | Optional fast-path | Batch-reads physical keys, returning an equal-length array (`undefined` for misses); falls back to concurrent `get()` calls |
| `mset?(entries)` | Optional fast-path | Batch-writes `CacheStoreSetEntry[]`; falls back to sequential/concurrent `set()` calls |
| `mdel?(keys)` | Optional fast-path | Batch-deletes physical keys and returns live count removed; falls back to per-key `del()` calls |
| `keys?(pattern)` | Optional capability | Lists live physical keys matching a Glob pattern; omitting causes `Cache.getKeys()` / `getKeysByPattern()` to throw `CacheConfigurationError` (`SXC3001`) |
| `close?()` | Optional lifecycle | Releases timers or owned connections; invoked by `Cache.close()` only when `ownsStore: true` |

### Exact TTL Semantics

Custom `CacheStore` adapters must adhere strictly to these TTL conventions (all checked by `verifyCacheStoreContract()`):

| Direction | Value | Meaning |
|---|---|---|
| **Write** (`set` / `mset`) | `ttl > 0` | Expire after `ttl` milliseconds |
| **Write** (`set` / `mset`) | `ttl === 0` (or omitted in `mset`) | **Never expire** (persist without TTL) |
| **Read** (`getTtl`) | `> 0` | Remaining TTL in milliseconds |
| **Read** (`getTtl`) | `0` | Key is **missing or expired** |
| **Read** (`getTtl`) | `-1` | Key exists with **no expiry** |
| **Read** (`getWithTtl`) | `undefined` | Key is missing or expired |
| **Read** (`getWithTtl`) | `{ value, ttl }` | `ttl > 0` remaining ms, `-1` no expiry, `0` expired / skip L1 backfill |

:::warning Never Use Redis `KEYS` in Production Stores

When implementing `delByPattern()` and optional `keys()` on Redis or Valkey, **always** iterate incrementally with `SCAN cursor MATCH pattern COUNT 200` paired with chunked `UNLINK` — **never** call `KEYS`, which blocks the Redis event loop.

:::

### Complete Runnable Demo: `RedisCacheStore` on Native `Bun.RedisClient`

This production-ready implementation uses Bun's native `RedisClient` and implements every required method, all optional fast paths (`getWithTtl`, `mget`, `mset`, `mdel`, `keys`), and `ownsClient` lifecycle safety:

```ts
import { RedisClient } from "bun";
import type {
  CacheStore,
  CacheStoreSetEntry,
  CacheStoreSetOptions,
  CacheStoreValueWithTtl,
} from "@sunx/cache";

export interface RedisCacheStoreOptions {
  /** Shared or dedicated Bun.RedisClient instance */
  readonly client: RedisClient;
  /** Whether store.close() closes the underlying RedisClient; default false for shared clients */
  readonly ownsClient?: boolean;
  /** Hint passed to SCAN COUNT per iteration; default 200 */
  readonly scanCount?: number;
}

export class RedisCacheStore implements CacheStore {
  readonly #client: RedisClient;
  readonly #ownsClient: boolean;
  readonly #scanCount: string;
  #closed = false;

  constructor(options: RedisCacheStoreOptions) {
    this.#client = options.client;
    this.#ownsClient = options.ownsClient ?? false;
    this.#scanCount = String(options.scanCount ?? 200);
  }

  async get(key: string): Promise<string | undefined> {
    const value = await this.#client.get(key);
    return value === null ? undefined : value;
  }

  /** Optional fast-path: pipelines GET + PTTL concurrently to cut L2 backfill latency */
  async getWithTtl(key: string): Promise<CacheStoreValueWithTtl | undefined> {
    const [raw, pttl] = await Promise.all([
      this.#client.get(key),
      this.#client.send("PTTL", [key]) as Promise<number>,
    ]);
    if (raw === null || pttl === -2) return undefined;
    if (pttl === -1) return { value: raw, ttl: -1 };
    return { value: raw, ttl: pttl > 0 ? pttl : 0 };
  }

  async mget(keys: readonly string[]): Promise<(string | undefined)[]> {
    if (keys.length === 0) return [];
    const values = (await this.#client.send("MGET", [...keys])) as (string | null)[];
    return values.map((v) => (v === null ? undefined : v));
  }

  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> {
    const ttl = options?.ttl ?? 0;
    if (ttl > 0) {
      await this.#client.send("SET", [key, value, "PX", String(Math.ceil(ttl))]);
    } else {
      await this.#client.send("SET", [key, value]);
    }
  }

  async mset(entries: readonly CacheStoreSetEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // Batch persistent entries into a single MSET; pipeline expiring SET PX commands concurrently
    const persistent: string[] = [];
    const expiring: CacheStoreSetEntry[] = [];
    for (const entry of entries) {
      if ((entry.ttl ?? 0) > 0) {
        expiring.push(entry);
      } else {
        persistent.push(entry.key, entry.value);
      }
    }
    const tasks: Promise<unknown>[] = [];
    if (persistent.length > 0) {
      tasks.push(this.#client.send("MSET", persistent));
    }
    for (const entry of expiring) {
      tasks.push(this.#client.send("SET", [entry.key, entry.value, "PX", String(Math.ceil(entry.ttl!))]));
    }
    await Promise.all(tasks);
  }

  async del(key: string): Promise<boolean> {
    const removed = (await this.#client.send("UNLINK", [key])) as number;
    return removed > 0;
  }

  async mdel(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    return (await this.#client.send("UNLINK", [...keys])) as number;
  }

  async has(key: string): Promise<boolean> {
    return ((await this.#client.send("EXISTS", [key])) as number) > 0;
  }

  async getTtl(key: string): Promise<number> {
    const pttl = (await this.#client.send("PTTL", [key])) as number;
    // Redis PTTL: -2 missing, -1 no expiry, >= 0 remaining milliseconds
    if (pttl === -2) return 0;
    if (pttl === -1) return -1;
    return pttl > 0 ? pttl : 0;
  }

  /** Safe SCAN traversal (never KEYS); deduplicates with a Set since SCAN may repeat keys */
  async keys(pattern: string): Promise<string[]> {
    const found = new Set<string>();
    let cursor = "0";
    do {
      const [next, batch] = (await this.#client.send("SCAN", [
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        this.#scanCount,
      ])) as [string, string[]];
      cursor = next;
      for (const item of batch) found.add(item);
    } while (cursor !== "0");
    return [...found];
  }

  async delByPattern(pattern: string): Promise<number> {
    const matched = await this.keys(pattern);
    if (matched.length === 0) return 0;
    let deleted = 0;
    for (let i = 0; i < matched.length; i += 500) {
      deleted += await this.mdel(matched.slice(i, i + 500));
    }
    return deleted;
  }

  async clear(): Promise<void> {
    await this.#client.send("FLUSHDB", []);
  }

  /** Only closes the underlying client when ownsClient: true */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsClient) {
      this.#client.close();
    }
  }
}
```

---

## 2. `CacheNotifier` — Cross-Instance Invalidation Broadcaster

In multi-replica L1 + L2 deployments, `CacheNotifier` broadcasts lightweight invalidation events to sibling nodes whenever any replica mutates cache state.

### Protocol v1 Message Schema (`CacheInvalidationMessage`)

```ts
export interface CacheInvalidationMessage {
  readonly version: 1;                 // Protocol version 1
  readonly id: string;                 // Unique message UUID
  readonly namespace: string;          // Sender namespace; receivers ignore unrelated namespaces
  readonly origin: string;             // Sender node ID; receivers skip their own origin
  readonly keys?: readonly string[];   // Logical keys (max 1,024 per message; auto-chunked by Cache)
  readonly pattern?: string;           // Logical Glob pattern (emitted by delByPattern)
  readonly clear?: boolean;            // Always true (emitted by clear)
  readonly createdAt: number;          // Unix epoch timestamp in ms
}
```

Key protocol guarantees enforced automatically by `Cache`:

- **Strict mutual exclusion**: Exactly one of `keys`, `pattern`, or `clear` must be present. Any malformed or corrupted message triggers a fail-safe flush of the current `namespace` in L1 so nodes never serve stale data.
- **Logical keys on the wire**: `keys` and `pattern` carry unprefixed logical values; each receiver prepends its own `namespace` locally.
- **Automatic L1 flush on reconnect (`onReconnect`)**: Pub/Sub links can drop messages during transient disconnects. Implementing optional `onReconnect(handler)` lets `Cache` clear the current `namespace` in L1 as soon as the subscription reconnects.

### Complete Runnable Demo: `RedisPubSubCacheNotifier`

Redis Pub/Sub requires a **dedicated subscriber connection** (once subscribed, a connection cannot issue regular KV commands), so pass separate `pub` and `sub` `RedisClient` instances:

```ts
import { RedisClient } from "bun";
import {
  CacheModule,
  type CacheInvalidationMessage,
  type CacheNotifier,
} from "@sunx/cache";
import { RedisCacheStore } from "./redis-cache-store";

export interface RedisPubSubNotifierOptions {
  /** Client used for PUBLISH (can be shared with regular KV commands) */
  readonly pub: RedisClient;
  /** Dedicated client used exclusively for SUBSCRIBE */
  readonly sub: RedisClient;
  /** Pub/Sub channel name; default "sunx:cache:invalidation" */
  readonly channel?: string;
  /** Whether close() closes pub/sub clients; default false */
  readonly ownsClients?: boolean;
}

export class RedisPubSubCacheNotifier implements CacheNotifier {
  readonly #pub: RedisClient;
  readonly #sub: RedisClient;
  readonly #channel: string;
  readonly #ownsClients: boolean;
  readonly #handlers = new Set<(message: CacheInvalidationMessage) => void | Promise<void>>();
  readonly #reconnectHandlers = new Set<() => void | Promise<void>>();
  #subscribed = false;
  #hasConnectedOnce = false;
  #closed = false;

  constructor(options: RedisPubSubNotifierOptions) {
    this.#pub = options.pub;
    this.#sub = options.sub;
    this.#channel = options.channel ?? "sunx:cache:invalidation";
    this.#ownsClients = options.ownsClients ?? false;

    // Skip initial connect; fire onReconnect handlers on every subsequent reconnect
    const prevOnConnect = this.#sub.onconnect;
    this.#sub.onconnect = () => {
      prevOnConnect?.();
      if (this.#hasConnectedOnce) {
        this.emitReconnect();
      } else {
        this.#hasConnectedOnce = true;
      }
    };
  }

  async publish(message: CacheInvalidationMessage): Promise<void> {
    await this.#pub.publish(this.#channel, JSON.stringify(message));
  }

  async subscribe(
    handler: (message: CacheInvalidationMessage) => void | Promise<void>,
  ): Promise<() => Promise<void>> {
    this.#handlers.add(handler);
    if (!this.#subscribed) {
      await this.#sub.subscribe(this.#channel, (raw) => {
        let parsed: CacheInvalidationMessage;
        try {
          parsed = JSON.parse(raw) as CacheInvalidationMessage;
        } catch {
          // Pass invalid payload through so Cache triggers its fail-safe L1 clear
          parsed = raw as unknown as CacheInvalidationMessage;
        }
        for (const listener of this.#handlers) {
          void Promise.resolve(listener(parsed)).catch(() => undefined);
        }
      });
      this.#subscribed = true;
    }

    return async () => {
      this.#handlers.delete(handler);
      if (this.#handlers.size === 0 && this.#subscribed) {
        this.#subscribed = false;
        await this.#sub.unsubscribe(this.#channel);
      }
    };
  }

  /** Registers a reconnect callback and returns an unsubscribe function */
  onReconnect(handler: () => void | Promise<void>): () => void {
    this.#reconnectHandlers.add(handler);
    return () => {
      this.#reconnectHandlers.delete(handler);
    };
  }

  /** Emits reconnect notifications (invoked by connection listener or contract tests) */
  emitReconnect(): void {
    for (const handler of this.#reconnectHandlers) {
      void Promise.resolve(handler()).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#handlers.clear();
    this.#reconnectHandlers.clear();
    if (this.#subscribed) {
      this.#subscribed = false;
      try {
        await this.#sub.unsubscribe(this.#channel);
      } catch {
        // Ignore unsubscribe failures during shutdown
      }
    }
    if (this.#ownsClients) {
      this.#sub.close();
      if (this.#pub !== this.#sub) this.#pub.close();
    }
  }
}

// Complete multi-tier assembly
const redis = new RedisClient(process.env.REDIS_URL!);
const subRedis = new RedisClient(process.env.REDIS_URL!);

export const cacheModule = CacheModule.forRoot({
  namespace: "catalog",
  defaultTtl: 5 * 60_000,
  local: { maxEntries: 50_000, defaultTtl: 30_000 },
  remote: {
    store: new RedisCacheStore({ client: redis, ownsClient: false }),
    ownsStore: false,
  },
  consistency: {
    notifier: new RedisPubSubCacheNotifier({ pub: redis, sub: subRedis }),
    ownsNotifier: false,
  },
  failures: {
    onReadError: "miss",
    onNotifyError: "log",
  },
});
```

---

## 3. `CacheSerializer` — Custom Serializer

The built-in `JsonCacheSerializer` uses native `JSON.stringify` / `JSON.parse` with zero overhead, ideal for plain JSON DTOs. Replace it via `CacheOptions.serializer` when you need:

- **Rich JavaScript types**: Standard JSON turns `Date` into strings and rejects `BigInt`, `Map`, and `Set` (throwing `CacheSerializationError` `SXC3004`). Wrap SuperJSON or a custom tagged replacer/reviver to round-trip rich types faithfully.
- **Payload compression**: For large documents, configuration trees, or rendered snapshots, automatically Gzip values above a byte threshold to reduce Redis memory and network bandwidth.

`CacheSerializer` accepts both **sync** and **async** methods. Synchronous `deserialize()` implementations are unwrapped synchronously on the hot path with zero extra Promise allocation.

### Complete Runnable Demo: `CompressedJsonSerializer` (`Bun.gzipSync` Threshold Compression)

```ts
import { createCache, type CacheSerializer } from "@sunx/cache";

const RAW_PREFIX = "raw:";
const GZIP_PREFIX = "gz:";

export interface CompressedJsonSerializerOptions {
  /** UTF-8 byte size threshold before applying Gzip compression; default 1,024 bytes */
  readonly thresholdBytes?: number;
}

export class CompressedJsonSerializer implements CacheSerializer {
  readonly #thresholdBytes: number;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();

  constructor(options: CompressedJsonSerializerOptions = {}) {
    this.#thresholdBytes = options.thresholdBytes ?? 1_024;
  }

  serialize(value: unknown): string {
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      throw new TypeError("Value cannot be represented as JSON.");
    }

    const rawBytes = this.#encoder.encode(json);
    if (rawBytes.byteLength < this.#thresholdBytes) {
      return `${RAW_PREFIX}${json}`;
    }

    const compressed = Bun.gzipSync(rawBytes);
    // Keep uncompressed JSON if Gzip does not actually shrink the payload
    if (compressed.byteLength >= rawBytes.byteLength) {
      return `${RAW_PREFIX}${json}`;
    }
    return `${GZIP_PREFIX}${Buffer.from(compressed).toString("base64")}`;
  }

  deserialize<T>(payload: string): T {
    if (payload.startsWith(RAW_PREFIX)) {
      return JSON.parse(payload.slice(RAW_PREFIX.length)) as T;
    }
    if (payload.startsWith(GZIP_PREFIX)) {
      const compressed = Buffer.from(payload.slice(GZIP_PREFIX.length), "base64");
      const restored = this.#decoder.decode(Bun.gunzipSync(compressed));
      return JSON.parse(restored) as T;
    }
    throw new TypeError("Unknown CompressedJsonSerializer payload prefix.");
  }
}

// Wire into Cache
await using cache = await createCache({
  namespace: "articles",
  serializer: new CompressedJsonSerializer({ thresholdBytes: 1_024 }),
});

await cache.set("doc:1", { title: "Sunx Guide", body: "Bun-native cache ".repeat(200) });
const doc = await cache.get<{ title: string; body: string }>("doc:1");
```

:::info Automatic Error Wrapping & Forward-Compatible Prefixes

Any error thrown by `CacheSerializer` (or a non-string return from `serialize()`) is automatically wrapped in `CacheSerializationError` (`SXC3004`) with the original error preserved on `error.cause`. Prefixing encoded strings with explicit format tags (`raw:` / `gz:`) lets you introduce new codecs (such as `zstd`) later without invalidating existing cached entries.

:::

---

## 4. `CacheObserver` — Custom Observability & Slow-Query Monitoring

At every public API boundary, `Cache` dispatches a **frozen** `CacheObservation` snapshot to `observer` and `observers[]`:

```ts
export interface CacheObservation {
  readonly operation:
    | "get" | "set" | "del"
    | "mget" | "mset" | "mdel"
    | "has" | "getTtl" | "keys" | "delByPattern"
    | "clear" | "close";
  readonly outcome: "hit" | "miss" | "success" | "error";
  readonly durationMs: number;
  readonly error?: unknown;
}
```

- **Zero business key leakage**: Raw cache keys are intentionally omitted from `CacheObservation`, preventing metric cardinality explosions and accidental PII leakage (emails, session tokens, user IDs).
- **Ordered fan-out with error isolation**: `observer` runs first followed by `observers[]` in order; synchronous throws and async rejections from any observer are isolated so they never affect sibling observers or cache return values.

### Example: Combining `@sunx/observability` with a Custom Slow-Op Monitor

```ts
import { CacheModule, type CacheObservation, type CacheObserver } from "@sunx/cache";
import { cacheTelemetry } from "@sunx/observability";

function createSlowLogObserver(thresholdMs: number): CacheObserver {
  let hits = 0;
  let misses = 0;

  return {
    onOperation(obs: CacheObservation): void {
      if (obs.operation === "get") {
        if (obs.outcome === "hit") hits++;
        else if (obs.outcome === "miss") misses++;
      }

      if (obs.outcome === "error") {
        console.error("[cache:error]", {
          operation: obs.operation,
          durationMs: Number(obs.durationMs.toFixed(2)),
          error: obs.error,
        });
        return;
      }

      if (obs.durationMs >= thresholdMs) {
        const total = hits + misses;
        const hitRate = total > 0 ? ((hits / total) * 100).toFixed(1) : "n/a";
        console.warn("[cache:slow]", {
          operation: obs.operation,
          outcome: obs.outcome,
          durationMs: Number(obs.durationMs.toFixed(2)),
          localHitRatePct: hitRate,
        });
      }
    },
  };
}

export const cacheModule = CacheModule.forRoot({
  namespace: "catalog",
  observers: [
    // Official metrics bridge: cache.operations, cache.errors, cache.operation.duration
    cacheTelemetry(telemetry, { namespace: "catalog" }),
    // Custom slow-operation & hit-ratio monitor
    createSlowLogObserver(25),
  ],
});
```

---

## 5. Contract Test Suite (`@sunx/cache/testing`)

Instead of hand-writing edge-case tests for every custom `CacheStore` or `CacheNotifier`, await the framework-agnostic verifiers exported by `@sunx/cache/testing` inside `bun:test`, Vitest, or any script. Failures throw a descriptive `Error` naming the exact failing contract case.

### `verifyCacheStoreContract(store, options?)`

Verifies missing-key behavior, CRUD round-trips, `getTtl() === -1` for persistent keys, TTL expiration semantics, `delByPattern()` isolation, optional `keys()`, and optional `close()`, cleaning up its random key prefix in `finally`:

| Option | Type | Default | Description |
|---|---|---|---|
| `prefix` | `string` | Random `sunx-contract:<uuid>:` | Physical key prefix for test isolation on shared backends |
| `ttl` | `boolean` | `true` | Verifies TTL writes and expiry (`false` skips expiry test while still verifying `-1` for non-expiring keys) |
| `ttlMs` | `number` | `20` | Base expiration window in ms; use `80`–`150` for networked stores like Redis to avoid jitter |
| `keys` | `boolean` | Auto (`typeof store.keys === "function"`) | Explicitly enables/disables optional `keys()` verification |
| `close` | `boolean` | `false` | Cleans up test keys and then verifies optional `close()` |
| `sleep` | `(ms: number) => Promise<void>` | `setTimeout` | Custom wait helper (inject a virtual clock advance function in unit tests) |

### `verifyCacheNotifierContract(notifier, options?)`

Verifies publish/subscribe delivery, intact `id`/`namespace`/`keys` fields, post-unsubscribe silence, optional `onReconnect()` callbacks, and optional `close()`:

| Option | Type | Default | Description |
|---|---|---|---|
| `namespace` | `string` | Random valid namespace | Namespace used on contract test messages (no `:`, `*`, `?`, or whitespace) |
| `timeoutMs` | `number` | `2_000` | Max wait in ms for message delivery and reconnect callbacks |
| `reconnect` | `() => void \| Promise<void>` | `undefined` | When provided, invokes this hook to verify optional `onReconnect()` delivery |
| `close` | `boolean` | `false` | Verifies optional `close()` |

### Complete Runnable `bun test` Contract Suite

```ts
import { afterAll, describe, test } from "bun:test";
import { RedisClient } from "bun";
import {
  verifyCacheNotifierContract,
  verifyCacheStoreContract,
} from "@sunx/cache/testing";
import { RedisCacheStore } from "./redis-cache-store";
import { RedisPubSubCacheNotifier } from "./redis-pubsub-notifier";

const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";

describe("Redis cache adapters contract verification", () => {
  const redis = new RedisClient(redisUrl);
  const subRedis = new RedisClient(redisUrl);

  afterAll(() => {
    subRedis.close();
    redis.close();
  });

  test("RedisCacheStore satisfies CacheStore contract", async () => {
    const store = new RedisCacheStore({ client: redis, ownsClient: false });
    await verifyCacheStoreContract(store, {
      ttl: true,
      ttlMs: 100, // Give networked Redis a comfortable margin
      keys: true,
      close: true, // ownsClient: false keeps shared RedisClient open for subsequent tests
    });
  });

  test("RedisPubSubCacheNotifier satisfies CacheNotifier contract (with reconnect)", async () => {
    const notifier = new RedisPubSubCacheNotifier({
      pub: redis,
      sub: subRedis,
      channel: `sunx:contract:${crypto.randomUUID()}`,
      ownsClients: false,
    });

    await verifyCacheNotifierContract(notifier, {
      timeoutMs: 3_000,
      reconnect: () => notifier.emitReconnect(),
      close: true,
    });
  });
});
```

Run the suite:

```bash
REDIS_URL=redis://127.0.0.1:6379 bun test ./redis-cache.contract.test.ts
```

## Related Pages

- [Architecture & Quick Start](./) — Wiring `CacheModule`, full `ProductCacheService` demo, and `MemoryStore` tuning.
- [Multi-Tier & Production](./multi-tier) — Epoch tokens, `Singleflight`, failure strategies, graceful shutdown, and error codes.
