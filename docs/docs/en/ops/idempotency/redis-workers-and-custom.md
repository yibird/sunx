# Fencing Locks, Workers & Custom Stores

In the previous chapter we wired up single-node HTTP idempotency. Moving into multi-instance production clusters, background job queues, and third-party webhooks introduces three deeper engineering challenges:

1. With a shared Redis lock across replicas, what happens if **a stalled request wakes up after its lock expired and overwrites a newer request's result**?
2. How do you enforce idempotency outside HTTP — inside `@sunx/queue` consumers and webhook handlers?
3. If you want to persist idempotency records in SQLite, PostgreSQL, or a custom KV store, how do you guarantee your store handles every concurrency and TTL edge case?

This chapter explains all three clearly with complete, runnable code.

---

## Fencing Tokens Explained Without the Jargon

"Distributed lock fencing token" sounds intimidating, yet a simple **hotel keycard** analogy makes it crystal clear.

### How Naive `SET NX` Locks Corrupt Data

Imagine a distributed payment service using a basic Redis `SET key value NX PX 30000` lock, followed by `SET` on success or `DEL` on failure:

```text
t = 0s   Request A acquires the lock (30s TTL) and begins charging the card
t = 2s   Request A stalls in a long GC pause or slow downstream call for 35 seconds...
t = 30s  The lock TTL expires! Redis considers the room empty
t = 31s  Request B legitimately acquires a fresh lock, completes payment, and saves its result
t = 35s  Request A wakes up, unaware its lock expired!
         ├─ If A succeeded: A calls SET and silently overwrites B's newer result!
         └─ If A failed:    A calls DEL and deletes B's active lock — allowing Request C to double-charge!
```

The root cause is simple: **a client can believe it still holds a lock long after Redis gave that lock to someone else**.

### How `@sunx/idempotency` Eliminates This Race with Fencing Tokens

Modern hotel locks solve this by issuing a **unique keycard ID per check-in** and invalidating previous cards the instant a new guest checks in.

Every time `IdempotencyService.begin()` tries to acquire a lock, it generates a globally unique UUIDv7 **`lockToken` (fencing token)** and stores it inside the lock record. `RedisIdempotencyStore` executes **4 atomic Lua scripts** so verifying token ownership and mutating state happen in a single indivisible Redis step:

```text
1. ACQUIRE_LUA  ──▶ Atomically sets { state: "processing", lockToken, fingerprint } + PX lockTtlMs
                    if absent; otherwise returns the existing record in one round-trip (zero GET race)
2. EXTEND_LUA   ──▶ Background heartbeat renews every lockTtlMs / 3 (default 10s);
                    extends PX ONLY if state == "processing" AND lockToken == ARGV[1], else returns 0 & stops
3. COMPLETE_LUA ──▶ Transitions to state = "completed" + PX ttlMs ONLY if processing AND token matches;
                    stalled Request A arriving with old tok-A is immediately rejected (returns 0)!
4. RELEASE_LUA  ──▶ Runs DEL ONLY if processing AND token matches;
                    stalled Request A can NEVER delete Request B's active lock!
```

:::tip Automatic Background Heartbeat Renewal (`renewIntervalMs`)

To prevent healthy long-running operations (such as a 45-second report generation or slow gateway settlement) from losing their lock prematurely, `IdempotencyService` automatically starts a background heartbeat whenever `lockTtlMs >= 3000`. By default it calls `store.extend(key, lockToken, lockTtlMs)` every `Math.floor(lockTtlMs / 3)` ms (every 10 seconds for a 30-second lease):

- Tune the cadence with `renewIntervalMs`, or pass `0` to disable automatic renewal.
- If `store.extend()` ever returns `false` (indicating the lock expired or changed ownership), the heartbeat stops automatically.
- Every timer calls `.unref?.()` and is cleared immediately on `complete()`, `release()`, or shutdown `close()`, so it never blocks graceful process exit.

:::

---

## Production `RedisIdempotencyStore` Setup (Reusing `Bun.RedisClient`)

`@sunx/idempotency/redis` (also re-exported from `@sunx/idempotency`) is built directly on Bun 1.4+'s native `Bun.RedisClient` with zero third-party dependencies, and also supports `ioredis` clients seamlessly (accepting either `send(command, args)` or `call(command, ...args)`).

In production, share one `Bun.RedisClient` connection across idempotency, distributed rate limiting, and queues instead of opening separate pools per package:

```ts
import { createToken, defineModule } from "@sunx/core";
import { HttpFactory, HttpModule } from "@sunx/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  type RedisIdempotencyClient,
} from "@sunx/idempotency";
import { RedisIdempotencyStore } from "@sunx/idempotency/redis";

const SHARED_REDIS = createToken<RedisIdempotencyClient>("app:redis");
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisModule = defineModule({
  name: "RedisModule",
  providers: [{ provide: SHARED_REDIS, useValue: sharedRedis }],
  exports: [SHARED_REDIS],
});

// Option 1 (shorthand): pass a shared client directly (creates RedisIdempotencyStore with ownsClient = false)
const simpleIdempotencyModule = IdempotencyModule.forRoot({
  redis: sharedRedis,
  ttlMs: 24 * 60 * 60 * 1000,
  lockTtlMs: 30_000,
});

// Option 2 (recommended for production DI): inject shared Redis via forRootAsync with a custom keyPrefix
const idempotencyModule = IdempotencyModule.forRootAsync({
  imports: [redisModule],
  inject: [SHARED_REDIS],
  useFactory: (redis) => ({
    store: new RedisIdempotencyStore({
      client: redis,
      ownsClient: false, // default for external clients — shutdown never closes the shared connection
      keyPrefix: "myapp:prod:idempotency", // default: "sunx:idempotency"
    }),
    ttlMs: 24 * 60 * 60 * 1000,
    lockTtlMs: 30_000,
    renewIntervalMs: 10_000,
    failureMode: "fail-closed", // return 503 rather than risking double execution on Redis outage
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

:::warning Strict Connection Ownership (`ownsClient` / `ownsStore`)

- When you pass an external client via `new RedisIdempotencyStore({ client: sharedRedis })` or `IdempotencyModule.forRoot({ redis: sharedRedis })`, `ownsClient` defaults to **`false`** — calling `store.close()` or shutting down the app will **never** close your shared Redis client.
- Only when `RedisIdempotencyStore` creates its own `Bun.RedisClient` from `url` (or when you explicitly pass `ownsClient: true`) does `close()` close the underlying client.
- Similarly, `IdempotencyService` sets `ownsStore: false` by default for externally supplied `store` instances and `true` for stores it constructs internally.

:::

---

## Beyond HTTP: Background Workers & Webhooks (`IdempotencyService`)

Duplicate execution happens outside HTTP just as often:

- **Background queues (`@sunx/queue`)** guarantee **at-least-once delivery**. Even if a job was enqueued once, worker crashes, timeouts, or Redis Stream `XAUTOCLAIM` failovers can deliver the same job again.
- **Third-party webhooks** (Stripe, GitHub, payment gateways) aggressively redeliver the same event ID for hours or up to 72 hours whenever an endpoint responds slowly or drops a connection.

Wrap side-effecting logic in **`IdempotencyService.execute(options, fn)`** to achieve **effectively-once** execution across both worlds.

### Pattern A: Deduplicating `@sunx/queue` Jobs

Inject `IdempotencyService` into a `@Processor` class. While long-running jobs execute, the built-in heartbeat automatically calls `store.extend()` every `renewIntervalMs` to keep the lock alive while honoring `job.signal`. If the handler throws, the lock is released automatically so the queue can retry cleanly:

```ts
import { Injectable } from "@sunx/core";
import { IdempotencyService } from "@sunx/idempotency";
import { Process, Processor, type JobContext } from "@sunx/queue";

interface ReceiptJob {
  readonly orderId: string;
  readonly email: string;
  readonly amountCents: number;
}

@Injectable(IdempotencyService)
@Processor("receipts")
export class ReceiptProcessor {
  constructor(private readonly idempotency: IdempotencyService) {}

  @Process("send-receipt")
  async handle(job: JobContext<ReceiptJob>): Promise<void> {
    const result = await this.idempotency.execute(
      {
        key: `worker:receipt:${job.data.orderId}`,
        fingerprint: `${job.data.email}:${job.data.amountCents}`,
        ttlMs: 7 * 24 * 60 * 60 * 1000, // prevent duplicate receipts for 7 days
        lockTtlMs: 30_000,              // 30s active lock lease
        renewIntervalMs: 10_000,        // auto-call store.extend() every 10s while running
        signal: job.signal,             // propagate queue shutdown / timeout cancellation
      },
      async () => {
        // Runs once; throwing releases the lock automatically so queue retries succeed
        return { sentAt: new Date().toISOString() };
      },
    );

    if (result.replayed) {
      job.log("Receipt already issued; skipped duplicate delivery", {
        orderId: job.data.orderId,
      });
    }
  }
}
```

### Pattern B: Stripe Webhook Handler (Complete Runnable Demo)

For standalone scripts or non-DI handlers, construct a service with `createIdempotencyService()`. This example deduplicates Stripe events by `event.id` and shows `get()` / `delete()` for operational inspection and manual resets:

```ts
import { createIdempotencyService } from "@sunx/idempotency";

interface StripeWebhookEvent {
  readonly id: string;
  readonly type: "payment_intent.succeeded";
  readonly orderId: string;
  readonly amountCents: number;
}

const idempotency = createIdempotencyService({
  ttlMs: 72 * 60 * 60 * 1000, // cover Stripe's 72-hour automatic retry window
  lockTtlMs: 30_000,          // auto-renews via store.extend() every 10s by default
});

let fulfillCount = 0;

async function handleStripeWebhook(event: StripeWebhookEvent) {
  return idempotency.execute(
    {
      key: `webhook:stripe:${event.id}`,
      fingerprint: `${event.type}:${event.orderId}:${event.amountCents}`,
    },
    async () => {
      fulfillCount += 1;
      return { fulfilled: true, orderId: event.orderId, attempt: fulfillCount };
    },
  );
}

const event: StripeWebhookEvent = {
  id: "evt_1Qx8a92eZvKYlo2C",
  type: "payment_intent.succeeded",
  orderId: "ord_2026",
  amountCents: 19900,
};

try {
  // 1. First delivery: fulfills the order once
  const first = await handleStripeWebhook(event);
  console.log("1st:", first);
  // -> { key: "webhook:stripe:evt_1Qx8a92eZvKYlo2C", replayed: false, value: { fulfilled: true, orderId: "ord_2026", attempt: 1 } }

  // 2. Stripe redelivers the same event: replays result immediately without double fulfillment
  const duplicate = await handleStripeWebhook(event);
  console.log("2nd:", duplicate);
  // -> { key: "webhook:stripe:evt_1Qx8a92eZvKYlo2C", replayed: true, value: { fulfilled: true, orderId: "ord_2026", attempt: 1 } }

  // 3. Operator inspection & manual reset
  const snapshot = await idempotency.get(`webhook:stripe:${event.id}`);
  console.log("State:", snapshot?.state, "Fulfill count:", fulfillCount); // -> "completed", 1
  await idempotency.delete(`webhook:stripe:${event.id}`);
} finally {
  await idempotency.close();
}
```

:::info Need Low-Level Lock Control?

When building custom RPC, WebSocket, or gRPC middleware, call `await idempotency.begin(options)`. It returns a discriminated union — `{ status: "acquired", lock }`, `{ status: "replayed", record, waited }`, or `{ status: "bypassed", reason, error }`. The `lock` handle (`IdempotencyLockHandle`) runs the background `store.extend()` heartbeat automatically and exposes `lock.complete(value, ttlMs)`, `lock.release(reason)`, and `lock.stopHeartbeat()`.

:::

---

## Custom `IdempotencyStore` & Official Contract Suite

If your deployment runs without Redis — for example an edge service persisting to SQLite, or an existing PostgreSQL / DynamoDB cluster — implement the compact `IdempotencyStore` interface and plug it straight into `IdempotencyModule.forRoot({ store })` or `createIdempotencyService({ store })`.

### `IdempotencyStore` Contract Methods

| Member | Required Semantics |
|---|---|
| `readonly name: string` | Store identifier (e.g. `"sqlite"`, `"postgres"`) used in logs, errors, and observer tags |
| `acquire(input)` | **Atomic lock acquisition**: if absent or expired, write `state: "processing"`, `lockToken`, `fingerprint`, and `expiresAt = now + lockTtlMs`, returning `{ acquired: true, record }`; otherwise return `{ acquired: false, record: existing }` |
| `complete(input)` | **Fenced commit**: only when unexpired, `state === "processing"`, and `lockToken` matches, transition to `state: "completed"`, preserve prior `fingerprint` if omitted, store `value`, update `expiresAt = now + ttlMs`, and return `true`; else `false` |
| `release(key, lockToken)` | **Fenced unlock**: delete the record and return `true` only when unexpired, `state === "processing"`, and `lockToken` matches; else `false` |
| `extend(key, lockToken, lockTtlMs)` | **Fenced lease renewal**: update `updatedAt = now` and `expiresAt = now + lockTtlMs` and return `true` only when unexpired, `state === "processing"`, and `lockToken` matches; else `false` |
| `get(key)` | Return the current active record snapshot, or `undefined` if missing or expired (`expiresAt <= now`) |
| `delete(key)` | Explicitly delete any active record (for operator resets); returns `true` if a live record was deleted, otherwise `false` |
| `close?()` | Idempotently release owned resources; subsequent operations must reject with `IdempotencyClosedError` (`SXI10007`) |

### Complete Runnable Demo: `SqliteIdempotencyStore` on `bun:sqlite`

This zero-dependency store uses Bun's built-in `bun:sqlite` and enforces fencing-token safety directly in SQL via `WHERE key = ? AND state = 'processing' AND lock_token = ? AND expires_at > ?`:

```ts
import { Database } from "bun:sqlite";
import {
  IdempotencyClosedError,
  systemIdempotencyClock,
  type AcquireInput,
  type AcquireResult,
  type CompleteInput,
  type IdempotencyClock,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "@sunx/idempotency";

interface IdempotencyRow {
  readonly key: string;
  readonly state: "processing" | "completed";
  readonly lock_token: string;
  readonly fingerprint: string | null;
  readonly value_json: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly expires_at: number;
}

export interface SqliteIdempotencyStoreOptions {
  /** Defaults to `":memory:"`; pass a file path such as `"./data/idempotency.sqlite"` for disk persistence. */
  readonly filename?: string;
  /** Injectable clock for 0ms deterministic TTL tests via `verifyIdempotencyStoreContract()`. */
  readonly clock?: IdempotencyClock;
}

export class SqliteIdempotencyStore implements IdempotencyStore {
  readonly name = "sqlite";
  readonly #db: Database;
  readonly #clock: IdempotencyClock;
  #closed = false;

  constructor(options: SqliteIdempotencyStoreOptions = {}) {
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#clock = options.clock ?? systemIdempotencyClock;

    this.#db.run("PRAGMA journal_mode = WAL;");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS idempotency_records (
        key TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        lock_token TEXT NOT NULL,
        fingerprint TEXT,
        value_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    this.#db.run(
      "CREATE INDEX IF NOT EXISTS idx_idempotency_expires_at ON idempotency_records (expires_at);",
    );
  }

  async acquire<T = unknown>(input: AcquireInput): Promise<AcquireResult<T>> {
    this.#assertOpen();
    const now = this.#clock.now();

    const tx = this.#db.transaction((): AcquireResult<T> => {
      // Purge any expired row for this key before checking existence
      this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [
        input.key,
        now,
      ]);

      const existing = this.#db
        .query<IdempotencyRow, [string]>("SELECT * FROM idempotency_records WHERE key = ?")
        .get(input.key);

      if (existing !== null) {
        return { acquired: false, record: this.#toRecord<T>(existing) };
      }

      const expiresAt = now + input.lockTtlMs;
      this.#db.run(
        `INSERT INTO idempotency_records
          (key, state, lock_token, fingerprint, value_json, created_at, updated_at, expires_at)
         VALUES (?, 'processing', ?, ?, NULL, ?, ?, ?)`,
        [input.key, input.lockToken, input.fingerprint ?? null, now, now, expiresAt],
      );

      return {
        acquired: true,
        record: Object.freeze({
          key: input.key,
          state: "processing" as const,
          lockToken: input.lockToken,
          ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
          createdAt: now,
          updatedAt: now,
          expiresAt,
        }),
      };
    });

    // BEGIN IMMEDIATE serializes concurrent writers cleanly without deadlocks
    return tx.immediate();
  }

  async complete<T = unknown>(input: CompleteInput<T>): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const valueJson = input.value === undefined ? null : JSON.stringify(input.value);

    // Atomic fencing check: commit ONLY if processing, unexpired, and lock_token matches
    const result = this.#db.run(
      `UPDATE idempotency_records
       SET state = 'completed',
           fingerprint = COALESCE(?, fingerprint),
           value_json = ?,
           updated_at = ?,
           expires_at = ?
       WHERE key = ?
         AND state = 'processing'
         AND lock_token = ?
         AND expires_at > ?`,
      [
        input.fingerprint ?? null,
        valueJson,
        now,
        now + input.ttlMs,
        input.key,
        input.lockToken,
        now,
      ],
    );

    return result.changes > 0;
  }

  async release(key: string, lockToken: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();

    const result = this.#db.run(
      `DELETE FROM idempotency_records
       WHERE key = ?
         AND state = 'processing'
         AND lock_token = ?
         AND expires_at > ?`,
      [key, lockToken, now],
    );

    return result.changes > 0;
  }

  async extend(key: string, lockToken: string, lockTtlMs: number): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();

    const result = this.#db.run(
      `UPDATE idempotency_records
       SET updated_at = ?, expires_at = ?
       WHERE key = ?
         AND state = 'processing'
         AND lock_token = ?
         AND expires_at > ?`,
      [now, now + lockTtlMs, key, lockToken, now],
    );

    return result.changes > 0;
  }

  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined> {
    this.#assertOpen();
    const now = this.#clock.now();

    const row = this.#db
      .query<IdempotencyRow, [string]>("SELECT * FROM idempotency_records WHERE key = ?")
      .get(key);

    if (row === null) return undefined;
    if (row.expires_at <= now) {
      this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [key, now]);
      return undefined;
    }
    return this.#toRecord<T>(row);
  }

  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();

    const result = this.#db.run(
      "DELETE FROM idempotency_records WHERE key = ? AND expires_at > ?",
      [key, now],
    );
    this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [key, now]);
    return result.changes > 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("SqliteIdempotencyStore is closed.");
    }
  }

  #toRecord<T>(row: IdempotencyRow): IdempotencyRecord<T> {
    return Object.freeze({
      key: row.key,
      state: row.state,
      lockToken: row.lock_token,
      ...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }),
      ...(row.value_json === null ? {} : { value: JSON.parse(row.value_json) as T }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    });
  }
}
```

### Verify Against the Official Contract Suite (`@sunx/idempotency/testing`)

Validate any custom store in three lines using `verifyIdempotencyStoreContract()` in `bun test`. It automatically verifies atomic acquisition, duplicate retrieval, fencing-token enforcement across `extend`/`release`/`complete`, unlock-and-reacquire, deterministic TTL expiry, explicit `delete()`, and idempotent `close()` with post-close `IdempotencyClosedError` rejection:

```ts
// sqlite-idempotency-store.test.ts
import { verifyIdempotencyStoreContract } from "@sunx/idempotency/testing";
import { SqliteIdempotencyStore } from "./sqlite-idempotency-store.ts";

verifyIdempotencyStoreContract({
  name: "SqliteIdempotencyStore",
  createStore: (clock) => new SqliteIdempotencyStore({ clock }),
});
```

`@sunx/idempotency/testing` also exports `createFakeRedisClient()` — an in-memory Redis simulator supporting both `Bun.RedisClient` (`send`) and `ioredis` (`call`), `PX` expiration, all 4 Lua scripts, and `failNext(error)` fault injection for testing `RedisIdempotencyStore` and `fail-closed` / `fail-open` behavior in CI without a live Redis server.

---

## Reference: Error Codes, Events & Observer Hook

### 1. Stable Error Codes (`IDEMPOTENCY_ERROR_CODES`)

Every error extends `IdempotencyError`. `SXI10xxx` error codes are permanently stable — always branch on `error.code` or `instanceof` rather than matching message strings:

| Code | Constant Key | Error Class | HTTP Mapping | Key Properties & Trigger |
|---|---|---|---|---|
| `SXI10000` | `Idempotency` | `IdempotencyError` | — | Base class for all idempotency errors; preserves underlying `cause` |
| `SXI10001` | `Configuration` | `IdempotencyConfigurationError` | — | Invalid options, TTL, decorator arguments, Redis prefix, or store instance (fail-fast at definition/startup) |
| `SXI10002` | `KeyMissing` | `IdempotencyKeyMissingError` | `400` | `header?`; required idempotency key missing or custom `key` resolver returned empty |
| `SXI10003` | `InvalidKey` | `IdempotencyKeyError` | `400` | Blank key, length over `maxKeyLength` (default `256`), or ASCII control characters (`\r`, `\n`, `\0`) |
| `SXI10004` | `Conflict` | `IdempotencyConflictError` | `409` (`Retry-After` on `in-flight`) | `key`, `reason` (`"in-flight"` while first request runs, or `"completed"` for `lock-only` duplicates) |
| `SXI10005` | `PayloadMismatch` | `IdempotencyPayloadMismatchError` | `422` | `key`; same key reused with a different request payload or SHA-256 fingerprint |
| `SXI10006` | `Store` | `IdempotencyStoreError` | `503` | `store`, `operation`; backing store read/write failed under `fail-closed` mode |
| `SXI10007` | `Closed` | `IdempotencyClosedError` | — | Operation attempted on a closed `IdempotencyService` or `IdempotencyStore` |
| `SXI10008` | `ResponseTooLarge` | `IdempotencyResponseTooLargeError` | `500` (`expose: false`) | `size`, `maxBytes`; response body exceeded `maxResponseBytes` with `onResponseTooLarge: "error"` |

### 2. Core `EventBus` Events (`IDEMPOTENCY_EVENTS`)

When registered through `IdempotencyModule`, `@sunx/idempotency` automatically binds to Core's `EVENT_BUS` and `LOGGER`. All payloads are frozen plain objects, and listener errors are isolated:

| Constant Key | Event Name | Payload Shape | When Emitted |
|---|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | `{ key, store, lockTtlMs, timestamp }` | Lock acquired for execution (including re-acquisition after a failed predecessor in `"wait"` mode) |
| `RecordReplayed` | `idempotency.record.replayed` | `{ key, store, waited, durationMs, timestamp }` | Completed record matched and replayed (`waited` indicates whether `"wait"` polling occurred) |
| `RecordCompleted` | `idempotency.record.completed` | `{ key, store, ttlMs, durationMs, timestamp }` | Record committed to `"completed"` with matching `lockToken` |
| `RecordReleased` | `idempotency.record.released` | `{ key, store, reason, timestamp }` | Lock released on handler error, non-cacheable status, SSE stream, or oversized response |
| `RecordConflict` | `idempotency.record.conflict` | `{ key, store, reason, strategy, timestamp }` | Duplicate hit an `"in-flight"` lock or a `"completed"` record in `lock-only` mode |
| `RecordMismatch` | `idempotency.record.mismatch` | `{ key, store, timestamp }` | Same key arrived with a mismatched SHA-256 fingerprint (before returning `422`) |
| `StoreFailed` | `idempotency.store.failed` | `{ key, store, operation, failureMode, reason, timestamp }` | Backing store operation failed (emitted in both `fail-closed` and `fail-open` modes) |

### 3. Side-Channel Telemetry (`IdempotencyObserver`)

Pass an `observer` to `IdempotencyServiceOptions` or `IdempotencyModule.forRoot()` to export Prometheus / OpenTelemetry metrics. `onOperation()` receives a frozen `{ operation, store, key, durationMs, replayed?, error? }` snapshot — where `operation` is `"acquire" | "replay" | "complete" | "release" | "extend" | "conflict" | "mismatch" | "store-error"` — with both synchronous throws and async rejections fully isolated from the request path.
