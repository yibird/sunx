# Custom Drivers, Interceptors & Contracts

Every cross-cutting seam in `@sunxjs/queue` is exposed as a small, strongly typed contract so you can adapt the runtime to any infrastructure or compliance requirement:

1. **`QueueInterceptor`**: Global enqueue and execution hooks (context propagation, multi-tenant restore, distributed tracing).
2. **`QueueDriver`**: Plug in any backing store or broker (SQLite, PostgreSQL, AWS SQS, NATS JetStream, etc.).
3. **`QueueSerializer`**: Enforce payload size bounds, transparent compression, or schema validation.
4. **`QueueObserver` & `QueueClock`**: Custom metrics/alerting hooks and 0ms deterministic unit tests.
5. **`@sunxjs/queue/testing`**: The official capability-aware contract test suite for validating custom drivers.

---

## 1. Global Interceptors (`QueueInterceptor`)

`QueueInterceptor` defines two optional hooks that automatically wrap **both declarative `@Processor`/`@Process` methods and functional `registerWorker()` handlers**:

```ts
export interface QueueInterceptor {
  /** Called synchronously before enqueueing; mutate context.headers in place. */
  onEnqueue?(context: QueueEnqueueInterceptorContext): void;
  /** Composed in an onion model around every job execution. */
  wrapExecution?<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T>;
}
```

:::info Strict Fault Isolation for Interceptors

`QueueManager` isolates interceptor failures so cross-cutting code can never take down business queues:

- Exceptions thrown inside `onEnqueue()` are logged and **never block enqueueing**; non-string header entries are stripped automatically.
- If `wrapExecution()` throws before calling `next()`, the error is logged and **downstream execution still proceeds**. If it throws after `next()` resolves, the error is logged without failing the job. **A broken interceptor can never swallow a real handler error.**

:::

### Complete Example: `TenantContextInterceptor`

In multi-tenant backends, HTTP requests carry tenant identity in an `AsyncLocalStorage` store — which is lost once work crosses into a background worker. This interceptor captures `tenantId` / `actorId` into `job.headers` on `onEnqueue` and restores the store transparently inside `wrapExecution`:

```ts
// tenant-interceptor.ts — run with: bun run tenant-interceptor.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { createQueueManager, type QueueInterceptor } from "@sunxjs/queue";

interface TenantContext {
  readonly tenantId: string;
  readonly actorId?: string;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function getCurrentTenant(): TenantContext | undefined {
  return tenantStorage.getStore();
}

export function createTenantContextInterceptor(): QueueInterceptor {
  return {
    onEnqueue(context) {
      const tenant = tenantStorage.getStore();
      if (!tenant) return;
      // Preserve explicit caller-provided headers
      if (!context.headers["x-tenant-id"]) {
        context.headers["x-tenant-id"] = tenant.tenantId;
      }
      if (tenant.actorId && !context.headers["x-actor-id"]) {
        context.headers["x-actor-id"] = tenant.actorId;
      }
    },

    wrapExecution(job, next) {
      const tenantId = job.headers["x-tenant-id"];
      if (!tenantId) return next();

      const actorId = job.headers["x-actor-id"];
      const restored: TenantContext = actorId ? { tenantId, actorId } : { tenantId };
      return tenantStorage.run(restored, () => next());
    },
  };
}

// Verify end-to-end: enqueue inside a tenant request, restore inside an async worker
await using manager = createQueueManager({
  interceptors: [createTenantContextInterceptor()],
});

let observedTenant: TenantContext | undefined;
manager.registerWorker<{ reportId: string }>("reports", async (job) => {
  // Handlers and deep repositories read the restored tenant transparently
  observedTenant = getCurrentTenant();
  console.log("Worker running for tenant:", observedTenant, "report:", job.data.reportId);
});

await manager.start();

// Simulate an inbound HTTP request belonging to tenant_acme
await tenantStorage.run({ tenantId: "tenant_acme", actorId: "usr_42" }, async () => {
  await manager.queue<{ reportId: string }>("reports").enqueue("export", {
    reportId: "rep_2026_q4",
  });
});

await Bun.sleep(50);
console.log("Verified restored tenantId:", observedTenant?.tenantId); // "tenant_acme"
```

### Built-in Ecosystem: One-Line Trace Propagation (`queueTraceInterceptor`)

When using [`@sunxjs/logger`](/en/ops/logger) and [`@sunxjs/observability`](/en/ops/observability), mount `queueTraceInterceptor()` from `@sunxjs/logger/queue` to automatically propagate W3C `traceparent` and `x-request-id` headers from HTTP handlers into background worker logs (creating a fresh child `spanId` per job attempt):

```ts
import { QueueModule } from "@sunxjs/queue";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunxjs/logger/queue";
import { queueTelemetry } from "@sunxjs/observability";

export const queueModule = QueueModule.forRoot({
  driver: redisDriver,
  ownsDriver: true,
  interceptors: [
    queueTraceInterceptor({
      extraContext: (job) => ({ tenantId: (job.data as { tenantId?: string })?.tenantId }),
    }),
    createTenantContextInterceptor(),
  ],
  observers: [
    queueTelemetry(telemetry, { driver: "redis" }),
    queueLoggingObserver(auditLogger, { events: ["completed", "deadLettered"] }),
  ],
});
```

---

## 2. Custom Queue Drivers (`QueueDriver`)

To store jobs in SQLite, PostgreSQL (`SELECT ... FOR UPDATE SKIP LOCKED`), AWS SQS, NATS JetStream, or a custom backend, implement `QueueDriver`. You immediately inherit `@Processor` discovery, lazy job scopes, interceptors, backoff retries, timeouts, and graceful draining.

### Core Contract Summary

| Member | Required | Semantics |
|---|---|---|
| `name` | Yes | Driver identifier (e.g. `"sqlite"`) for logs, events, and diagnostics |
| `capabilities` | Yes | Frozen `QueueDriverCapabilities` declaring **honest** support for each feature |
| `enqueue(job)` | Yes | Persists `DriverJobEnvelope` (payload already serialized to `string`), returning `{ id, deduplicated? }` |
| `consume(queue, handler, options)` | Yes | Pulls jobs up to `options.concurrency`, invokes `handler(delivery)`, returns `DriverSubscription` |
| `DriverDelivery` | — | 1-based `attempt`; idempotent `ack()` and `nack({ requeue, delayMs, deadLetter, reason, error, unrecoverable })` |
| `DriverSubscription` | — | `close()` stops pulling new jobs and awaits all in-flight callbacks; optional `pause()` / `resume()` |
| `enqueueBatch?` | Optional | Batch optimization (e.g. SQLite transaction or Redis pipeline); falls back to sequential `enqueue()` if omitted |
| `getJob?` / `removeJob?` | Conditional | Required when `capabilities.jobLookup === true` |
| `listDeadLetters?` / `replayDeadLetter?` / `purgeDeadLetters?` | Conditional | Required when `capabilities.deadLetter === true` |
| `getStats?` | Conditional | Required when `capabilities.stats === true` |
| `pause?` / `resume?` / `close?` | Optional | Queue-level pause/resume and resource cleanup (closing DB/broker handles) |

:::tip When to Set `nativeRetry: true`

Only declare `nativeRetry: true` when the underlying engine **itself increments attempt counts, schedules backoff delays, and renews leases** (like BullMQ). For almost every custom database or broker driver (SQLite, PostgreSQL, SQS), leave `nativeRetry: false` and let `QueueManager` compute backoff and invoke `delivery.nack({ requeue: true, delayMs })`.

:::

### Complete Example: Durable `SqliteQueueDriver` (`bun:sqlite`)

Below is a realistic local persistent driver powered by `bun:sqlite` in WAL mode. It supports `delay`, `deduplication`, `jobLookup`, `deadLetter`, `stats`, and transactional `enqueueBatch()`, **honestly declares `priority: false`** (throwing `QueueCapabilityError` if `priority` is passed), and passes the official `@sunxjs/queue/testing` contract suite shown at the end of this page:

```ts
// sqlite-queue-driver.ts
import { Database } from "bun:sqlite";
import {
  QueueCapabilityError,
  QueueStoppedError,
  systemQueueClock,
  type DriverConsumeOptions,
  type DriverDeadLetterRecord,
  type DriverDelivery,
  type DriverEnqueueResult,
  type DriverJobEnvelope,
  type DriverJobRecord,
  type DriverNackOptions,
  type DriverSubscription,
  type JobStatus,
  type ListDeadLettersOptions,
  type QueueClock,
  type QueueDriver,
  type QueueDriverCapabilities,
  type QueueStats,
  type QueueTimerHandle,
} from "@sunxjs/queue";

export interface SqliteQueueDriverOptions {
  /** SQLite path, defaults to `":memory:"` (pass e.g. `"./data/jobs.sqlite"` in production). */
  readonly filename?: string;
  /** Consumer polling interval in milliseconds, defaults to `25`. */
  readonly pollIntervalMs?: number;
  /** Injectable clock for 0ms deterministic unit testing. */
  readonly clock?: QueueClock;
}

const SQLITE_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  priority: false, // Honestly declared: this driver preserves FIFO order without priority preemption
  deduplication: true,
  jobLookup: true,
  deadLetter: true,
  stats: true,
  nativeRetry: false,
});

interface JobRow {
  id: string;
  queue: string;
  name: string;
  payload: string;
  headers: string;
  status: JobStatus;
  attempt: number;
  max_attempts: number;
  delay_ms: number;
  backoff: string | null;
  timeout: number | null;
  created_at: number;
  available_at: number;
  started_at: number | null;
  finished_at: number | null;
  failed_reason: string | null;
}

interface DeadLetterRow {
  id: string;
  queue: string;
  name: string;
  payload: string;
  headers: string;
  attempts: number;
  max_attempts: number;
  reason: string;
  failed_at: number;
  created_at: number;
}

export class SqliteQueueDriver implements QueueDriver {
  readonly name = "sqlite";
  readonly capabilities: QueueDriverCapabilities = SQLITE_CAPABILITIES;

  readonly #db: Database;
  readonly #clock: QueueClock;
  readonly #pollIntervalMs: number;
  readonly #pausedQueues = new Set<string>();
  readonly #subscriptions = new Set<DriverSubscription>();
  #closed = false;

  constructor(options: SqliteQueueDriverOptions = {}) {
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#clock = options.clock ?? systemQueueClock;
    this.#pollIntervalMs = options.pollIntervalMs ?? 25;

    this.#db.run("PRAGMA journal_mode = WAL;");
    this.#db.run("PRAGMA busy_timeout = 5000;");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS queue_jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        queue TEXT NOT NULL,
        name TEXT NOT NULL,
        payload TEXT NOT NULL,
        headers TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        delay_ms INTEGER NOT NULL DEFAULT 0,
        backoff TEXT,
        timeout INTEGER,
        created_at INTEGER NOT NULL,
        available_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        failed_reason TEXT,
        UNIQUE(queue, id)
      );
      CREATE INDEX IF NOT EXISTS idx_queue_jobs_poll
        ON queue_jobs(queue, status, available_at, seq);

      CREATE TABLE IF NOT EXISTS queue_dedup (
        queue TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (queue, dedup_key)
      );

      CREATE TABLE IF NOT EXISTS queue_dead_letters (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        queue TEXT NOT NULL,
        name TEXT NOT NULL,
        payload TEXT NOT NULL,
        headers TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        reason TEXT NOT NULL,
        failed_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(queue, id)
      );
    `);
  }

  #assertOpen(): void {
    if (this.#closed) throw new QueueStoppedError("SqliteQueueDriver is closed.");
  }

  #enqueueOneSync(job: DriverJobEnvelope): DriverEnqueueResult {
    if (job.priority !== undefined) {
      throw new QueueCapabilityError(this.name, "priority", job.queue);
    }

    const now = this.#clock.now();
    if (job.deduplicationKey !== undefined) {
      const existing = this.#db
        .query<{ job_id: string; expires_at: number | null }, [string, string]>(
          "SELECT job_id, expires_at FROM queue_dedup WHERE queue = ? AND dedup_key = ?",
        )
        .get(job.queue, job.deduplicationKey);

      if (existing && (existing.expires_at === null || existing.expires_at > now)) {
        return Object.freeze({ id: existing.job_id, deduplicated: true });
      }

      const expiresAt =
        job.deduplicationTtlMs !== undefined ? now + job.deduplicationTtlMs : null;
      this.#db.run(
        `INSERT OR REPLACE INTO queue_dedup (queue, dedup_key, job_id, expires_at)
         VALUES (?, ?, ?, ?)`,
        [job.queue, job.deduplicationKey, job.id, expiresAt],
      );
    }

    const delayMs = Math.max(0, job.delayMs);
    const status: JobStatus = delayMs > 0 ? "delayed" : "waiting";
    const availableAt = now + delayMs;

    this.#db.run(
      `INSERT INTO queue_jobs (
         id, queue, name, payload, headers, status, attempt, max_attempts,
         delay_ms, backoff, timeout, created_at, available_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        job.id,
        job.queue,
        job.name,
        job.payload,
        JSON.stringify(job.headers),
        status,
        job.attempt,
        job.maxAttempts,
        delayMs,
        job.backoff ? JSON.stringify(job.backoff) : null,
        job.timeout ?? null,
        job.createdAt,
        availableAt,
      ],
    );

    return Object.freeze({ id: job.id, deduplicated: false });
  }

  async enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult> {
    this.#assertOpen();
    return this.#db.transaction(() => this.#enqueueOneSync(job))();
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    const runBatch = this.#db.transaction((items: readonly DriverJobEnvelope[]) =>
      items.map((item) => this.#enqueueOneSync(item)),
    );
    return Object.freeze(runBatch(jobs));
  }

  async consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription> {
    this.#assertOpen();
    const concurrency = Math.max(1, options.concurrency);
    const intervalMs = options.pollIntervalMs ?? this.#pollIntervalMs;

    let paused = false;
    let closed = false;
    let inFlight = 0;
    let timer: QueueTimerHandle | undefined;
    const activePromises = new Set<Promise<void>>();

    const claimNext = (): JobRow | undefined => {
      const now = this.#clock.now();
      return this.#db.transaction(() => {
        const row = this.#db
          .query<JobRow, [string, number]>(
            `SELECT * FROM queue_jobs
             WHERE queue = ? AND status IN ('waiting', 'delayed') AND available_at <= ?
             ORDER BY available_at ASC, seq ASC
             LIMIT 1`,
          )
          .get(queue, now);
        if (!row) return undefined;

        const nextAttempt = row.attempt + 1;
        this.#db.run(
          `UPDATE queue_jobs SET status = 'active', attempt = ?, started_at = ?
           WHERE queue = ? AND id = ?`,
          [nextAttempt, now, queue, row.id],
        );
        return { ...row, status: "active" as const, attempt: nextAttempt, started_at: now };
      })();
    };

    const dispatch = (row: JobRow): void => {
      inFlight += 1;
      let settled = false;

      const delivery: DriverDelivery = Object.freeze({
        id: row.id,
        queue: row.queue,
        name: row.name,
        payload: row.payload,
        headers: Object.freeze(JSON.parse(row.headers) as Record<string, string>),
        attempt: row.attempt,
        maxAttempts: row.max_attempts,
        ...(row.backoff ? { backoff: JSON.parse(row.backoff) } : {}),
        ...(row.timeout !== null ? { timeout: row.timeout } : {}),
        createdAt: row.created_at,

        ack: async () => {
          if (settled || this.#closed) return;
          settled = true;
          this.#db.run(
            `UPDATE queue_jobs SET status = 'completed', finished_at = ?
             WHERE queue = ? AND id = ?`,
            [this.#clock.now(), row.queue, row.id],
          );
        },

        nack: async (nackOpts: DriverNackOptions) => {
          if (settled || this.#closed) return;
          settled = true;
          const now = this.#clock.now();
          const reason = nackOpts.reason ?? "Job failed";

          if (nackOpts.requeue) {
            const delayMs = Math.max(0, nackOpts.delayMs ?? 0);
            const nextStatus: JobStatus = delayMs > 0 ? "delayed" : "waiting";
            this.#db.run(
              `UPDATE queue_jobs
               SET status = ?, delay_ms = ?, available_at = ?, failed_reason = ?
               WHERE queue = ? AND id = ?`,
              [nextStatus, delayMs, now + delayMs, reason, row.queue, row.id],
            );
            return;
          }

          if (nackOpts.deadLetter) {
            this.#db.transaction(() => {
              this.#db.run(
                `UPDATE queue_jobs
                 SET status = 'dead-lettered', finished_at = ?, failed_reason = ?
                 WHERE queue = ? AND id = ?`,
                [now, reason, row.queue, row.id],
              );
              this.#db.run(
                `INSERT OR REPLACE INTO queue_dead_letters (
                   id, queue, name, payload, headers, attempts, max_attempts,
                   reason, failed_at, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  row.id,
                  row.queue,
                  row.name,
                  row.payload,
                  row.headers,
                  row.attempt,
                  row.max_attempts,
                  reason,
                  now,
                  row.created_at,
                ],
              );
            })();
            return;
          }

          this.#db.run(
            `UPDATE queue_jobs SET status = 'failed', finished_at = ?, failed_reason = ?
             WHERE queue = ? AND id = ?`,
            [now, reason, row.queue, row.id],
          );
        },
      });

      const task = Promise.resolve()
        .then(() => handler(delivery))
        .catch(() => {})
        .finally(() => {
          inFlight -= 1;
          activePromises.delete(task);
          if (!closed && !this.#closed) scheduleTick(0);
        });
      activePromises.add(task);
    };

    const tick = (): void => {
      timer = undefined;
      if (closed || this.#closed) return;
      if (!paused && !this.#pausedQueues.has(queue)) {
        while (inFlight < concurrency) {
          const next = claimNext();
          if (!next) break;
          dispatch(next);
        }
      }
      if (!closed && !this.#closed) scheduleTick(intervalMs);
    };

    const scheduleTick = (delay: number): void => {
      if (timer !== undefined || closed || this.#closed) return;
      timer = this.#clock.setTimeout(tick, delay);
      timer.unref?.();
    };

    scheduleTick(0);

    const subscription: DriverSubscription = {
      pause: () => {
        paused = true;
      },
      resume: () => {
        paused = false;
        scheduleTick(0);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) {
          this.#clock.clearTimeout(timer);
          timer = undefined;
        }
        this.#subscriptions.delete(subscription);
        await Promise.allSettled(activePromises);
      },
    };

    this.#subscriptions.add(subscription);
    return subscription;
  }

  async getJob(queue: string, id: string): Promise<DriverJobRecord | undefined> {
    this.#assertOpen();
    const row = this.#db
      .query<JobRow, [string, string]>("SELECT * FROM queue_jobs WHERE queue = ? AND id = ?")
      .get(queue, id);
    if (!row) return undefined;

    return Object.freeze({
      id: row.id,
      queue: row.queue,
      name: row.name,
      payload: row.payload,
      headers: Object.freeze(JSON.parse(row.headers) as Record<string, string>),
      status: row.status,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      ...(row.delay_ms > 0 ? { delayMs: row.delay_ms } : {}),
      createdAt: row.created_at,
      availableAt: row.available_at,
      ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
      ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
      ...(row.failed_reason !== null ? { failedReason: row.failed_reason } : {}),
    });
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    return this.#db.transaction(() => {
      this.#db.run("DELETE FROM queue_dedup WHERE queue = ? AND job_id = ?", [queue, id]);
      const result = this.#db.run("DELETE FROM queue_jobs WHERE queue = ? AND id = ?", [queue, id]);
      return result.changes > 0;
    })();
  }

  async getStats(queue: string): Promise<QueueStats> {
    this.#assertOpen();
    const rows = this.#db
      .query<{ status: JobStatus; count: number }, [string]>(
        "SELECT status, COUNT(*) as count FROM queue_jobs WHERE queue = ? GROUP BY status",
      )
      .all(queue);

    const counts: Record<JobStatus, number> = {
      waiting: 0,
      delayed: 0,
      active: 0,
      completed: 0,
      failed: 0,
      "dead-lettered": 0,
    };
    for (const row of rows) counts[row.status] = row.count;

    const dlqRow = this.#db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) as count FROM queue_dead_letters WHERE queue = ?",
      )
      .get(queue);

    return Object.freeze({
      queue,
      waiting: counts.waiting,
      delayed: counts.delayed,
      active: counts.active,
      completed: counts.completed,
      failed: counts.failed,
      deadLettered: dlqRow?.count ?? 0,
      paused: this.#pausedQueues.has(queue),
    });
  }

  async listDeadLetters(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    this.#assertOpen();
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;
    const rows = this.#db
      .query<DeadLetterRow, [string, number, number]>(
        `SELECT * FROM queue_dead_letters
         WHERE queue = ? ORDER BY failed_at DESC, seq DESC LIMIT ? OFFSET ?`,
      )
      .all(queue, limit, offset);

    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          id: row.id,
          queue: row.queue,
          name: row.name,
          payload: row.payload,
          headers: Object.freeze(JSON.parse(row.headers) as Record<string, string>),
          attempts: row.attempts,
          maxAttempts: row.max_attempts,
          reason: row.reason,
          failedAt: row.failed_at,
          createdAt: row.created_at,
        }),
      ),
    );
  }

  async replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    return this.#db.transaction(() => {
      const dlq = this.#db
        .query<DeadLetterRow, [string, string]>(
          "SELECT * FROM queue_dead_letters WHERE queue = ? AND id = ?",
        )
        .get(queue, id);
      if (!dlq) return false;

      this.#db.run("DELETE FROM queue_dead_letters WHERE queue = ? AND id = ?", [queue, id]);
      this.#db.run(
        `INSERT OR REPLACE INTO queue_jobs (
           id, queue, name, payload, headers, status, attempt, max_attempts,
           delay_ms, created_at, available_at, started_at, finished_at, failed_reason
         ) VALUES (?, ?, ?, ?, ?, 'waiting', 0, ?, 0, ?, ?, NULL, NULL, NULL)`,
        [dlq.id, dlq.queue, dlq.name, dlq.payload, dlq.headers, dlq.max_attempts, dlq.created_at, now],
      );
      return true;
    })();
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    this.#assertOpen();
    const result = this.#db.run("DELETE FROM queue_dead_letters WHERE queue = ?", [queue]);
    return result.changes;
  }

  async pause(queue: string): Promise<void> {
    this.#pausedQueues.add(queue);
  }

  async resume(queue: string): Promise<void> {
    this.#pausedQueues.delete(queue);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([...this.#subscriptions].map((sub) => sub.close()));
    this.#db.close();
  }
}
```

---

## 3. Custom Serializers (`QueueSerializer`)

Drivers store payloads strictly as strings. The default `JsonQueueSerializer` rejects top-level `undefined`, functions, symbols, circular references, and `BigInt` with `QueueSerializationError`.

Implementing `QueueSerializer` lets you add **payload size guards**, **transparent Gzip compression**, or **schema validation** without changing any producer or processor:

```ts
// bounded-compressed-serializer.ts
import {
  JsonQueueSerializer,
  QueueSerializationError,
  type QueueSerializer,
} from "@sunxjs/queue";

const GZIP_PREFIX = "gz:";

/**
 * Production serializer wrapper:
 * 1. Enforces a strict byte-size ceiling so oversized payloads cannot blow up broker memory;
 * 2. Automatically compresses large payloads with Bun.gzipSync and inflates transparently on read.
 */
export class BoundedCompressedSerializer implements QueueSerializer {
  readonly #json = new JsonQueueSerializer();
  readonly #maxBytes: number;
  readonly #compressThresholdBytes: number;

  constructor(options: { maxBytes?: number; compressThresholdBytes?: number } = {}) {
    this.#maxBytes = options.maxBytes ?? 256 * 1024; // 256 KB ceiling by default
    this.#compressThresholdBytes = options.compressThresholdBytes ?? 4 * 1024; // compress >= 4 KB
  }

  serialize(value: unknown): string {
    const raw = this.#json.serialize(value);
    const bytes = Buffer.byteLength(raw, "utf8");
    if (bytes > this.#maxBytes) {
      throw new QueueSerializationError(
        "serialize",
        `Job payload size (${bytes} bytes) exceeds maxBytes limit (${this.#maxBytes} bytes).`,
      );
    }

    if (bytes >= this.#compressThresholdBytes) {
      const compressed = Bun.gzipSync(Buffer.from(raw, "utf8"));
      return `${GZIP_PREFIX}${Buffer.from(compressed).toString("base64")}`;
    }
    return raw;
  }

  deserialize<T = unknown>(raw: string): T {
    if (typeof raw !== "string") {
      throw new QueueSerializationError("deserialize", "Serialized payload must be a string.");
    }
    if (raw.startsWith(GZIP_PREFIX)) {
      try {
        const compressed = Buffer.from(raw.slice(GZIP_PREFIX.length), "base64");
        const inflated = new TextDecoder().decode(Bun.gunzipSync(compressed));
        return this.#json.deserialize<T>(inflated);
      } catch (cause) {
        if (cause instanceof QueueSerializationError) throw cause;
        throw new QueueSerializationError("deserialize", "Failed to decompress job payload.", {
          cause,
        });
      }
    }
    return this.#json.deserialize<T>(raw);
  }
}

// Wire into QueueModule:
// QueueModule.forRoot({ serializer: new BoundedCompressedSerializer({ maxBytes: 128 * 1024 }) })
```

---

## 4. Observers (`QueueObserver`) & Deterministic Clock (`QueueClock`)

### Custom Metrics & Alerting Observer (`QueueObserver`)

`QueueObserver.record(observation: QueueObservation)` receives all 7 frozen observation kinds (`enqueued`, `started`, `completed`, `retrying`, `failed`, `deadLettered`, `timedOut`). Sync and async errors are fully isolated by the runtime:

```ts
import type { QueueObservation, QueueObserver } from "@sunxjs/queue";

export class QueueAlertObserver implements QueueObserver {
  readonly completedByQueue = new Map<string, number>();

  constructor(private readonly notifyOps: (text: string) => Promise<void>) {}

  async record(obs: QueueObservation): Promise<void> {
    if (obs.kind === "completed") {
      this.completedByQueue.set(obs.queue, (this.completedByQueue.get(obs.queue) ?? 0) + 1);
      return;
    }

    if (obs.kind === "deadLettered" || obs.kind === "timedOut") {
      await this.notifyOps(
        `[ALERT] ${obs.kind} queue=${obs.queue} job=${obs.jobName} (${obs.jobId}) reason=${obs.reason ?? "unknown"}`,
      );
    }
  }
}
```

### Injectable Virtual Clock (`QueueClock`): 0ms Deterministic Tests

Instead of waiting on real `Bun.sleep()` calls to test a 60-second delayed job or exponential backoff retries, implement `QueueClock` (default: `SystemQueueClock` / `systemQueueClock`) and inject it into both your driver and `createQueueManager()`:

```ts
// fake-queue-clock.ts
import type { QueueClock, QueueTimerHandle } from "@sunxjs/queue";

const TIMER_ID = Symbol("fake-timer-id");

interface TimerEntry {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export class FakeQueueClock implements QueueClock {
  #now: number;
  #mono = 0;
  #nextId = 1;
  readonly #timers = new Map<number, TimerEntry>();

  constructor(initialNow = 1_700_000_000_000) {
    this.#now = initialNow;
  }

  now(): number {
    return this.#now;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, delayMs: number): QueueTimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, {
      id,
      dueAt: this.#now + Math.max(0, delayMs),
      callback,
      cancelled: false,
    });
    return {
      unref() {},
      [TIMER_ID]: id,
    } as unknown as QueueTimerHandle;
  }

  clearTimeout(handle: QueueTimerHandle): void {
    const id = (handle as Record<symbol, number | undefined>)[TIMER_ID];
    if (id === undefined) return;
    const entry = this.#timers.get(id);
    if (entry) {
      entry.cancelled = true;
      this.#timers.delete(id);
    }
  }

  /** Advances virtual time in due-time order, flushing microtasks between timers. */
  async advance(ms: number): Promise<void> {
    const target = this.#now + Math.max(0, ms);
    while (true) {
      let next: TimerEntry | undefined;
      for (const timer of this.#timers.values()) {
        if (timer.cancelled) continue;
        if (
          timer.dueAt <= target &&
          (!next || timer.dueAt < next.dueAt || (timer.dueAt === next.dueAt && timer.id < next.id))
        ) {
          next = timer;
        }
      }
      if (!next) break;
      const delta = Math.max(0, next.dueAt - this.#now);
      this.#now = next.dueAt;
      this.#mono += delta;
      this.#timers.delete(next.id);
      next.callback();
      await flushMicrotasks();
    }
    if (target > this.#now) {
      this.#mono += target - this.#now;
      this.#now = target;
    }
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}
```

Test a 60-second delayed job plus a 5-second exponential retry in **0ms** with `bun:test`:

```ts
// retry-clock.test.ts
import { expect, test } from "bun:test";
import { createQueueManager, MemoryQueueDriver } from "@sunxjs/queue";
import { FakeQueueClock } from "./fake-queue-clock.ts";

test("60s delayed job with exponential retry runs deterministically in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });
  await using manager = createQueueManager({ driver, ownsDriver: true, clock });

  const attempts: number[] = [];
  manager.registerWorker(
    "billing",
    async (job) => {
      attempts.push(job.attempt);
      if (job.attempt === 1) throw new Error("transient failure");
    },
    {
      maxAttempts: 2,
      backoff: { type: "exponential", delayMs: 5_000 },
    },
  );

  await manager.start();
  await manager.queue("billing").enqueue("sync", { ok: true }, { delayMs: 60_000 });

  await clock.advance(59_999);
  expect(attempts).toEqual([]); // Not due yet

  await clock.advance(1);
  expect(attempts).toEqual([1]); // Fires at exactly 60_000ms and fails attempt 1

  await clock.advance(5_000);
  expect(attempts).toEqual([1, 2]); // Retries after 5_000ms backoff and succeeds
});
```

---

## 5. Official Driver Contract Test Suite (`@sunxjs/queue/testing`)

Passing `verifyQueueDriverContract(driver, options?)` guarantees your custom `QueueDriver` obeys the exact same behavioral semantics as every built-in driver.

### Capability-Adaptive Verification (9 Automated Suites)

`verifyQueueDriverContract()` reads `driver.capabilities` and automatically adapts every assertion:

1. **Basic enqueue, consume & `ack()`**: verifies job name, payload, header forwarding, and 1-based `attempt`.
2. **Retry & `nack({ requeue: true })`**: verifies `attempt` increments cleanly from `1` to `2`.
3. **Delayed delivery (adapts to `capabilities.delay`)**:
   - When `true`: asserts jobs are not delivered early and arrive once due.
   - When `false`: performs a **negative honesty check**, asserting that `delayMs > 0` throws `QueueCapabilityError`.
4. **Priority ordering** (when `capabilities.priority === true`): asserts lower priority numbers are consumed first.
5. **Deduplication** (when `capabilities.deduplication === true`): asserts a duplicate `deduplicationKey` returns `deduplicated: true` with the same `id` and executes only once.
6. **Job lookup & removal** (when `capabilities.jobLookup === true`): verifies `getJob()` and idempotent `removeJob()`.
7. **Dead-letter lifecycle** (when `capabilities.deadLetter === true`): verifies routing to DLQ, `listDeadLetters()`, `replayDeadLetter()` re-execution, and `purgeDeadLetters()`.
8. **Stats snapshot** (when `capabilities.stats === true`): verifies `getStats()` shape and non-negative counters.
9. **Graceful shutdown** (when `options.close === true`): calls and verifies `driver.close()`.

### `QueueDriverContractOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `queuePrefix` | `string` | Random prefix | Physical queue name prefix to isolate test runs |
| `timeoutMs` | `number` | `2_000` | Maximum wait per assertion in milliseconds |
| `delayMs` | `number` | `40` | Delay duration used by the delayed-delivery test |
| `advanceClock` | `(ms: number) => void \| Promise<void>` | `undefined` | Hook to advance a fake clock for 0ms deterministic contract runs |
| `close` | `boolean` | `false` | Whether to invoke and verify `driver.close()` at the end |

### Complete `bun test` Verification Example

```ts
// sqlite-queue-driver.test.ts — run with: bun test sqlite-queue-driver.test.ts
import { test } from "bun:test";
import { MemoryQueueDriver } from "@sunxjs/queue";
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";
import { FakeQueueClock } from "./fake-queue-clock.ts";
import { SqliteQueueDriver } from "./sqlite-queue-driver.ts";

test("SqliteQueueDriver satisfies official QueueDriver contract", async () => {
  const clock = new FakeQueueClock();
  const driver = new SqliteQueueDriver({
    filename: ":memory:",
    pollIntervalMs: 10,
    clock,
  });

  await verifyQueueDriverContract(driver, {
    timeoutMs: 2_000,
    delayMs: 50,
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("MemoryQueueDriver satisfies contract with FakeQueueClock in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });

  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});
```
