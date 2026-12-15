---
title: Redis Store & Fencing Tokens
---

# Redis Store & Fencing Tokens

While `MemoryIdempotencyStore` works great for single-node development, multi-instance production clusters require a shared distributed store (**`RedisIdempotencyStore`**) that eliminates the classic "stalled request overwrites a newer result" race condition.

---

## 1. How Fencing Tokens Eliminate Distributed Races

### Why Naive Redis `SET NX` Fails Under GC Stalls

With a naive `SET key value NX PX 30000` lock, unconditional `SET` on completion, and unconditional `DEL` on error:

```text
t = 0s   Request A acquires the lock (30s TTL) and begins charging
t = 2s   Request A stalls for 35s due to GC or network pause...
t = 30s  The lock expires in Redis
t = 31s  Request B legally acquires a new lock and writes the new result
t = 35s  Request A wakes up unaware its lock expired:
         ├─ If A finishes: A runs SET and overwrites B's result with stale data!
         └─ If A errors:   A runs DEL and deletes B's active lock, causing concurrent double charges!
```

### 4 Atomic Lua Scripts + UUIDv7 `lockToken`

`@sunxjs/idempotency` generates a unique UUIDv7 **`lockToken` (fencing token)** on every `begin()` and runs **4 atomic Lua scripts** inside Redis so token verification and state mutation happen as one indivisible operation:

```text
1. ACQUIRE_LUA  ──▶ If absent, atomically writes { state: "processing", lockToken, fingerprint } + PX lockTtlMs;
                    if present, returns the existing record verbatim (zero TOCTOU race)
2. EXTEND_LUA   ──▶ Background heartbeat renews every lockTtlMs / 3 (default 10s);
                    extends PX only if state == "processing" && lockToken == ARGV[1]
3. COMPLETE_LUA ──▶ Transitions to state = "completed" + PX ttlMs only if state == "processing" && lockToken == ARGV[1];
                    stale Request A with old tok-A is rejected (returns 0)!
4. RELEASE_LUA  ──▶ Atomically DELs only if state == "processing" && lockToken == ARGV[1];
                    stale Request A can never delete Request B's active lock!
```

:::tip Background Heartbeat Renewal (`renewIntervalMs`)

When `lockTtlMs >= 3000`, `IdempotencyService` automatically starts a background heartbeat every `Math.floor(lockTtlMs / 3)` ms (10s for a 30s lock) calling `store.extend(key, lockToken, lockTtlMs)`:

- Customize via `renewIntervalMs` (or pass `0` to disable).
- Stops automatically if `store.extend()` returns `false` (lock lost or expired).
- Uses `.unref?.()` timers and cleans up immediately on `complete()`, `release()`, or `close()`.

:::

---

## 2. `RedisIdempotencyStoreOptions` Reference

`@sunxjs/idempotency/redis` (also re-exported from `@sunxjs/idempotency`) is built natively on Bun 1.4+ `Bun.RedisClient` with zero third-party dependencies and also supports `ioredis` (`send(command, args)` / `call(command, ...args)`).

| Option | Type | Default | Description |
|---|---|---|---|
| `client` | `RedisIdempotencyClient` | `undefined` | Reuse a shared `Bun.RedisClient` or `ioredis` instance (recommended in production) |
| `url` | `string` | `undefined` | Connection URL used to create an internal `Bun.RedisClient` when `client` is omitted |
| `ownsClient` | `boolean` | `false` with `client`; `true` with `url` | Controls whether `store.close()` closes the underlying Redis connection |
| `keyPrefix` | `string` | `"sunx:idempotency"` | Key namespace prefix for isolating services or environments |

---

## 3. Production Wiring (Sharing One `Bun.RedisClient`)

```ts
import { createToken, defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  type RedisIdempotencyClient,
} from "@sunxjs/idempotency";
import { RedisIdempotencyStore } from "@sunxjs/idempotency/redis";

const SHARED_REDIS = createToken<RedisIdempotencyClient>("app:redis");
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisModule = defineModule({
  name: "RedisModule",
  providers: [{ provide: SHARED_REDIS, useValue: sharedRedis }],
  exports: [SHARED_REDIS],
});

// Option 1 (Concise): Pass shared client directly; ownsClient defaults to false
const simpleIdempotencyModule = IdempotencyModule.forRoot({
  redis: sharedRedis,
  ttlMs: 24 * 60 * 60 * 1000, // Keep completed responses for 24h
  lockTtlMs: 30_000,          // 30s in-flight lock lease
});

// Option 2 (Recommended for DI): Inject shared Redis via forRootAsync with custom keyPrefix
const idempotencyModule = IdempotencyModule.forRootAsync({
  imports: [redisModule],
  inject: [SHARED_REDIS],
  useFactory: (redis) => ({
    store: new RedisIdempotencyStore({
      client: redis,
      ownsClient: false,                   // Shared connection: never closed on store.close()
      keyPrefix: "myapp:prod:idempotency", // Isolate production keyspace
    }),
    ttlMs: 24 * 60 * 60 * 1000,
    lockTtlMs: 30_000,
    renewIntervalMs: 10_000,               // Renew lock lease every 10s
    failureMode: "fail-closed",            // Prefer 503 over double-charging on Redis outage
  }),
});

const httpModule = HttpModule.forRoot({
  imports: [idempotencyModule],
  middleware: [IdempotencyMiddleware],
});

const app = await HttpFactory.create(
  defineModule({
    name: "AppModule",
    imports: [redisModule, idempotencyModule, httpModule],
  }),
);
```

---

## Next Steps

- [Programmatic & Background Workers](./programmatic-and-workers) — Deduplicate `@sunxjs/queue` jobs and Stripe webhooks with `IdempotencyService.execute()`.
- [Events, Errors, Custom Stores & Testing](./events-errors-and-testing) — Build custom stores (including `bun:sqlite`) and run the official contract suite.
