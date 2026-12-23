---
title: Producers, Typed Queues & Job API
---

# Producers, Typed Queues & Job API

`@sunxjs/queue` exposes producer and queue-management operations through two cached facades obtained from `queueManager.queue(...)`: `Queue<T>` and `TypedQueue<Jobs>`. Before any job reaches the underlying driver, the facade performs **strict option validation, honest capability checks, payload serialization, and `onEnqueue` interceptors**.

## Strongly Typed Queues: `defineQueue()` & `TypedQueue<Jobs>`

Instead of repeating raw string queue names and casting payloads by hand, `defineQueue<Jobs>(name)` captures the **queue name, valid job names, and per-job payload shapes** in one shared contract:

```ts
// queues/email.queue.ts
import { defineQueue } from "@sunxjs/queue";

export interface EmailJobs {
  readonly "send-welcome": { readonly userId: string; readonly email: string };
  readonly "send-invoice": {
    readonly invoiceId: string;
    readonly email: string;
    readonly amountCents: number;
  };
}

// At runtime this is just a tiny frozen descriptor: { "~sunx.queue": "definition", name: "emails" }
export const EmailQueue = defineQueue<EmailJobs>("emails");
```

Pass the same `EmailQueue` descriptor to `queueManager.queue(EmailQueue)`, `@Processor(EmailQueue)`, and `queueManager.registerWorker(EmailQueue, "send-welcome", ...)` so TypeScript enforces every job name and payload field at compile time:

```ts
// producers-demo.ts — run with: bun run producers-demo.ts
import { createQueueManager, defineQueue } from "@sunxjs/queue";

interface EmailJobs {
  readonly "send-welcome": { readonly userId: string; readonly email: string };
  readonly "send-invoice": { readonly invoiceId: string; readonly amountCents: number };
}

const EmailQueue = defineQueue<EmailJobs>("emails");

await using manager = createQueueManager();
const emails = manager.queue(EmailQueue); // Inferred as TypedQueue<EmailJobs>

// 1. Strongly typed enqueue: payload must match "send-welcome"
const welcome = await emails.enqueue(
  "send-welcome",
  { userId: "u_100", email: "alice@example.com" },
  {
    jobId: "welcome:u_100",
    deduplicationTtl: 60_000,
    priority: 1,
    headers: { "x-origin": "signup" },
  },
);
console.log("Enqueued:", welcome);
// { id: "welcome:u_100", queue: "emails", name: "send-welcome", deduplicated: false }

// 2. Strongly typed batch enqueue (TypedEnqueueBatchItem<EmailJobs>): each item pairs name & data
const batch = await emails.enqueueBatch([
  {
    name: "send-welcome",
    data: { userId: "u_101", email: "bob@example.com" },
    options: { delay: 500 },
  },
  {
    name: "send-invoice",
    data: { invoiceId: "inv_2026_01", amountCents: 9900 },
    options: { priority: 0, maxAttempts: 5 },
  },
]);
console.log("Batch size:", batch.length); // 2

// 3. String queue names remain supported for dynamic or single-payload queues
const rawQueue = manager.queue<{ raw: string }>("legacy-events");
await rawQueue.enqueue("ping", { raw: "hello" });
```

### `Queue<T>` vs `TypedQueue<Jobs>`

| Aspect | `queueManager.queue<T>("name")` → `Queue<T>` | `queueManager.queue(def)` → `TypedQueue<Jobs>` |
|---|---|---|
| Queue identifier | String literal or runtime variable | Frozen `defineQueue<Jobs>(name)` descriptor |
| Job name ↔ payload correlation | Single shared generic `T` for all jobs | Exact `Jobs[K]` bound per `K extends keyof Jobs` |
| `enqueueBatch()` item type | `readonly EnqueueBatchItem<T>[]` | `readonly TypedEnqueueBatchItem<Jobs>[]` (discriminated union) |
| `getJob()` / `listDeadLetters()` payload type | `T` | `Jobs[keyof Jobs]` |
| Best suited for | Dynamic per-tenant queue names, single-job queues | Most application queues (recommended default) |

## `EnqueueOptions` & Return Values

### `EnqueueOptions` Reference

| Option | Type | Required Capability / Constraint | Description |
|---|---|---|---|
| `jobId` | `string` | `capabilities.deduplication`; non-blank, no control chars, ≤ 256 chars | Custom job ID and deduplication key (`deduplicationKey`); defaults to `crypto.randomUUID()` |
| `delay` | `number` | `delay > 0` requires `capabilities.delay`; integer `0..2_147_483_647` | Delayed delivery time in milliseconds (`0` = immediately ready) |
| `priority` | `number` | `capabilities.priority`; non-negative safe integer | Priority rank — **lower integer means higher priority** (e.g. `0` ahead of `10`) |
| `maxAttempts` | `number` | Integer `>= 1` | Maximum total attempts including the first run; overrides worker/module defaults |
| `backoff` | `QueueBackoffOptions` | `{ type: "fixed" \| "exponential", delay, maxDelay?, jitter? }` | Per-job retry backoff strategy |
| `timeout` | `number` | Integer `1..2_147_483_647` | Single-attempt execution timeout in milliseconds; aborts `job.signal` on expiry |
| `deduplicationTtl` | `number` | Integer `1..2_147_483_647` | Deduplication window in milliseconds (e.g. Redis `SET NX PX`; defaults to driver's 24h TTL) |
| `headers` | `Readonly<Record<string, string>>` | Plain object with string values | Frozen string metadata headers passed to workers and `onEnqueue` interceptors |
| `driverOptions` | `Readonly<Record<string, unknown>>` | Plain object | Driver-specific escape hatch (e.g. RabbitMQ `exchange`, `routingKey`, `persistent`, `headers`) |

:::info Fail-Closed Naming & Batch Pre-Validation

- **Queue name**: Non-empty string, ≤ 128 characters, no whitespace or control characters (else throws `QueueDefinitionError`).
- **Job name / `jobId`**: Non-blank string, ≤ 256 characters, no control characters (else throws `QueueDefinitionError`).
- **Upfront batch validation**: `enqueueBatch(items)` validates options, checks capabilities, and serializes **every item** before calling the driver, preventing partial writes on invalid input. If the driver implements `enqueueBatch()` (e.g. Redis Lua batching or BullMQ `addBulk`), it runs in batch mode; otherwise it falls back sequentially to `enqueue()`.

:::

### `EnqueuedJob` Return Value

`enqueue()` resolves to a frozen `EnqueuedJob` (and `enqueueBatch()` resolves to a frozen array):

```ts
export interface EnqueuedJob {
  readonly id: string;            // Effective job ID (existing ID when deduplicated)
  readonly queue: string;         // Queue name
  readonly name: string;          // Job name
  readonly deduplicated: boolean; // True when deduplication matched an existing job
}
```

## Job Lookup, Removal, Stats & Flow Control

On drivers declaring the corresponding capability, `Queue<T>` and `TypedQueue<Jobs>` expose live inspection and control APIs:

```ts
const billing = queues.queue<{ orderId: string }>("billing");

// 1. Inspect a job snapshot by ID (requires capabilities.jobLookup === true)
const record = await billing.getJob("charge:ORD-1001");
if (record) {
  console.log({
    status: record.status, // "waiting" | "delayed" | "active" | "completed" | "failed" | "dead-lettered"
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    availableAt: record.availableAt,
    failedReason: record.failedReason,
    data: record.data,
  });
}

// 2. Remove a job by ID (requires capabilities.jobLookup === true; returns true if removed)
const removed = await billing.removeJob("charge:ORD-1001");

// 3. Read live queue counters (requires capabilities.stats === true)
const stats = await billing.getStats();
console.log(stats);
// { queue: "billing", waiting: 3, delayed: 1, active: 2, completed: 42, failed: 1, deadLettered: 1, paused: false }

// 4. Pause & resume consumption (coordinates local subscriptions and the driver)
await billing.pause();
await billing.resume();
```

### `JobRecord<T>` & `QueueStats` Fields

| `JobRecord<T>` Field | Type | Description |
|---|---|---|
| `id` / `queue` / `name` | `string` | Job ID, queue name, and job name |
| `data` | `T` | Deserialized job payload |
| `headers` | `Readonly<Record<string, string>>` | Frozen job metadata headers |
| `status` | `JobStatus` | `"waiting" \| "delayed" \| "active" \| "completed" \| "failed" \| "dead-lettered"` |
| `attempt` / `maxAttempts` | `number` | Completed/current attempt count and maximum attempts |
| `priority` / `delay` | `number \| undefined` | Priority rank and delay in milliseconds (present when set) |
| `createdAt` / `availableAt` | `number` | Enqueue timestamp and ready timestamp (epoch ms) |
| `startedAt` / `finishedAt` | `number \| undefined` | Start and completion timestamps (epoch ms) |
| `failedReason` | `string \| undefined` | Latest failure reason summary |

`QueueStats` returns 8 readonly fields: `queue`, `waiting`, `delayed`, `active`, `completed`, `failed`, `deadLettered`, and `paused` (`boolean`).

## Dead-Letter Queue (DLQ) Operations

When a job exhausts `maxAttempts` or throws `UnrecoverableJobError`, drivers with `capabilities.deadLetter === true` archive it into the dead-letter queue:

| Method | Parameters | Return Type | Description |
|---|---|---|---|
| `listDeadLetters(options?)` | `{ limit?: number; offset?: number }` (default `limit: 100`, max `10_000`; `offset: 0`) | `Promise<readonly DeadLetterRecord<T>[]>` | Paginated DLQ inspection with deserialized `data`, `attempts`, `maxAttempts`, `reason`, `failedAt`, and `createdAt` |
| `replayDeadLetter(id)` | `id: string` | `Promise<boolean>` | Resets attempt count and re-enqueues the dead letter onto the main queue (`true` if found; throws `QueueStoppedError` while stopping) |
| `purgeDeadLetters()` | — | `Promise<number>` | Deletes all dead letters on the queue and returns the number removed |

### Runnable Example: Inspecting & Replaying Dead Letters

```ts
// dlq-ops.ts — run with: bun run dlq-ops.ts
import { createQueueManager, UnrecoverableJobError } from "@sunxjs/queue";

await using manager = createQueueManager();
let gatewayHealthy = false;

manager.registerWorker<{ invoiceId: string }>("invoices", async (job) => {
  if (!gatewayHealthy) {
    throw new UnrecoverableJobError("Tax service config missing");
  }
  console.log("Replayed invoice succeeded:", job.data.invoiceId);
});

await manager.start();
const invoices = manager.queue<{ invoiceId: string }>("invoices");

await invoices.enqueue("issue", { invoiceId: "INV-501" }, { jobId: "inv-501" });
await Bun.sleep(40);

// 1. Inspect dead letters and failure reasons
const deadLetters = await invoices.listDeadLetters({ limit: 20, offset: 0 });
console.log("Dead letters:", deadLetters.map((d) => ({ id: d.id, reason: d.reason, attempts: d.attempts })));

// 2. Fix the root cause and replay the job back to the main queue
gatewayHealthy = true;
const replayed = await invoices.replayDeadLetter("inv-501");
console.log("Replayed:", replayed); // true
await Bun.sleep(40);

// 3. Purge any obsolete dead letters
const purged = await invoices.purgeDeadLetters();
console.log("Purged remaining:", purged); // 0
```

:::tip Capability-Aware Guarding

Calling an unsupported method on a driver (such as `getJob()` / `removeJob()` or `jobId` deduplication on `RabbitMQQueueDriver`, or `priority` on `RedisQueueDriver`) immediately throws `QueueCapabilityError`. Inspect `queue.capabilities` beforehand whenever building driver-agnostic admin UIs.

:::

## Next Steps

- **[Processors, Decorators & Workers](/en/infra/queue/processors-and-workers)**: Learn `@Processor` / `@Process`, functional `registerWorker()`, `JobContext<T>`, and lazy per-job scopes.
- **[Built-in Drivers & Reliability](/en/infra/queue/drivers-and-reliability)**: Compare all 4 drivers, retry backoff policies, and graceful shutdown.
