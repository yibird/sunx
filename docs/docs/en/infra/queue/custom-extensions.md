---
title: Interceptors, Events, Errors & Custom Drivers
---

# Interceptors, Events, Errors & Custom Drivers

`@sunxjs/queue` exposes every cross-cutting seam as a small, strongly typed contract: **global interceptors**, **observers and domain events**, a **typed error hierarchy**, **custom serializers**, and **custom queue drivers**.

---

## 1. Global Interceptors (`QueueInterceptor`)

`QueueInterceptor` defines two optional hooks that automatically wrap **both declarative `@Processor` / `@Process` methods and functional `registerWorker()` handlers**:

```ts
export interface QueueEnqueueInterceptorContext {
  readonly queue: string;
  readonly jobName: string;
  readonly headers: Record<string, string>;
}

export interface QueueInterceptor {
  /** Called synchronously before enqueueing; mutate context.headers in place. */
  onEnqueue?(context: QueueEnqueueInterceptorContext): void;
  /** Composed in an onion model around every job execution. */
  wrapExecution?<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T>;
}
```

:::info Strict Fault Isolation for Interceptors

- Exceptions thrown inside `onEnqueue()` are logged and **never block enqueueing**; non-string header values are stripped automatically.
- If `wrapExecution()` throws before calling `next()`, the error is logged and **downstream execution still proceeds**. If it throws after `next()` succeeds, the error is logged without failing the job. **A broken interceptor can never swallow a real handler error.**

:::

### Complete Example: `TenantContextInterceptor`

Propagate multi-tenant `AsyncLocalStorage` context across async queue boundaries automatically:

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

await using manager = createQueueManager({
  interceptors: [createTenantContextInterceptor()],
});

let observedTenant: TenantContext | undefined;
manager.registerWorker<{ reportId: string }>("reports", async (job) => {
  observedTenant = getCurrentTenant();
  console.log("Worker running for tenant:", observedTenant, "report:", job.data.reportId);
});

await manager.start();

await tenantStorage.run({ tenantId: "tenant_acme", actorId: "usr_42" }, async () => {
  await manager.queue<{ reportId: string }>("reports").enqueue("export", {
    reportId: "rep_2026_q4",
  });
});

await Bun.sleep(50);
console.log("Verified restored tenantId:", observedTenant?.tenantId); // "tenant_acme"
```

### Built-in Trace Propagation & Observability Ecosystem

Pair with [`@sunxjs/logger`](/en/ops/logger) and [`@sunxjs/observability`](/en/ops/observability) to propagate W3C `traceparent` and `x-request-id` headers into worker logs and metrics in one line:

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

## 2. Observers (`QueueObserver`) & Domain Events (`QUEUE_EVENTS`)

### Custom Metrics & Alerting Observer (`QueueObserver`)

`QueueObserver.record(observation: QueueObservation)` receives all 7 frozen `QueueObservationKind` events (`enqueued`, `started`, `completed`, `retrying`, `failed`, `deadLettered`, `timedOut`) with `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `delay`, `duration`, `error`, `reason`, and `timestamp`. Both sync and async errors are completely isolated:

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
        `[ALERT] ${obs.kind} queue=${obs.queue} job=${obs.jobName} (${obs.jobId}) duration=${obs.duration ?? 0}ms reason=${obs.reason ?? "unknown"}`,
      );
    }
  }
}
```

### All 9 Domain Events (`QUEUE_EVENTS`)

`QueueManager` publishes 9 frozen domain events to `@sunxjs/core`'s `EVENT_BUS` (dot-separated lowerCamelCase past-tense naming; listener exceptions are fully fault-isolated):

| Constant | Event Name | Payload Type (`QueueEventPayloadMap`) | Key Fields |
|---|---|---|---|
| `QUEUE_EVENTS.JobEnqueued` | `queue.job.enqueued` | `QueueJobEnqueuedEvent` | `queue`, `jobId`, `jobName`, `delay`, `deduplicated`, `timestamp` |
| `QUEUE_EVENTS.JobStarted` | `queue.job.started` | `QueueJobStartedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `startedAt` |
| `QUEUE_EVENTS.JobCompleted` | `queue.job.completed` | `QueueJobCompletedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `duration`, `finishedAt` |
| `QUEUE_EVENTS.JobRetrying` | `queue.job.retrying` | `QueueJobRetryingEvent` | `queue`, `jobId`, `jobName`, `attempt`, `nextAttempt`, `maxAttempts`, `delay`, `reason`, `timestamp` |
| `QUEUE_EVENTS.JobFailed` | `queue.job.failed` | `QueueJobFailedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `duration`, `reason`, `unrecoverable`, `finishedAt` |
| `QUEUE_EVENTS.JobDeadLettered` | `queue.job.deadLettered` | `QueueJobDeadLetteredEvent` | `queue`, `jobId`, `jobName`, `attempts`, `maxAttempts`, `reason`, `failedAt` |
| `QUEUE_EVENTS.JobTimedOut` | `queue.job.timedOut` | `QueueJobTimedOutEvent` | `queue`, `jobId`, `jobName`, `attempt`, `timeout`, `timestamp` |
| `QUEUE_EVENTS.WorkerStarted` | `queue.worker.started` | `QueueWorkerStartedEvent` | `queue`, `concurrency`, `driver`, `timestamp` |
| `QUEUE_EVENTS.WorkerStopped` | `queue.worker.stopped` | `QueueWorkerStoppedEvent` | `queue`, `driver`, `timestamp` |

```ts
import { EVENT_BUS, type EventBus } from "@sunxjs/core";
import { QUEUE_EVENTS, type QueueEventPayloadMap } from "@sunxjs/queue";

function onQueueEvent<K extends keyof QueueEventPayloadMap>(
  events: EventBus,
  event: K,
  listener: (payload: QueueEventPayloadMap[K]) => void,
): void {
  events.on(event, (payload) => listener(payload as QueueEventPayloadMap[K]));
}

const events = app.get<EventBus>(EVENT_BUS);
onQueueEvent(events, QUEUE_EVENTS.JobRetrying, (e) => {
  console.warn(`Retrying ${e.queue}/${e.jobName} (${e.attempt}->${e.nextAttempt}) in ${e.delay}ms`);
});
```

---

## 3. Error Hierarchy (All 11 `QueueError` Classes)

`@sunxjs/queue` exports 1 base class, 10 concrete subclasses, and the `isUnrecoverableError()` predicate. Always branch with `instanceof` and structured properties rather than matching message strings:

| Error Class | Extra Properties | Typical Cause |
|---|---|---|
| `QueueError` | — | Base class for all queue errors |
| `QueueConfigurationError` | — | Invalid module/driver/backoff options, or missing optional peer dependency (`bullmq` / `rabbitmq-client`) |
| `QueueDefinitionError` | — | Invalid `@Processor`/`@Process` target, invalid queue/job name/`jobId`/headers, processor with no `@Process` methods, or unmatched route |
| `QueueDriverError` | `driver?`, `operation?`, `queue?`, `cause?` | Underlying driver failure during enqueue, consume, ack/nack, lookup, connection handling, or `maxWaitingJobs` overflow |
| `QueueSerializationError` | `operation: "serialize" \| "deserialize"`, `cause?` | Payload serialization/deserialization failure (`undefined`, circular reference, `BigInt`, invalid JSON) |
| `QueueCapabilityError` | `driver`, `capability`, `queue?` | Requesting `delay`, `priority`, `deduplication`, `jobLookup`, `deadLetter`, or `stats` when the driver declares `false` |
| `QueueTimeoutError` | `queue`, `jobId`, `timeout` | Execution exceeded `timeout` (also passed as `job.signal.reason`) |
| `QueueNotFoundError` | `queue`, `jobId?` | Requested queue or job does not exist |
| `QueueStoppedError` | — | Enqueueing, registering, replaying DLQ, or starting while `"stopping"` / `"stopped"`; also `job.signal.reason` on shutdown abort |
| `DuplicateProcessorError` | `queue`, `jobName` | Duplicate handler registered for the same `(queue, jobName)` pair (including `"*"`) |
| `UnrecoverableJobError` | `unrecoverable: true` | Permanent failure that skips remaining retries and routes straight to DLQ (checked via `isUnrecoverableError()`) |

```ts
import { QueueCapabilityError, QueueDriverError, QueueStoppedError } from "@sunxjs/queue";

try {
  await ordersQueue.enqueue("sync", payload, { priority: 1 });
} catch (error) {
  if (error instanceof QueueCapabilityError) {
    console.error(`Driver "${error.driver}" does not support "${error.capability}"`);
  } else if (error instanceof QueueStoppedError) {
    console.warn("Queue is shutting down; return HTTP 503");
  } else if (error instanceof QueueDriverError) {
    console.error(`Driver "${error.driver}" failed on ${error.operation}:`, error.cause);
  } else {
    throw error;
  }
}
```

---

## 4. Custom Serializers (`QueueSerializer`)

Drivers store payloads strictly as strings. The default `JsonQueueSerializer` rejects top-level `undefined`, functions, symbols, circular references, and `BigInt` with `QueueSerializationError`. Implement `QueueSerializer` to enforce **size limits**, **transparent compression**, or **schema validation**:

```ts
// bounded-compressed-serializer.ts
import {
  JsonQueueSerializer,
  QueueSerializationError,
  type QueueSerializer,
} from "@sunxjs/queue";

const GZIP_PREFIX = "gz:";

export class BoundedCompressedSerializer implements QueueSerializer {
  readonly #json = new JsonQueueSerializer();
  readonly #maxBytes: number;
  readonly #compressThresholdBytes: number;

  constructor(options: { maxBytes?: number; compressThresholdBytes?: number } = {}) {
    this.#maxBytes = options.maxBytes ?? 256 * 1024;
    this.#compressThresholdBytes = options.compressThresholdBytes ?? 4 * 1024;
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
```

---

## 5. Custom Queue Drivers (`QueueDriver`)

To persist jobs in SQLite, PostgreSQL (`FOR UPDATE SKIP LOCKED`), AWS SQS, or NATS JetStream, implement `QueueDriver` and automatically inherit `@Processor` discovery, lazy job scopes, interceptors, backoff retries, and graceful draining.

### Core Contract Checklist

| Member | Required | Semantics |
|---|---|---|
| `name` | Yes | Driver identifier (e.g. `"sqlite"`) for logs, events, and diagnostics |
| `capabilities` | Yes | Frozen `QueueDriverCapabilities` declaring **honest** support for every feature |
| `enqueue(job)` | Yes | Persists `DriverJobEnvelope` (`payload` already serialized to `string`), returning `{ id, deduplicated? }` |
| `consume(queue, handler, options)` | Yes | Pulls jobs up to `options.concurrency`, invokes `handler(delivery)`, returns `DriverSubscription` |
| `DriverDelivery` | — | 1-based `attempt`; idempotent `ack()` and `nack({ requeue, delay, deadLetter, reason, error, unrecoverable })` |
| `DriverSubscription` | — | `close()` stops pulling new jobs and awaits all in-flight callbacks; optional `pause()` / `resume()` |
| `enqueueBatch?` | Optional | Batch optimization (e.g. SQLite transaction or Redis pipeline); falls back sequentially if omitted |
| `getJob?` / `removeJob?` | Conditional | Required when `capabilities.jobLookup === true` |
| `listDeadLetters?` / `replayDeadLetter?` / `purgeDeadLetters?` | Conditional | Required when `capabilities.deadLetter === true` |
| `getStats?` | Conditional | Required when `capabilities.stats === true` |
| `pause?` / `resume?` / `close?` | Optional | Queue-level pause/resume and resource cleanup |

:::tip When to Declare `nativeRetry: true`

Only set `nativeRetry: true` when the backing engine **itself increments attempt counts, schedules backoff delays, and renews leases** (like BullMQ). For almost every custom database or broker driver (SQLite, PostgreSQL, SQS), keep `nativeRetry: false` and let `QueueManager` compute backoff and invoke `delivery.nack({ requeue: true, delay })`.

:::

### Complete Example: Durable `SqliteQueueDriver` (`bun:sqlite`)

This WAL-mode SQLite driver supports `delay`, `deduplication`, `jobLookup`, `deadLetter`, `stats`, and transactional `enqueueBatch()`, honestly declares `priority: false`, and passes the official `@sunxjs/queue/testing` contract suite in the next chapter:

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
  readonly filename?: string;
  readonly pollInterval?: number;
  readonly clock?: QueueClock;
}

const SQLITE_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  priority: false,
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
  delay: number;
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
  readonly #pollInterval: number;
  readonly #pausedQueues = new Set<string>();
  readonly #subscriptions = new Set<DriverSubscription>();
  #closed = false;

  constructor(options: SqliteQueueDriverOptions = {}) {
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#clock = options.clock ?? systemQueueClock;
    this.#pollInterval = options.pollInterval ?? 25;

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
        delay INTEGER NOT NULL DEFAULT 0,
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

      const expiresAt = job.deduplicationTtl !== undefined ? now + job.deduplicationTtl : null;
      this.#db.run(
        "INSERT OR REPLACE INTO queue_dedup (queue, dedup_key, job_id, expires_at) VALUES (?, ?, ?, ?)",
        [job.queue, job.deduplicationKey, job.id, expiresAt],
      );
    }

    const delay = Math.max(0, job.delay);
    const status: JobStatus = delay > 0 ? "delayed" : "waiting";
    this.#db.run(
      `INSERT INTO queue_jobs (
         id, queue, name, payload, headers, status, attempt, max_attempts,
         delay, backoff, timeout, created_at, available_at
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
        delay,
        job.backoff ? JSON.stringify(job.backoff) : null,
        job.timeout ?? null,
        job.createdAt,
        now + delay,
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
    const interval = options.pollInterval ?? this.#pollInterval;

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
             ORDER BY available_at ASC, seq ASC LIMIT 1`,
          )
          .get(queue, now);
        if (!row) return undefined;

        const nextAttempt = row.attempt + 1;
        this.#db.run(
          "UPDATE queue_jobs SET status = 'active', attempt = ?, started_at = ? WHERE queue = ? AND id = ?",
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
            "UPDATE queue_jobs SET status = 'completed', finished_at = ? WHERE queue = ? AND id = ?",
            [this.#clock.now(), row.queue, row.id],
          );
        },
        nack: async (nackOpts: DriverNackOptions) => {
          if (settled || this.#closed) return;
          settled = true;
          const now = this.#clock.now();
          const reason = nackOpts.reason ?? "Job failed";

          if (nackOpts.requeue) {
            const delay = Math.max(0, nackOpts.delay ?? 0);
            const nextStatus: JobStatus = delay > 0 ? "delayed" : "waiting";
            this.#db.run(
              "UPDATE queue_jobs SET status = ?, delay = ?, available_at = ?, failed_reason = ? WHERE queue = ? AND id = ?",
              [nextStatus, delay, now + delay, reason, row.queue, row.id],
            );
            return;
          }

          if (nackOpts.deadLetter) {
            this.#db.transaction(() => {
              this.#db.run(
                "UPDATE queue_jobs SET status = 'dead-lettered', finished_at = ?, failed_reason = ? WHERE queue = ? AND id = ?",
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
            "UPDATE queue_jobs SET status = 'failed', finished_at = ?, failed_reason = ? WHERE queue = ? AND id = ?",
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
      if (!closed && !this.#closed) scheduleTick(interval);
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
      ...(row.delay > 0 ? { delay: row.delay } : {}),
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
        "SELECT * FROM queue_dead_letters WHERE queue = ? ORDER BY failed_at DESC, seq DESC LIMIT ? OFFSET ?",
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
           delay, created_at, available_at, started_at, finished_at, failed_reason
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

## Next Steps

- **[Contract Testing](/en/infra/queue/testing)**: Validate custom drivers with `verifyQueueDriverContract()` and test long delays/retries in 0ms using `FakeQueueClock`.
