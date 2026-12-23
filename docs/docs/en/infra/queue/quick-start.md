---
title: Quick Start & Module Setup
---

# Quick Start & Module Setup

Get your first background job pipeline running in 5 minutes, then explore all three setup patterns (`QueueModule.forRoot`, `QueueModule.forRootAsync`, `createQueueManager`), the `QueueManager` API, and production API/Worker topologies.

## Installation

```bash
bun add @sunxjs/core @sunxjs/queue

# Optional peer dependencies for third-party broker drivers
# bun add bullmq
# bun add amqplib
```

## 5-Minute End-to-End Example

This self-contained example requires **no external broker or third-party packages** (defaulting to the built-in `MemoryQueueDriver`). It demonstrates `defineQueue()`, `@Processor` / `@Process`, singleton DI, lazy per-job `job.scope`, deduplication, delayed delivery, batch enqueueing, and graceful shutdown:

```ts
// order-notifications.ts — run with: bun run order-notifications.ts
import {
  createApp,
  defineModule,
  EVENT_BUS,
  Injectable,
  type EventBus,
} from "@sunxjs/core";
import {
  defineQueue,
  Process,
  Processor,
  QUEUE_EVENTS,
  QueueManager,
  QueueModule,
  type JobContext,
  type QueueJobCompletedEvent,
} from "@sunxjs/queue";

// 1. Define a strongly typed queue contract shared by producers and processors
interface NotificationJobs {
  readonly "send-receipt": {
    readonly orderId: string;
    readonly email: string;
    readonly totalCents: number;
  };
}

const NotificationQueue = defineQueue<NotificationJobs>("notifications");

// 2. Singleton service shared across the application
@Injectable()
class ReceiptMailer {
  readonly sent: string[] = [];

  async send(email: string, subject: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    // In production, pass `signal` directly to fetch(url, { signal })
    this.sent.push(`${email} :: ${subject}`);
  }
}

// 3. Per-job scoped tracker: isolated instance per job, auto-disposed on completion
@Injectable()
class JobAuditTracker {
  readonly traceId = crypto.randomUUID().slice(0, 8);
  readonly steps: string[] = [];

  record(step: string): void {
    this.steps.push(step);
  }

  dispose(): void {
    // Release per-job buffers, transactions, or handles here
  }
}

// 4. Declarative processor bound directly to NotificationQueue
@Injectable(ReceiptMailer)
@Processor(NotificationQueue, {
  concurrency: 2,
  timeout: 5_000,
  maxAttempts: 3,
  backoff: { type: "exponential", delay: 50, maxDelay: 1_000, jitter: true },
})
class NotificationProcessor {
  constructor(private readonly mailer: ReceiptMailer) {}

  @Process("send-receipt")
  async handleReceipt(job: JobContext<NotificationJobs["send-receipt"]>): Promise<void> {
    if (job.signal.aborted) return;

    // ScopeContext("job") is lazily created on first access and auto-disposed on exit
    const audit = await job.scope.resolve(JobAuditTracker);
    audit.record(`start:${job.data.orderId}`);

    job.log("Sending order receipt", {
      orderId: job.data.orderId,
      trace: audit.traceId,
      channel: job.headers["x-channel"] ?? "email",
    });

    const amount = (job.data.totalCents / 100).toFixed(2);
    await this.mailer.send(
      job.data.email,
      `Order #${job.data.orderId} Confirmed ($${amount})`,
      job.signal,
    );
    audit.record("delivered");
  }

  // Omitting jobName or passing "*" registers the catch-all fallback handler
  @Process("*")
  async handleFallback(job: JobContext<unknown>): Promise<void> {
    job.log("Received unhandled notification job", { jobName: job.name });
  }
}

// 5. Assemble business and queue modules
const notificationModule = defineModule({
  name: "Notifications",
  providers: [
    ReceiptMailer,
    { provide: JobAuditTracker, useClass: JobAuditTracker, scope: "scoped" },
    NotificationProcessor,
  ],
  exports: [ReceiptMailer],
});

const queueModule = QueueModule.forRoot({
  // Omitting driver creates and owns a MemoryQueueDriver automatically
  defaults: { concurrency: 2, maxAttempts: 3 },
});

const app = createApp(
  defineModule({
    name: "OrderApp",
    imports: [notificationModule, queueModule],
  }),
);

await app.init();

const events = app.get<EventBus>(EVENT_BUS);
let completedCount = 0;
events.on(QUEUE_EVENTS.JobCompleted, (payload) => {
  const event = payload as QueueJobCompletedEvent;
  completedCount += 1;
  console.log(
    `[completed] queue=${event.queue} job=${event.jobName} id=${event.jobId} duration=${event.duration}ms`,
  );
});

await app.start();

// 6. Obtain a TypedQueue facade and enqueue jobs
const queues = app.get(QueueManager);
const notifications = queues.queue(NotificationQueue);

// (a) Deduplicated + prioritized job (lower priority number runs first)
const first = await notifications.enqueue(
  "send-receipt",
  { orderId: "ORD-1001", email: "vip@example.com", totalCents: 19900 },
  {
    jobId: "receipt:ORD-1001",
    deduplicationTtl: 60_000,
    priority: 1,
    headers: { "x-channel": "vip-email" },
  },
);
const duplicate = await notifications.enqueue(
  "send-receipt",
  { orderId: "ORD-1001", email: "vip@example.com", totalCents: 19900 },
  { jobId: "receipt:ORD-1001" },
);
console.log("deduplicated:", first.deduplicated, duplicate.deduplicated); // false, true

// (b) Delayed delivery (becomes ready after 80ms)
await notifications.enqueue(
  "send-receipt",
  { orderId: "ORD-1002", email: "alice@example.com", totalCents: 4900 },
  { delay: 80, priority: 5 },
);

// (c) Batch enqueue (validates options, capabilities, and serialization upfront)
await notifications.enqueueBatch([
  {
    name: "send-receipt",
    data: { orderId: "ORD-1003", email: "bob@example.com", totalCents: 2900 },
    options: { priority: 10 },
  },
  {
    name: "send-receipt",
    data: { orderId: "ORD-1004", email: "carol@example.com", totalCents: 8900 },
    options: { priority: 2 },
  },
]);

// Wait for all 4 unique jobs to finish
const deadline = Date.now() + 2_000;
while (completedCount < 4 && Date.now() < deadline) {
  await Bun.sleep(20);
}

console.log("Sent receipts:", app.get(ReceiptMailer).sent);
console.log("Queue stats:", await notifications.getStats());

await app.close();
```

## Three Ways to Wire `@sunxjs/queue`

### 1. Synchronous Module: `QueueModule.forRoot(options?)`

Best for local development, tests, or statically known options. Omitting `driver` automatically creates and owns a `MemoryQueueDriver`:

```ts
import { QueueModule } from "@sunxjs/queue";

export const queueModule = QueueModule.forRoot({
  mode: "all",
  defaults: {
    concurrency: 4,
    maxAttempts: 3,
    backoff: { type: "exponential", delay: 500, maxDelay: 30_000, jitter: true },
    timeout: 15_000,
  },
  shutdown: { timeout: 10_000, abortRunning: true },
});
```

### 2. Asynchronous Module: `QueueModule.forRootAsync(options)`

In production, load connection URLs, shared clients, and interceptors from typed `AppConfig` (or other DI modules). `forRootAsync()` validates outer structure (`useFactory`, `inject`, `imports`) immediately at call time and normalizes the returned config fail-closed:

```ts
import { QueueModule } from "@sunxjs/queue";
import { RedisQueueDriver } from "@sunxjs/queue/redis";
import { queueTraceInterceptor } from "@sunxjs/logger/queue";
import { AppConfig } from "./config.ts";

export const queueModule = QueueModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    driver: new RedisQueueDriver({
      url: config.getOrThrow("redis.url"),
      keyPrefix: config.values.queue.prefix,
    }),
    // Transfer close ownership of this dedicated driver to QueueManager
    ownsDriver: true,
    interceptors: [queueTraceInterceptor()],
    defaults: {
      concurrency: 8,
      maxAttempts: 5,
      backoff: { type: "exponential", delay: 1_000, maxDelay: 60_000, jitter: true },
    },
    shutdown: { timeout: 20_000, abortRunning: true },
  }),
});
```

:::tip Explicit Module Visibility & Opt-In `global`

By default `global: false`: call `QueueModule.forRoot()` or `QueueModule.forRootAsync()` once per application and import the **same returned `DynamicModule` reference** into both the root module and every business module that injects `QueueManager` (see [Modules & Dependency Injection](/en/guide/core/modules-and-di)).

If you want `QueueManager` available application-wide without repeated imports, set `global: true` explicitly.

:::

### 3. Standalone Factory: `createQueueManager(options?)`

For CLI scripts, migrations, minimal services, or unit tests without a DI container, create a standalone `QueueManager` directly. It implements `Disposable` and `[Symbol.asyncDispose]()`, working natively with `await using`:

```ts
import { createEventBus } from "@sunxjs/core";
import { createQueueManager, defineQueue } from "@sunxjs/queue";

const ThumbnailQueue = defineQueue<{ resize: { path: string } }>("thumbnails");
const events = createEventBus();

await using manager = createQueueManager({
  events, // Optional: supply an EventBus to observe QUEUE_EVENTS
  defaults: { maxAttempts: 3, backoff: { type: "fixed", delay: 100 } },
});

manager.registerWorker(ThumbnailQueue, "resize", async (job) => {
  job.log("Generating thumbnail", { path: job.data.path });
});

await manager.start();
await manager.queue(ThumbnailQueue).enqueue("resize", { path: "/uploads/hero.png" });
// Leaving the block invokes manager[Symbol.asyncDispose](), draining jobs & closing the default driver
```

:::warning Containerless Limits of `createQueueManager()`

A standalone `QueueManager` has no `@sunxjs/core` `ModuleRegistry`: it cannot auto-discover `@Processor` classes, accept `module` in `registerWorker()`, or resolve container providers through `job.scope.resolve()`. Use `QueueModule.forRoot()` / `forRootAsync()` whenever you need DI integration.

:::

## `QueueModuleOptions` Reference

All duration options are expressed in **milliseconds** without any `Ms` suffix:

| Option | Type | Default | Description |
|---|---|---|---|
| `driver` | `QueueDriver` | Built-in `MemoryQueueDriver` | Backing driver; omitted creates an internal memory driver owned by the manager |
| `ownsDriver` | `boolean` | `false` (`true` for internal default driver) | Whether `QueueManager` closes an externally passed `driver` on shutdown (`ownsDriver` takes precedence over `closeDriver`) |
| `closeDriver` | `boolean` | `false` | Compatible alias for `ownsDriver` |
| `serializer` | `QueueSerializer` | `JsonQueueSerializer` | Job payload serializer |
| `mode` | `"all" \| "producer"` | `"all"` | `"all"` produces and consumes; `"producer"` only enqueues, inspects, and operates DLQ without starting any workers |
| `autoStart` | `boolean` | `true` | Automatically calls `start()` in `onApplicationReady` |
| `defaults` | `QueueDefaultsOptions` | `{ concurrency: 1, maxAttempts: 1, backoff: { type: "fixed", delay: 0 } }` | Global default `concurrency`, `maxAttempts`, `backoff`, and optional `timeout` |
| `processors` | `readonly ProcessorProviderInput[]` | `undefined` | Explicit list of `@Processor` provider tokens or `{ provider, module? }` entries |
| `modules` | `readonly ModuleInput[]` | `undefined` | Restrict `@Processor` discovery to selected modules (`defineModule`, `@Module` classes, or dynamic modules) |
| `imports` | `readonly ModuleInput[]` | `[]` | Additional modules imported into the module graph |
| `observers` | `readonly QueueObserver[]` | `[]` | Fault-isolated observability hooks |
| `interceptors` | `readonly QueueInterceptor[]` | `[]` | Global enqueue and execution interceptors |
| `logger` | `Logger` | Core `LOGGER` | Custom logger override |
| `shutdown` | `QueueShutdownOptions` | `{ timeout: 10_000, abortRunning: true }` | Graceful drain wait timeout and whether to abort in-flight `job.signal` |
| `clock` | `QueueClock` | `systemQueueClock` | Injectable clock for 0ms deterministic unit tests |
| `global` | `boolean` | `false` | Registers as a controlled global module (`QueueModule.forRoot()` / `forRootAsync()` only) |

## `QueueManager` API Summary

| Member | Signature / Type | Description |
|---|---|---|
| `state` | `"idle" \| "running" \| "stopping" \| "stopped"` | Current runtime lifecycle state |
| `mode` | `"all" \| "producer"` | Active operating mode |
| `driver` | `QueueDriver` | Underlying queue driver instance |
| `capabilities` | `QueueDriverCapabilities` | Frozen capability matrix of the active driver |
| `queue(nameOrDef)` | `Queue<T> \| TypedQueue<Jobs>` | Returns a cached producer and ops facade for the queue |
| `listQueues()` | `readonly string[]` | Returns a sorted, frozen list of queues with registered workers |
| `registerWorker(...)` | `void` | Registers a functional worker (overloaded for string names and `QueueDefinition`) |
| `pause(queueName)` | `Promise<void>` | Pauses consumption on the queue (local subscription + driver) |
| `resume(queueName)` | `Promise<void>` | Resumes consumption on the queue |
| `start()` | `Promise<void>` | Runs processor discovery and starts all worker subscriptions (idempotent) |
| `stop(options?)` | `Promise<void>` | Drains in-flight jobs, closes subscriptions, and closes owned driver (supports per-call `timeout` / `abortRunning` override) |
| `close(options?)` | `Promise<void>` | Alias for `stop(options?)` |
| `dispose()` | `Promise<void>` | Aborts all running jobs, drains, and closes owned driver at most once (idempotent) |
| `[Symbol.asyncDispose]()` | `Promise<void>` | Calls `dispose()` for `await using` support |

## Production Topology: Splitting API & Worker Pods

Scale latency-sensitive web API pods independently from throughput-bound worker pods:

```ts
import { QueueModule, QueueManager } from "@sunxjs/queue";
import { RedisQueueDriver } from "@sunxjs/queue/redis";

// 1. Web API pods: mode: "producer" — enqueues & inspects only, never pulls jobs
export const apiQueueModule = QueueModule.forRoot({
  driver: new RedisQueueDriver({ url: process.env.REDIS_URL! }),
  ownsDriver: true,
  mode: "producer",
});

// 2. Dedicated Worker pods: mode: "all" — scope modules to the queues this pod owns
export const workerQueueModule = QueueModule.forRoot({
  driver: new RedisQueueDriver({ url: process.env.REDIS_URL! }),
  ownsDriver: true,
  mode: "all",
  modules: [notificationModule, billingModule],
  shutdown: { timeout: 20_000, abortRunning: true },
});
```

If you need to warm caches or verify dependencies after `app.start()` before pulling jobs, set `autoStart: false` and call `start()` manually:

```ts
const queueModule = QueueModule.forRoot({
  driver: redisDriver,
  ownsDriver: true,
  autoStart: false,
});

await app.start();
await warmupCaches();
await app.get(QueueManager).start();
```

## Next Steps

- **[Producers, Typed Queues & Job API](/en/infra/queue/producers-and-jobs)**: Master `defineQueue()`, `TypedQueue<Jobs>`, batch enqueueing, delay/priority/deduplication options, job inspection, and DLQ operations.
- **[Processors, Decorators & Workers](/en/infra/queue/processors-and-workers)**: Dive into `@Processor` / `@Process`, discovery modes, `registerWorker()`, `JobContext<T>`, and lazy job scopes.
