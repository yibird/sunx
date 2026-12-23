---
title: Processors, Decorators & Workers
---

# Processors, Decorators & Workers

`@sunxjs/queue` supports both **declarative class decorators (`@Processor` / `@Process`)** and **functional worker registration (`queueManager.registerWorker()`)**. Both execute through the exact same runtime pipeline — sharing concurrency control, timeouts, backoff retries, lazy job scopes, interceptors, and domain events.

## Declarative Processors: `@Processor` & `@Process`

### Basic Usage

- `@Processor(queueName | QueueDefinition, options?: ProcessorOptions)`: Decorates a class to bind it to a queue and optionally configure class-level defaults (`concurrency`, `timeout`, `maxAttempts`, `backoff`).
- `@Process(jobName = "*")`: Decorates a public instance method to route a specific job name; omitting `jobName` or passing `"*"` registers the queue's catch-all fallback handler.

```ts
import { Injectable } from "@sunxjs/core";
import { defineQueue, Process, Processor, type JobContext } from "@sunxjs/queue";

interface BillingJobs {
  readonly "charge": { readonly orderId: string; readonly amountCents: number };
  readonly "refund": { readonly orderId: string; readonly reason: string };
}

export const BillingQueue = defineQueue<BillingJobs>("billing");

@Injectable()
class PaymentGateway {
  async charge(orderId: string, amountCents: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    // Call downstream payment gateway API
  }
}

@Injectable(PaymentGateway)
@Processor(BillingQueue, {
  concurrency: 4,
  timeout: 15_000,
  maxAttempts: 5,
  backoff: { type: "exponential", delay: 500, maxDelay: 30_000, jitter: true },
})
export class BillingProcessor {
  constructor(private readonly gateway: PaymentGateway) {}

  @Process("charge")
  async handleCharge(job: JobContext<BillingJobs["charge"]>): Promise<void> {
    job.log("Charging order", { orderId: job.data.orderId, attempt: job.attempt });
    await this.gateway.charge(job.data.orderId, job.data.amountCents, job.signal);
  }

  @Process("refund")
  async handleRefund(job: JobContext<BillingJobs["refund"]>): Promise<void> {
    job.log("Refunding order", { orderId: job.data.orderId, reason: job.data.reason });
  }

  @Process("*")
  async handleFallback(job: JobContext<unknown>): Promise<void> {
    job.log("Unhandled billing job", { jobName: job.name });
  }
}
```

:::info Strict `@Processor` / `@Process` Validation Rules

- `@Processor` can only decorate a class and cannot be applied twice to the same class; class metadata is stored in a `WeakMap` and is **never implicitly inherited** by subclasses.
- `@Process` can only decorate a public, string-named instance method (`static` methods, `#private` methods, Symbol methods, and duplicate decorators throw `QueueDefinitionError`).
- Prototype scanning inspects `Object.getOwnPropertyDescriptor` so prototype getters are never invoked; if a subclass overrides a parent method without `@Process`, it shadows the parent handler.
- A `@Processor` class declaring zero `@Process` methods throws `QueueDefinitionError` at bootstrap.
- Registering duplicate handlers for the same `(queue, jobName)` pair (including two `"*"` handlers) immediately throws `DuplicateProcessorError`.

:::

## Four Processor Discovery & Registration Strategies

| Strategy | Configuration | Best For |
|---|---|---|
| **1. App-wide auto-discovery (default)** | Omit both `processors` and `modules` | Monoliths and services where all `@Processor` class providers should run in the process |
| **2. Module-scoped discovery** | `QueueModule.forRoot({ modules: [billingModule] })` | Dedicated worker pods consuming only selected modules (`defineModule`, `@Module` classes, or dynamic modules) |
| **3. Explicit processor list** | `processors: [BillingProcessor]` or `processors: [{ provider: BillingProcessor, module: billingModule }]` | Fine-grained processor selection or disambiguating shared tokens across multiple modules |
| **4. Functional `registerWorker()`** | `queues.registerWorker(...)` | Zero-boilerplate handlers, dynamic runtime queues, and containerless `createQueueManager()` scripts |

:::tip Combining `processors` and `modules`

When either `processors` or `modules` is supplied, full-graph auto-discovery is disabled and only the explicitly listed processors and specified modules are registered.

:::

## Functional Workers: `queueManager.registerWorker()`

`registerWorker()` ships three overloads covering both `defineQueue()` contracts and raw string queue names:

```ts
// Overload 1: Typed queue + exact job name (job.data inferred as BillingJobs["charge"])
queues.registerWorker(
  BillingQueue,
  "charge",
  async (job) => {
    console.log(job.data.orderId, job.data.amountCents);
  },
  {
    concurrency: 4,
    timeout: 10_000,
    maxAttempts: 3,
    backoff: { type: "exponential", delay: 200, jitter: true },
    module: billingModule, // Optional: binds job.scope to this module's DI visibility
  },
);

// Overload 2: Typed queue + fallback/options jobName (job.data inferred as union)
queues.registerWorker(BillingQueue, async (job) => {
  job.log("Fallback billing handler", { name: job.name });
});

// Overload 3: String queue name + generic payload
queues.registerWorker<{ url: string; event: string }>(
  "webhooks",
  async (job) => {
    const res = await fetch(job.data.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: job.data.event }),
      signal: job.signal,
    });
    if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
  },
  {
    jobName: "deliver", // Omit or pass "*" for default fallback handler
    concurrency: 8,
    timeout: 10_000,
    maxAttempts: 4,
    backoff: { type: "exponential", delay: 500, jitter: true },
  },
);
```

### `WorkerOptions` & `ProcessorOptions`

| Option | Available On | Type | Description |
|---|---|---|---|
| `concurrency` | `@Processor` / `registerWorker` | `number` (integer `>= 1`) | Max concurrent jobs per queue consumer; multiple routes on the same queue take the highest value |
| `timeout` | `@Processor` / `registerWorker` | `number` (integer `>= 1`) | Single-attempt execution timeout in milliseconds |
| `maxAttempts` | `@Processor` / `registerWorker` | `number` (integer `>= 1`) | Maximum attempts including the first run |
| `backoff` | `@Processor` / `registerWorker` | `QueueBackoffOptions` | Retry backoff configuration |
| `jobName` | `registerWorker` only | `string` | Routed job name, defaults to `"*"` |
| `module` | `registerWorker` only | `ModuleInput` | Core module bound to `job.scope` for DI resolution |

:::tip Dynamic Runtime Registration

Calling `registerWorker()` for a brand-new queue while `QueueManager.state === "running"` and `mode === "all"` automatically starts the driver subscription for that queue without restarting the application.

:::

## Policy Precedence Chain

`maxAttempts`, `backoff`, and `timeout` follow a deterministic most-specific-wins precedence order:

**Per-`enqueue()` options → `registerWorker()` route options → `@Processor` class options → module `defaults`**

## `JobContext<T>` Reference

Every handler invocation receives a frozen `JobContext<T>`:

| Member | Type | Description |
|---|---|---|
| `id` | `string` | Job identifier |
| `queue` | `string` | Queue name |
| `name` | `string` | Job name |
| `data` | `T` | Deserialized payload |
| `headers` | `Readonly<Record<string, string>>` | Frozen metadata headers (including interceptor-injected `traceparent` / tenant headers) |
| `attempt` | `number` | Current attempt number (**1-based**) |
| `maxAttempts` | `number` | Maximum allowed attempts |
| `createdAt` | `number` | Enqueue timestamp (epoch ms) |
| `startedAt` | `number` | Attempt start timestamp (epoch ms) |
| `signal` | `AbortSignal` | Cooperative cancellation signal aborted on timeout (`QueueTimeoutError`) or shutdown (`QueueStoppedError`) |
| `scope` | `ScopeContext` | `kind: "job"` Core DI scope (**lazily created on first read**, auto-disposed on exit) |
| `log(message, context?)` | `void` | Emits structured logs automatically tagged with `queue`, `jobId`, `jobName`, and `attempt` (fault-isolated) |

## Zero-Overhead Lazy `job.scope` & DI Lifetimes

`@sunxjs/queue` optimizes DI scope creation across all provider lifetimes:

1. **Singleton fast path**: When a `@Processor` class is registered as a default `singleton` (or `useValue`), the manager caches the instance and **never allocates or tears down a `ScopeContext` unless `job.scope` is actually accessed**.
2. **Scoped / Transient on demand**: When a `@Processor` is `scoped` / `transient`, or a handler calls `job.scope.resolve(Token)`, the runtime calls `moduleRef.createScope("job")` to construct an isolated job scope.
3. **Guaranteed `finally` disposal**: Across success, failure, and timeout paths, any allocated `job.scope` is safely disposed via `scope.dispose()` once physical execution settles (disposal errors are logged and isolated).

```ts
// scoped-processor-demo.ts — run with: bun run scoped-processor-demo.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { Process, Processor, QueueManager, QueueModule, type JobContext } from "@sunxjs/queue";

@Injectable()
class PerJobUnitOfWork {
  readonly id = crypto.randomUUID().slice(0, 6);
  committed = false;

  commit(): void {
    this.committed = true;
  }

  dispose(): void {
    console.log(`[uow:${this.id}] disposed (committed=${this.committed})`);
  }
}

@Injectable()
@Processor("orders", { concurrency: 2 })
class OrderProcessor {
  @Process("fulfill")
  async fulfill(job: JobContext<{ orderId: string }>): Promise<void> {
    // Each job gets a fresh PerJobUnitOfWork instance
    const uow = await job.scope.resolve(PerJobUnitOfWork);
    job.log("Fulfilling order", { orderId: job.data.orderId, uowId: uow.id });
    uow.commit();
  }
}

const ordersModule = defineModule({
  name: "Orders",
  providers: [
    { provide: PerJobUnitOfWork, useClass: PerJobUnitOfWork, scope: "scoped" },
    OrderProcessor,
  ],
});

const queueModule = QueueModule.forRoot();
const app = createApp(defineModule({ name: "App", imports: [ordersModule, queueModule] }));
await app.init();
await app.start();

await app.get(QueueManager).queue<{ orderId: string }>("orders").enqueue("fulfill", {
  orderId: "ORD-777",
});
await Bun.sleep(50);
await app.close();
```

## Timeouts & Cooperative Cancellation (`job.signal`)

When `timeout` (in milliseconds) is set, the runtime races the handler against a timer:

1. On expiry, it constructs `QueueTimeoutError(queue, jobId, timeout)` and aborts `job.signal` with that error as `reason`.
2. It emits `QUEUE_EVENTS.JobTimedOut` and notifies all `QueueObserver` hooks.
3. The timeout enters the standard retry decision (retries if attempts remain, otherwise transitions to terminal failure / DLQ).
4. **Physical execution tracking**: Even after a timeout settles the delivery, the runtime keeps the job in `inFlight` until physical execution finishes so graceful shutdown and `job.scope.dispose()` stay leak-free.

Always forward `job.signal` to downstream async I/O and check `job.signal.aborted` inside loops:

```ts
async function exportBatch(job: JobContext<{ ids: string[] }>): Promise<void> {
  for (const id of job.data.ids) {
    if (job.signal.aborted) {
      // QueueTimeoutError on timeout; QueueStoppedError on shutdown abort
      throw job.signal.reason;
    }
    await fetch(`https://internal.api/records/${id}`, { signal: job.signal });
  }
}
```

:::warning Unmatched Routes & Deserialization Errors Are Unrecoverable

- If a job arrives whose name matches neither an exact `@Process(name)` / `registerWorker(..., { jobName })` route nor a `"*"` fallback, the manager fails it permanently with `QueueDefinitionError` (routing directly to DLQ if supported) instead of retrying uselessly.
- Payload deserialization failures (`QueueSerializationError`) are likewise treated as unrecoverable terminal failures.

:::

## Next Steps

- **[Built-in Drivers & Reliability](/en/infra/queue/drivers-and-reliability)**: Compare all 4 drivers, configure Redis Streams / BullMQ / RabbitMQ in production, and tune backoff & graceful shutdown.
- **[Interceptors, Events, Errors & Custom Drivers](/en/infra/queue/custom-extensions)**: Add cross-cutting interceptors that wrap both decorator processors and functional workers.
