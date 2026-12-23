---
title: Built-in Drivers & Reliability
---

# Built-in Drivers & Reliability

Shipping a background queue to production comes down to three engineering fundamentals: **picking the right driver without falling for fake compatibility**, **separating transient backoff retries from permanent business failures**, and **protecting every in-flight job across crashes, timeouts, and rolling deploys**.

## Honest Capability Matrix & 4-Driver Comparison

Backing brokers have fundamentally different data models — Redis Streams are append-only logs without priority preemption, and AMQP 0-9-1 cannot look up or remove an arbitrary job by ID.

`@sunxjs/queue` enforces **Honest Capabilities**: every `QueueDriver` exposes a frozen `capabilities: QueueDriverCapabilities` object. Requesting any feature where `capabilities.<cap> === false` **immediately throws `QueueCapabilityError`** rather than silently ignoring options or faking semantics.

| Driver | Import Subpath | Third-Party Deps | `delay` | `priority` | `deduplication` | `jobLookup` | `deadLetter` | `stats` | `nativeRetry` | Best For |
|---|---|---|---|---|---|---|---|---|---|---|
| `MemoryQueueDriver` | `@sunxjs/queue` | None | Yes | Yes | Yes | Yes | Yes | Yes | No (managed) | Local dev, single-node scripts, 0ms deterministic unit tests with a virtual clock |
| `RedisQueueDriver` | `@sunxjs/queue/redis` | None (Bun native `Bun.RedisClient`) | Yes (ZSET + Lua) | **No** (honest) | Yes (`SET NX PX`) | Yes (Hash) | Yes (DLQ Stream) | Yes | No (managed) | Zero-dependency lightweight distributed queues on Redis / Valkey |
| `BullMQQueueDriver` | `@sunxjs/queue/bullmq` | Optional `bullmq >=5.0.0` | Yes | Yes | Yes | Yes | Yes (`failed` replay) | Yes | **Yes** (native Lua retry) | Priority queues + existing BullMQ ecosystem & dashboards |
| `RabbitMQQueueDriver` | `@sunxjs/queue/rabbitmq` | Optional `rabbitmq-client >=4.0.0` | Opt-in (`x-delayed-message` / `ttl-dlx`) | Opt-in (`maxPriority > 0`) | **No** (honest) | **No** (honest) | Yes (DLX + DLQ) | Yes | No (managed) | Existing AMQP 0-9-1 brokers needing Exchange/RoutingKey routing & protocol backpressure |

### `QueueDriverCapabilities` Breakdown

| Capability | Meaning | Behavior When `false` |
|---|---|---|
| `delay` | Supports `enqueue(..., { delay > 0 })` delayed delivery | Throws `QueueCapabilityError` on `delay > 0` (managed retry backoff automatically falls back to an interruptible in-process wait) |
| `priority` | Supports `enqueue(..., { priority })` ordering (lower integer = higher priority) | Throws `QueueCapabilityError` when `priority` is passed |
| `deduplication` | Supports `jobId` (`deduplicationKey`) deduplication returning `deduplicated: true` | Throws `QueueCapabilityError` when `jobId` is passed |
| `jobLookup` | Supports random-access `getJob(id)` and `removeJob(id)` | Throws `QueueCapabilityError` on `getJob()` / `removeJob()` |
| `deadLetter` | Supports DLQ storage plus `listDeadLetters()`, `replayDeadLetter()`, and `purgeDeadLetters()` | Throws `QueueCapabilityError` on DLQ methods; terminal failures remain `failed` |
| `stats` | Supports live `getStats()` snapshots | Throws `QueueCapabilityError` on `getStats()` |
| `nativeRetry` | Indicates the driver natively owns retry scheduling and lock renewal (e.g. BullMQ's Redis Lua engine) | When `true`, the runtime executes a single attempt per delivery without duplicating managed backoff delays |

## Built-in Drivers & Production Configurations

### 1. `MemoryQueueDriver` (`@sunxjs/queue`, Zero Dependencies)

An in-process full-capability driver powered by binary min-heaps (`O(log N)` enqueue, removal, and delayed promotion). All internal timers call `unref()` and are cleaned up on `close()`, with optional waiting-queue backpressure and bounded history retention:

| Option (`MemoryQueueDriverOptions`) | Type | Default | Description |
|---|---|---|---|
| `clock` | `QueueClock` | `systemQueueClock` | Injectable clock for 0ms deterministic unit testing |
| `maxCompletedJobs` | `number` | `10_000` | Max completed/failed records retained per queue for `getJob()` |
| `maxDeadLetters` | `number` | `10_000` | Max dead-letter records retained per queue |
| `maxWaitingJobs` | `number \| undefined` | `undefined` (unbounded) | Optional waiting queue cap; exceeding it throws `QueueDriverError` on `enqueue()` |
| `defaultDeduplicationTtl` | `number` | `86_400_000` (24h) | Default deduplication key TTL in milliseconds when `deduplicationTtl` is omitted |

```ts
import { MemoryQueueDriver, QueueModule } from "@sunxjs/queue";

const memoryDriver = new MemoryQueueDriver({
  maxWaitingJobs: 50_000,
  maxCompletedJobs: 5_000,
  maxDeadLetters: 5_000,
  defaultDeduplicationTtl: 3_600_000, // 1 hour
});

export const queueModule = QueueModule.forRoot({
  driver: memoryDriver,
  ownsDriver: true,
});
```

### 2. `RedisQueueDriver` (`@sunxjs/queue/redis`, Zero Third-Party Deps)

Built directly on Bun's native `Bun.RedisClient` and Redis Streams Consumer Groups — no `ioredis` or `node-redis` required:

- **8 `EVALSHA`-cached atomic Lua scripts** (with automatic `NOSCRIPT` fallback, all exported from `@sunxjs/queue/redis`): `ENQUEUE_JOB_LUA`, `ENQUEUE_BATCH_LUA`, `PROMOTE_DELAYED_LUA`, `START_JOB_LUA`, `ACK_JOB_LUA`, `REQUEUE_JOB_LUA`, `DEAD_LETTER_JOB_LUA`, and `REMOVE_JOB_LUA` collapse critical state transitions into 1 atomic RTT, preventing orphaned jobs and concurrent resurrection.
- **Crash recovery (`XAUTOCLAIM`)**: Periodically sweeps pending entries with cursor pagination (every `claimInterval`) and reclaims messages idle longer than `claimIdle` after worker crashes.
- **Cross-instance pause sync & error backoff**: Syncs queue-level pause state across workers via `{prefix}:{queue}:stats` (cached per `pauseSyncInterval`) and backs off exponentially on transient Redis errors.
- **Bounded Redis memory**: `removeOnComplete`, `maxCompletedJobs`, `completedJobTtl`, and `maxDeadLetters` prevent unbounded key growth.

| Option (`RedisQueueDriverOptions`) | Type | Default | Description |
|---|---|---|---|
| `client` | `RedisQueueClient` | `undefined` | External `Bun.RedisClient` or compatible client (`ownsClient === false`; never closed by `driver.close()`) |
| `url` / `redisOptions` | `string` / `Bun.RedisOptions` | `undefined` | Creates an owned internal `Bun.RedisClient` (`ownsClient === true`) when `client` is omitted |
| `keyPrefix` | `string` | `"sunx:queue"` | Redis key namespace prefix |
| `consumerGroup` | `string` | `"sunx-workers"` | Redis Stream consumer group name |
| `consumerName` | `string` | `"worker-<uuid>"` | Unique consumer identifier within the group |
| `pollInterval` | `number` | `50` | Consumer polling interval (ms) |
| `claimIdle` | `number` | `30_000` | PEL idle threshold for `XAUTOCLAIM` recovery (ms) |
| `claimInterval` | `number` | `5_000` | Interval between `XAUTOCLAIM` sweeps (ms) |
| `promoteInterval` | `number` | `100` | Minimum interval between delayed-job ZSET promotions (ms) |
| `promoteBatchSize` | `number` | `100` | Max delayed jobs promoted per batch |
| `pauseSyncInterval` | `number` | `1_000` | Refresh interval for cross-instance pause state cache (ms) |
| `defaultDeduplicationTtl` | `number` | `86_400_000` | Default `SET NX PX` deduplication TTL (ms) |
| `removeOnComplete` | `boolean` | `false` | Delete job record from `{prefix}:{queue}:jobs` immediately on `ack()` |
| `maxCompletedJobs` | `number` | `10_000` | Max terminal records kept in `{prefix}:{queue}:jobs` |
| `completedJobTtl` | `number` | `86_400_000` | Max age of terminal job records in ms (`0` disables TTL expiry) |
| `maxDeadLetters` | `number` | `10_000` | Approximate max length (`MAXLEN ~`) of `{prefix}:{queue}:dlq` |
| `logger` / `clock` | `Logger` / `QueueClock` | Auto-injected / `systemQueueClock` | Internal error logger and injectable test clock |

```ts
import { RedisQueueDriver } from "@sunxjs/queue/redis";

// Option A: Driver creates and owns its internal Bun.RedisClient (redisDriver.ownsClient === true)
const redisDriver = new RedisQueueDriver({
  url: process.env.REDIS_URL!,
  keyPrefix: "prod:queue",
  consumerGroup: "billing-workers",
  consumerName: `pod-${process.env.HOSTNAME ?? "local"}`,
  pollInterval: 50,
  claimIdle: 30_000,
  claimInterval: 5_000,
  promoteInterval: 100,
  promoteBatchSize: 100,
  pauseSyncInterval: 1_000,
  defaultDeduplicationTtl: 86_400_000,
  removeOnComplete: false, // Set true if you don't query completed jobs via getJob()
  maxCompletedJobs: 10_000,
  completedJobTtl: 86_400_000,
  maxDeadLetters: 10_000,
});

// Option B: Share an application-managed Bun.RedisClient (sharedDriver.ownsClient === false)
const sharedRedis = new Bun.RedisClient(process.env.REDIS_URL!);
const sharedDriver = new RedisQueueDriver({
  client: sharedRedis,
  keyPrefix: "prod:queue",
});
// sharedDriver.close() never closes sharedRedis
```

### 3. `BullMQQueueDriver` (`@sunxjs/queue/bullmq`, Optional Peer `bullmq >=5.0.0`)

Choose `BullMQQueueDriver` when you need **priority queues** or already operate BullMQ / BullBoard dashboards. `bullmq` is lazy-loaded only on first use:

- Declares `nativeRetry: true`: BullMQ's atomic Redis Lua engine manages retry scheduling, backoff, and lock renewal without double-retrying;
- `UnrecoverableJobError` automatically invokes `bullJob.discard()` and throws BullMQ's `UnrecoverableError`, routing directly to `failed` (DLQ);
- Inject `options.bullmq` or `options.loader` to test without a live Redis server.

| Option (`BullMQQueueDriverOptions`) | Type | Default | Description |
|---|---|---|---|
| `connection` | `unknown` | `undefined` | Redis connection config passed to BullMQ `Queue` / `Worker` |
| `prefix` | `string` | `"sunx"` | BullMQ Redis key prefix |
| `defaultJobOptions` | `Readonly<Record<string, unknown>>` | `undefined` | Default BullMQ `JobsOptions` merged into every enqueued job |
| `queueOptions` | `Readonly<Record<string, unknown>>` | `undefined` | Extra options forwarded to `new Queue(name, opts)` |
| `workerOptions` | `Readonly<Record<string, unknown>>` | `undefined` | Extra options forwarded to `new Worker(name, processor, opts)` (e.g. `lockDuration`) |
| `bullmq` / `loader` | `BullMQModuleLike` / `() => Promise<BullMQModuleLike>` | `undefined` | Bypass dynamic `import("bullmq")` for custom loading or unit tests |

```ts
import { BullMQQueueDriver } from "@sunxjs/queue/bullmq";

const bullDriver = new BullMQQueueDriver({
  connection: {
    host: process.env.REDIS_HOST ?? "127.0.0.1",
    port: Number(process.env.REDIS_PORT ?? 6379),
    password: process.env.REDIS_PASSWORD,
  },
  prefix: "prod",
  defaultJobOptions: {
    removeOnComplete: { age: 3_600, count: 5_000 },
  },
  workerOptions: {
    lockDuration: 30_000,
  },
});
```

### 4. `RabbitMQQueueDriver` (`@sunxjs/queue/rabbitmq`, Optional Peer `rabbitmq-client >=4.0.0`)

A production-ready AMQP 0-9-1 adapter built on `rabbitmq-client`:

- **Native auto-reconnect & topology recovery**: Leverages `rabbitmq-client` exponential reconnect, automatic exchange/queue re-declaration, and consumer re-subscription;
- **Managed `Publisher` with Publisher Confirms (`confirm: true`)** and publish retries (`publishMaxAttempts: 2`) by default so `enqueue()` resolves only after broker confirmation;
- **Dedicated channel & QoS per consumer**: Each consumer owns an isolated channel with `prefetchCount: concurrency`; DLQ inspection and replay borrow a short-lived channel via `connection.acquire()` and close it in `finally`;
- **Opt-in delay & priority**: Both default to disabled (`delayStrategy: "none"`, `maxPriority: 0`); Sunx priorities (lower = higher) are automatically mapped to AMQP priorities (`0..maxPriority`, higher = higher);
- **AMQP routing escape hatch**: Pass `RabbitMQEnqueueDriverOptions` (`{ exchange, routingKey, headers, persistent }`) via `EnqueueOptions.driverOptions`.

| Option (`RabbitMQQueueDriverOptions`) | Type | Default | Description |
|---|---|---|---|
| `url` | `string` | `undefined` | AMQP broker URL (e.g. `"amqp://guest:guest@127.0.0.1:5672"`) |
| `connectionOptions` | `Readonly<Record<string, unknown>>` | `undefined` | Extra options passed to `new Connection(connectionOptions)` (reconnect backoff, TLS, heartbeat) |
| `connection` | `RabbitConnectionLike` | `undefined` | Shared external `Connection` (`ownsConnection === false`; never closed by `driver.close()`) |
| `prefix` | `string` | `"sunx"` | Physical queue and exchange name prefix |
| `delayStrategy` | `"none" \| "x-delayed-message" \| "ttl-dlx"` | `"none"` | Delayed delivery strategy; anything other than `"none"` enables `capabilities.delay` |
| `maxPriority` | `number` (`0..255`) | `0` | AMQP `x-max-priority`; values `> 0` enable `capabilities.priority` |
| `durable` | `boolean` | `true` | Persist queues and messages across broker restarts |
| `confirm` | `boolean` | `true` | Enable Publisher Confirms on the managed `Publisher` |
| `publishMaxAttempts` | `number` (`1..100`) | `2` | Automatic publish retries on transient channel failures |
| `maxDeadLetterMeta` | `number` | `10_000` | In-memory DLQ metadata cache cap (FIFO eviction) |
| `onError` | `(error: unknown) => void` | `undefined` | Error listener for background connection and consumer events |
| `rabbitmqClient` / `loader` / `clock` | Module-like / loader / `QueueClock` | `undefined` | Injection hooks for brokerless unit tests |

```ts
import { RabbitMQQueueDriver } from "@sunxjs/queue/rabbitmq";

const rabbitDriver = new RabbitMQQueueDriver({
  url: process.env.AMQP_URL!,
  prefix: "prod",
  delayStrategy: "x-delayed-message", // "none" | "x-delayed-message" | "ttl-dlx"
  maxPriority: 10,                    // 0–255; > 0 enables capabilities.priority
  durable: true,
  confirm: true,
  publishMaxAttempts: 3,
  onError: (err) => console.error("[rabbitmq]", err),
});

// AMQP routing escape hatch to a custom exchange and routing key
await ordersQueue.enqueue(
  "order.paid",
  { orderId: "ORD-9001" },
  {
    priority: 2,
    delay: 5_000,
    driverOptions: {
      exchange: "domain.events",
      routingKey: "orders.paid",
      persistent: true,
      headers: { "x-source": "checkout" },
    },
  },
);
```

:::info Resource Ownership Boundaries (`ownsDriver` / `ownsClient` / `ownsConnection`)

Sunx strictly separates **externally supplied** vs **internally created** resources so shutting down one module never closes a shared pool:

1. **`QueueModuleOptions.ownsDriver`** (alias `closeDriver`, default `false`): `QueueManager.stop()` / `dispose()` closes an external `driver` only when explicitly set to `true`. When `driver` is omitted, the internal `MemoryQueueDriver` is always owned and closed automatically.
2. **`RedisQueueDriver.ownsClient`**: `false` when `options.client` is supplied externally; `true` when created internally from `url` / `redisOptions`.
3. **`RabbitMQQueueDriver.ownsConnection`**: `false` when `options.connection` is supplied externally; `true` when created internally from `url` / `connectionOptions`.

:::

## Retries, Backoff & `UnrecoverableJobError`

### Fixed Backoff, Exponential Backoff & Jitter

`QueueBackoffOptions` supports two backoff curves plus thundering-herd jitter:

- `type: "fixed"`: waits a constant `delay` (ms) after each failure.
- `type: "exponential"`: waits `min(delay * 2^(attempt - 1), maxDelay)` after 1-based attempt `attempt` (capped safely at `2_147_483_647`ms).
- `jitter: true`: adds `[0%, +25%]` random jitter on top of the capped delay to spread out concurrent retries.

The pure function `calculateBackoffDelay(attempt, backoff, random?)` is exported directly from `@sunxjs/queue`:

```ts
import { calculateBackoffDelay, type QueueBackoffOptions } from "@sunxjs/queue";

const backoff: QueueBackoffOptions = {
  type: "exponential",
  delay: 1_000,
  maxDelay: 30_000,
  jitter: true,
};

// attempt 1 -> 1000..1250ms; attempt 2 -> 2000..2500ms; attempt 3 -> 4000..5000ms
const nextDelay = calculateBackoffDelay(3, backoff);
```

:::tip Managed Backoff Fallback Without `capabilities.delay`

On drivers where `capabilities.delay === false` and `nativeRetry !== true` (such as `RabbitMQQueueDriver({ delayStrategy: "none" })`), `QueueManager` performs a **shutdown-interruptible wait inside the worker** before calling `nack({ requeue: true, delay: 0 })`, avoiding `QueueCapabilityError` while keeping shutdown responsive.

:::

### Skipping Retries on Permanent Failures (`UnrecoverableJobError`)

Retry transient errors (timeouts, deadlocks, HTTP 429/503), but never waste attempts on permanent business rejections (invalid arguments, revoked card, HTTP 400/422).

Throwing `UnrecoverableJobError` — or any error carrying `{ unrecoverable: true }` (detected by `isUnrecoverableError(error)`) — **immediately skips all remaining retries** and routes the job directly to the dead-letter queue if supported:

```ts
import {
  isUnrecoverableError,
  Process,
  Processor,
  UnrecoverableJobError,
  type JobContext,
} from "@sunxjs/queue";

@Processor("billing", {
  maxAttempts: 5,
  backoff: { type: "exponential", delay: 1_000, maxDelay: 60_000, jitter: true },
})
class BillingProcessor {
  @Process("charge")
  async handleCharge(job: JobContext<{ orderId: string; cardToken: string }>): Promise<void> {
    const res = await fetch("https://payments.example.com/charge", {
      method: "POST",
      body: JSON.stringify(job.data),
      signal: job.signal,
    });

    if (res.status === 400 || res.status === 422) {
      // Permanent business failure: skip remaining 4 retries and move straight to DLQ
      throw new UnrecoverableJobError(`Payment rejected permanently (${res.status})`);
    }

    if (!res.ok) {
      // Transient 5xx / 429: normal Error triggers exponential backoff retry
      throw new Error(`Transient payment gateway error (${res.status})`);
    }
  }
}

// Custom domain errors can also opt in with `{ unrecoverable: true }`
class CardRevokedError extends Error {
  readonly unrecoverable = true;
}
console.log(isUnrecoverableError(new CardRevokedError("revoked"))); // true
```

## Graceful Shutdown & In-Flight Draining

`QueueManager` integrates cleanly with the `@sunxjs/core` lifecycle:

1. **`onApplicationBootstrap`**: Discovers and validates all `@Processor` / `@Process` routes (fails fast on duplicate routes before pulling any jobs).
2. **`onApplicationReady`**: Starts all worker subscriptions when `autoStart !== false` and `mode === "all"` (rolls back started subscriptions and resets state to `"idle"` if any queue fails to start).
3. **`onApplicationShutdown` → `stop()`**:
   - Transitions state to `"stopping"` (new `enqueue()`, `registerWorker()`, `replayDeadLetter()`, or `start()` calls immediately throw `QueueStoppedError`).
   - If `shutdown.abortRunning === true` (default), aborts every in-flight `job.signal` with `QueueStoppedError`.
   - Closes all driver subscriptions so no new jobs are pulled.
   - Waits up to `shutdown.timeout` (default `10_000`ms) for subscriptions and physical executions to settle.
   - Emits `QUEUE_EVENTS.WorkerStopped` and closes an owned driver at most once (idempotent).
   - Transitions state to `"stopped"`.
4. **`onModuleDestroy` → `dispose()`**: Aborts all running jobs and guarantees cleanup even if bootstrap failed.

You can override drain behavior on a specific manual stop call:

```ts
// Let long-running jobs finish gracefully for up to 30s without aborting their signal
await queueManager.stop({ timeout: 30_000, abortRunning: false });
```

## Next Steps

- **[Interceptors, Events, Errors & Custom Drivers](/en/infra/queue/custom-extensions)**: Build `QueueInterceptor`, `QueueObserver`, listen to all 9 `QUEUE_EVENTS`, handle all 11 `QueueError` classes, and implement a custom SQLite driver.
- **[Contract Testing](/en/infra/queue/testing)**: Verify custom drivers and 0ms virtual-clock retries with `@sunxjs/queue/testing`.
