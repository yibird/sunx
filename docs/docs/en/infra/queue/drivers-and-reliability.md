# Drivers, Retries & DLQ

Shipping a background queue to production comes down to three engineering fundamentals: **picking the right driver without falling for fake compatibility**, **separating transient retries from permanent business failures**, and **protecting every in-flight job across timeouts, dead letters, and rolling deploys**.

## Honest Capability Matrix & 4-Driver Comparison

Message brokers have fundamentally different data models — Redis Streams are append-only logs without priority preemption, and AMQP 0-9-1 cannot look up or remove an arbitrary job by ID.

`@sunx/queue` enforces **Honest Capabilities**: every `QueueDriver` exposes a frozen `capabilities: QueueDriverCapabilities` object. Requesting any feature where `capabilities.<cap> === false` (such as passing `priority` on `RedisQueueDriver`, or calling `getJob()` / passing `jobId` on `RabbitMQQueueDriver`) **immediately throws `QueueCapabilityError` (`SXQ8005`)** instead of silently ignoring or faking behavior.

| Driver | Import Subpath | Third-Party Deps | `delay` | `priority` | `deduplication` | `jobLookup` | `deadLetter` | `stats` | `nativeRetry` | Best For |
|---|---|---|---|---|---|---|---|---|---|---|
| `MemoryQueueDriver` | `@sunx/queue` | None | Yes | Yes | Yes | Yes | Yes | Yes | No (managed) | Local dev, single-node scripts, 0ms deterministic unit tests with a virtual clock |
| `RedisQueueDriver` | `@sunx/queue/redis` | None (Bun 1.4+ native `Bun.RedisClient`) | Yes (ZSET + Lua) | **No** (honest) | Yes (`SET NX PX`) | Yes (Hash) | Yes (DLQ Stream) | Yes | No (managed) | Zero-dependency lightweight distributed queues on Redis / Valkey |
| `BullMQQueueDriver` | `@sunx/queue/bullmq` | Optional `bullmq >=5.0.0` | Yes | Yes | Yes | Yes | Yes (failed replay) | Yes | **Yes** (atomic Lua retry) | Priority queues + existing Redis/BullMQ ecosystem & dashboards |
| `RabbitMQQueueDriver` | `@sunx/queue/rabbitmq` | Optional `amqplib >=0.10.0` | Opt-in (`x-delayed-message` / `ttl-dlx`) | Opt-in (`maxPriority > 0`) | **No** (honest) | **No** (honest) | Yes (DLX + DLQ) | Yes | No (managed) | Existing AMQP 0-9-1 brokers needing Exchange/RoutingKey routing & protocol backpressure |

### `QueueDriverCapabilities` Breakdown

| Capability | Meaning | Behavior When `false` |
|---|---|---|
| `delay` | Supports `enqueue(..., { delayMs > 0 })` delayed delivery | Throws `QueueCapabilityError` on `delayMs > 0` (managed retry backoff automatically falls back to an interruptible in-process wait) |
| `priority` | Supports `enqueue(..., { priority })` ordering (smaller integer = higher priority) | Throws `QueueCapabilityError` when `priority` is passed |
| `deduplication` | Supports `jobId` (`deduplicationKey`) deduplication returning `deduplicated: true` | Throws `QueueCapabilityError` when `jobId` is passed |
| `jobLookup` | Supports random-access `getJob(id)` and `removeJob(id)` | Throws `QueueCapabilityError` on `getJob()` / `removeJob()` |
| `deadLetter` | Supports DLQ storage plus `listDeadLetters()`, `replayDeadLetter()`, and `purgeDeadLetters()` | Throws `QueueCapabilityError` on DLQ methods; terminal failures remain `failed` |
| `stats` | Supports real-time `getStats()` snapshots | Throws `QueueCapabilityError` on `getStats()` |
| `nativeRetry` | Indicates the driver natively owns retry scheduling and lock renewal (e.g. BullMQ's Redis Lua engine) | When `true`, the runtime runs a single attempt per delivery without duplicating managed backoff delays |

## Production Driver Configurations

### 1. `RedisQueueDriver` (`@sunx/queue/redis`, Zero Third-Party Deps)

Built directly on Bun 1.4+'s native `Bun.RedisClient` and Redis Streams Consumer Groups — no `ioredis` or `node-redis` required. Under the hood it provides:

- **Three `EVALSHA`-cached atomic Lua scripts** (with automatic `NOSCRIPT` fallback):
  - `PROMOTE_DELAYED_LUA`: Atomically promotes due delayed jobs from the delayed ZSET into the main Stream.
  - `START_JOB_LUA`: Combines `HGET` + `HSET` + `HINCRBY` (or orphaned-entry `XACK` + `XDEL`) into 1 RTT.
  - `ACK_JOB_LUA`: Combines terminal status update/cleanup, bounded eviction, stats update, and `XACK` + `XDEL` into 1 RTT.
- **Crash recovery (`XAUTOCLAIM`)**: Periodically scans pending entries (every `claimIntervalMs`) and reclaims messages idle longer than `claimIdleMs` after worker crashes.
- **Bounded Redis memory protection**:
  - `removeOnComplete` (default `false`): Set `true` to delete finished job records from `{prefix}:{queue}:jobs` immediately.
  - `maxCompletedJobs` (default `10_000`) & `completedJobTtlMs` (default `86_400_000`, 24h; `0` disables TTL-based expiry): Automatically evicts oldest and expired terminal records via `{prefix}:{queue}:completed`.
  - `maxDeadLetters` (default `10_000`): Caps `{prefix}:{queue}:dlq` using `XADD ... MAXLEN ~ <maxDeadLetters>`.

```ts
import { RedisQueueDriver } from "@sunx/queue/redis";

// Option A: Driver creates and owns its internal Bun.RedisClient (driver.ownsClient === true)
const redisDriver = new RedisQueueDriver({
  url: process.env.REDIS_URL!,
  keyPrefix: "prod:queue",          // default "sunx:queue"
  consumerGroup: "billing-workers", // default "sunx-workers"
  consumerName: `pod-${process.env.HOSTNAME ?? "local"}`,
  pollIntervalMs: 50,               // default 50ms
  claimIdleMs: 30_000,              // PEL reclaim threshold, default 30_000ms
  claimIntervalMs: 5_000,           // XAUTOCLAIM sweep interval, default 5_000ms
  promoteBatchSize: 100,            // delayed promotion batch size, default 100
  defaultDeduplicationTtlMs: 86_400_000, // default 24h
  removeOnComplete: false,          // set true for high-throughput queues that don't query completed jobs
  maxCompletedJobs: 10_000,
  completedJobTtlMs: 24 * 60 * 60_000,
  maxDeadLetters: 10_000,
});

// Option B: Share an application-managed Bun.RedisClient (driver.ownsClient === false)
const sharedRedis = new Bun.RedisClient(process.env.REDIS_URL!);
const sharedDriver = new RedisQueueDriver({
  client: sharedRedis,
  keyPrefix: "prod:queue",
});
// sharedDriver.close() never closes sharedRedis
```

### 2. `BullMQQueueDriver` (`@sunx/queue/bullmq`, Optional Peer `bullmq >=5`)

Pick `BullMQQueueDriver` when you need **priority ordering** or already operate BullMQ / BullBoard tooling. `bullmq` is lazy-loaded only on first use. Because it declares `nativeRetry: true`, BullMQ's atomic Redis Lua engine handles retry scheduling and lock renewal without double-retrying, and `UnrecoverableJobError` is automatically bridged to BullMQ's `UnrecoverableError` / `discard()`.

```ts
import { BullMQQueueDriver } from "@sunx/queue/bullmq";

const bullDriver = new BullMQQueueDriver({
  connection: {
    host: process.env.REDIS_HOST ?? "127.0.0.1",
    port: Number(process.env.REDIS_PORT ?? 6379),
    password: process.env.REDIS_PASSWORD,
  },
  prefix: "prod", // default "sunx"
  defaultJobOptions: {
    removeOnComplete: { age: 3600, count: 5000 },
  },
  workerOptions: {
    lockDuration: 30_000,
  },
});
```

### 3. `RabbitMQQueueDriver` (`@sunx/queue/rabbitmq`, Optional Peer `amqplib >=0.10`)

Built for AMQP 0-9-1 infrastructure. Delay and priority are opt-in so you never rely on unconfigured broker plugins by accident:

- `delayStrategy` (default `"none"`):
  - `"none"`: `capabilities.delay === false`;
  - `"x-delayed-message"`: uses the RabbitMQ Delayed Message Exchange plugin;
  - `"ttl-dlx"`: uses a wait queue with message `expiration` + DLX routing back to the main queue.
- `maxPriority` (default `0`): set `1–255` to declare `x-max-priority` and enable `capabilities.priority = true`.
- Use `EnqueueOptions.driverOptions` (`RabbitMQEnqueueDriverOptions`: `{ exchange, routingKey, headers, persistent }`) as an AMQP routing escape hatch.

```ts
import { RabbitMQQueueDriver } from "@sunx/queue/rabbitmq";

const rabbitDriver = new RabbitMQQueueDriver({
  url: process.env.AMQP_URL!,
  prefix: "prod",                     // default "sunx"
  delayStrategy: "x-delayed-message", // "none" | "x-delayed-message" | "ttl-dlx"
  maxPriority: 10,                    // 0–255; > 0 enables capabilities.priority
  durable: true,                      // default true
  maxDeadLetterMeta: 10_000,          // in-memory DLQ metadata cache cap, default 10_000
});

// Escape hatch: publish to a custom AMQP Exchange & RoutingKey
await ordersQueue.enqueue(
  "order.paid",
  { orderId: "ORD-9001" },
  {
    priority: 2,
    delayMs: 5_000,
    driverOptions: {
      exchange: "domain.events",
      routingKey: "orders.paid",
      persistent: true,
      headers: { "x-source": "checkout" },
    },
  },
);
```

:::info Connection & Driver Ownership Boundaries (`ownsDriver` / `ownsClient`)

Sunx strictly separates **externally supplied** vs **internally created** resources so shutting down one module never kills a shared pool:

1. **`QueueModuleOptions.ownsDriver`** (compatible alias `closeDriver`, default `false`): `QueueManager.stop()` / `dispose()` only closes an external `driver` when explicitly set to `true`. When `driver` is omitted, the internal `MemoryQueueDriver` is always owned and closed automatically.
2. **`RedisQueueDriver.ownsClient`** (readonly getter): `false` when an external `options.client` is passed (`driver.close()` will not close it); `true` when created internally from `url` / `redisOptions`.
3. **`RabbitMQQueueDriver`**: Never closes externally supplied `options.connection` or `options.channel`; only closes connections/channels it created from `url`.

:::

## Retries, Backoff & Permanent Failures

### Option Precedence

`maxAttempts`, `backoff`, and `timeout` follow a strict most-specific-wins order:

**Per-`enqueue()` options → `registerWorker()` route options → `@Processor` class options → module `defaults`**

### Fixed Backoff, Exponential Backoff & Jitter

`QueueBackoffOptions` supports:

- `type: "fixed"`: waits a constant `delayMs` after each failure.
- `type: "exponential"`: waits `min(delayMs * 2^(attempt - 1), maxDelayMs)` after 1-based failure `attempt`.
- `jitter: true`: adds `[0%, +25%]` random jitter on top of the capped delay to spread out concurrent retries and avoid thundering herds.

The pure helper `calculateBackoffDelay(attempt, backoff, random?)` is exported directly from `@sunx/queue`:

```ts
import { calculateBackoffDelay, type QueueBackoffOptions } from "@sunx/queue";

const backoff: QueueBackoffOptions = {
  type: "exponential",
  delayMs: 1_000,
  maxDelayMs: 30_000,
  jitter: true,
};

// Attempt 1 → 1000..1250ms; Attempt 2 → 2000..2500ms; Attempt 6 → capped at 30000..37500ms
const nextDelay = calculateBackoffDelay(3, backoff); // 4000..5000ms
```

:::tip Managed Backoff on Drivers Without `capabilities.delay`

When a driver declares `delay: false` and `nativeRetry !== true` (such as `RabbitMQQueueDriver({ delayStrategy: "none" })`), `QueueManager` performs a **shutdown-interruptible wait inside the worker** before calling `nack({ requeue: true, delayMs: 0 })`, avoiding `QueueCapabilityError` while keeping shutdown responsive.

:::

### Skipping Retries on Permanent Errors (`UnrecoverableJobError`)

Retry transient failures (timeouts, deadlocks, HTTP 429/503), but never retry permanent business rejections (invalid arguments, deleted account, HTTP 400/422).

Throwing `UnrecoverableJobError` — or any custom error with `{ unrecoverable: true }` (checked via `isUnrecoverableError(error)`) — **immediately skips all remaining attempts** and routes the job straight to the dead-letter queue if supported:

```ts
import {
  isUnrecoverableError,
  Process,
  Processor,
  UnrecoverableJobError,
  type JobContext,
} from "@sunx/queue";

@Processor("billing", {
  maxAttempts: 5,
  backoff: { type: "exponential", delayMs: 1_000, maxDelayMs: 60_000, jitter: true },
})
class BillingProcessor {
  @Process("charge")
  async handleCharge(job: JobContext<{ orderId: string; cardToken: string }>): Promise<void> {
    const res = await fetch("https://payments.example.com/charge", {
      method: "POST",
      body: JSON.stringify(job.data),
      signal: job.signal, // Honors both job timeout and graceful shutdown
    });

    if (res.status === 400 || res.status === 422) {
      // Permanent business failure: skip remaining retries and route directly to DLQ
      throw new UnrecoverableJobError(`Payment rejected permanently (${res.status})`);
    }

    if (!res.ok) {
      // Transient 5xx / 429: normal Error triggers exponential backoff retry
      throw new Error(`Transient payment gateway error (${res.status})`);
    }
  }
}

// Custom domain errors can also opt in via `{ unrecoverable: true }`
class CardRevokedError extends Error {
  readonly unrecoverable = true;
}
console.log(isUnrecoverableError(new CardRevokedError("revoked"))); // true
```

## Timeouts & Cooperative Cancellation (`job.signal`)

When `timeout` (in milliseconds) is configured, `QueueManager` races the handler against a timer:

1. On expiry, it creates `QueueTimeoutError` (`SXQ8006`) and aborts `job.signal` with that error as `reason`.
2. It emits `QUEUE_EVENTS.JobTimedOut` and notifies every `QueueObserver`.
3. The timeout enters the normal retry pipeline (retries if attempts remain, otherwise moves to DLQ).
4. Any lazily created `job.scope` is still safely disposed in `finally` once physical execution finishes.

Always forward `job.signal` to downstream async I/O and check `job.signal.aborted` in multi-step loops:

```ts
async function exportReport(job: JobContext<{ rows: string[] }>): Promise<void> {
  for (const rowId of job.data.rows) {
    if (job.signal.aborted) {
      throw job.signal.reason;
    }
    await fetch(`https://api.internal/rows/${rowId}`, { signal: job.signal });
  }
}
```

## Dead-Letter Queue (DLQ) & Live Queue Operations

On any driver with `capabilities.deadLetter === true`, inspect, replay, or purge dead letters directly through `Queue<T>`, alongside stats and live flow control:

```ts
const billing = queues.queue<{ orderId: string; cardToken: string }>("billing");

// 1. Paginated DLQ inspection (defaults: limit = 100, offset = 0)
const deadLetters = await billing.listDeadLetters({ limit: 50, offset: 0 });
for (const record of deadLetters) {
  console.log({
    id: record.id,
    name: record.name,
    attempts: record.attempts,
    maxAttempts: record.maxAttempts,
    reason: record.reason,
    failedAt: new Date(record.failedAt).toISOString(),
    data: record.data,
  });
}

// 2. Replay a dead letter back into the main queue after fixing the root cause
if (deadLetters.length > 0) {
  const replayed = await billing.replayDeadLetter(deadLetters[0]!.id);
  console.log("replayed:", replayed);
}

// 3. Purge all dead letters from the queue (returns count deleted)
const purgedCount = await billing.purgeDeadLetters();

// 4. Live flow control, stats, and lookup
await billing.pause();                  // Pauses local subscription and notifies driver
const stats = await billing.getStats(); // { queue, waiting, delayed, active, completed, failed, deadLettered, paused }
const job = await billing.getJob("job-123"); // Requires capabilities.jobLookup === true
await billing.removeJob("job-123");          // Requires capabilities.jobLookup === true
await billing.resume();                 // Resumes consumption
```

## Domain Events (`QUEUE_EVENTS`)

`QueueManager` publishes 9 frozen domain events to `@sunx/core`'s `EVENT_BUS` (both sync and async listener exceptions are completely fault-isolated):

| Constant | Event Name | Payload Type (`QueueEventPayloadMap`) | Key Fields |
|---|---|---|---|
| `QUEUE_EVENTS.JobEnqueued` | `queue.job.enqueued` | `QueueJobEnqueuedEvent` | `queue`, `jobId`, `jobName`, `delayMs`, `deduplicated`, `timestamp` |
| `QUEUE_EVENTS.JobStarted` | `queue.job.started` | `QueueJobStartedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `startedAt` |
| `QUEUE_EVENTS.JobCompleted` | `queue.job.completed` | `QueueJobCompletedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `durationMs`, `finishedAt` |
| `QUEUE_EVENTS.JobRetrying` | `queue.job.retrying` | `QueueJobRetryingEvent` | `queue`, `jobId`, `jobName`, `attempt`, `nextAttempt`, `maxAttempts`, `delayMs`, `reason`, `timestamp` |
| `QUEUE_EVENTS.JobFailed` | `queue.job.failed` | `QueueJobFailedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `durationMs`, `reason`, `unrecoverable`, `finishedAt` |
| `QUEUE_EVENTS.JobDeadLettered` | `queue.job.deadLettered` | `QueueJobDeadLetteredEvent` | `queue`, `jobId`, `jobName`, `attempts`, `maxAttempts`, `reason`, `failedAt` |
| `QUEUE_EVENTS.JobTimedOut` | `queue.job.timedOut` | `QueueJobTimedOutEvent` | `queue`, `jobId`, `jobName`, `attempt`, `timeout`, `timestamp` |
| `QUEUE_EVENTS.WorkerStarted` | `queue.worker.started` | `QueueWorkerStartedEvent` | `queue`, `concurrency`, `driver`, `timestamp` |
| `QUEUE_EVENTS.WorkerStopped` | `queue.worker.stopped` | `QueueWorkerStoppedEvent` | `queue`, `driver`, `timestamp` |

## Graceful Shutdown & In-Flight Draining

`QueueManager` hooks cleanly into the `@sunx/core` lifecycle:

1. `onApplicationBootstrap`: Discovers and validates all `@Processor` / `@Process` routes (fails fast on duplicate routes before consuming anything).
2. `onApplicationReady`: Starts all worker subscriptions when `autoStart !== false` and `mode === "all"` (rolls back started subscriptions if any queue fails to start).
3. `onApplicationShutdown` → `stop()`:
   - Transitions state to `"stopping"` (new `enqueue()`, `registerWorker()`, or `start()` calls immediately throw `QueueStoppedError` `SXQ8008`).
   - If `shutdown.abortRunning === true` (default), aborts every in-flight `job.signal` with `QueueStoppedError`.
   - Closes all driver subscriptions so no new jobs are pulled.
   - Waits up to `shutdown.timeout` (default `10_000`ms) for subscriptions and in-flight jobs to settle.
   - Emits `queue.worker.stopped` and closes an owned driver at most once (idempotent).
   - Transitions state to `"stopped"`.
4. `onModuleDestroy` → `dispose()`: Ensures cleanup even if bootstrap failed and rolled back.

You can override drain behavior on a specific manual stop call:

```ts
// Let long-running in-flight jobs finish gracefully up to 30s without aborting their signal
await queueManager.stop({ timeout: 30_000, abortRunning: false });
```

## Error Codes (`QUEUE_ERROR_CODES`)

`@sunx/queue` owns the stable `SXQ8000`–`SXQ8999` error code range. Always branch on `error.code` or `instanceof` rather than matching message text:

| Code | Constant | Error Class | Extra Properties | Typical Cause |
|---|---|---|---|---|
| `SXQ8000` | `QUEUE_ERROR_CODES.Queue` | `QueueError` / `UnrecoverableJobError` | `UnrecoverableJobError.unrecoverable === true` | Base queue error; throwing `UnrecoverableJobError` skips retries and routes straight to DLQ |
| `SXQ8001` | `QUEUE_ERROR_CODES.Configuration` | `QueueConfigurationError` | — | Invalid module/driver/backoff options or missing optional peer dependency (`bullmq` / `amqplib`) |
| `SXQ8002` | `QUEUE_ERROR_CODES.Definition` | `QueueDefinitionError` | — | Invalid `@Processor`/`@Process` usage, queue/job name, `jobId`, headers, or processor without `@Process` methods |
| `SXQ8003` | `QUEUE_ERROR_CODES.Driver` | `QueueDriverError` | `driver`, `operation`, `queue`, `cause` | Underlying driver failure during enqueue, consume, ack/nack, lookup, or connection management |
| `SXQ8004` | `QUEUE_ERROR_CODES.Serialization` | `QueueSerializationError` | `operation: "serialize" \| "deserialize"`, `cause` | Payload serialize/deserialize failure (`undefined`, circular ref, `BigInt`, invalid JSON) |
| `SXQ8005` | `QUEUE_ERROR_CODES.Capability` | `QueueCapabilityError` | `driver`, `capability`, `queue` | Requesting `delay`, `priority`, `deduplication`, `jobLookup`, `deadLetter`, or `stats` when the driver declares `false` |
| `SXQ8006` | `QUEUE_ERROR_CODES.Timeout` | `QueueTimeoutError` | `queue`, `jobId`, `timeout` | Execution exceeded `timeout` (also passed as `job.signal.reason`) |
| `SXQ8007` | `QUEUE_ERROR_CODES.NotFound` | `QueueNotFoundError` | `queue`, `jobId` | Requested queue or job does not exist |
| `SXQ8008` | `QUEUE_ERROR_CODES.Stopped` | `QueueStoppedError` | — | Enqueueing, registering, replaying DLQ, or starting while `"stopping"` / `"stopped"`; also `job.signal.reason` on shutdown abort |
| `SXQ8009` | `QUEUE_ERROR_CODES.DuplicateProcessor` | `DuplicateProcessorError` | `queue`, `jobName` | Duplicate handler registered for the same `(queue, jobName)` pair (including `"*"`) |

## Next Steps

- [Custom Drivers, Interceptors & Contracts](./custom-extensions): Write cross-cutting context interceptors, build a durable SQLite queue driver, customize serialization and observers, test retries in 0ms with a fake clock, and validate drivers with `@sunx/queue/testing`.
