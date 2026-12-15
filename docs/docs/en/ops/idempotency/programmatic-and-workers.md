---
title: Programmatic & Background Workers
---

# Programmatic & Background Workers

Duplicate executions frequently happen outside HTTP routes:

- **Background queues (`@sunxjs/queue`)** guarantee at-least-once delivery—worker crashes, timeouts, or redeliveries can run the same job twice.
- **Third-party webhooks** (Stripe, GitHub, payment gateways) retry the same event ID for up to 72 hours whenever a `200 OK` is missed.

Inject or create `IdempotencyService` and wrap side-effecting logic with **`idempotency.execute(options, fn)`** (or low-level **`idempotency.begin(options)`**) for effectively-once execution.

---

## 1. `IdempotencyService` API Reference

| Method | Signature | Description |
|---|---|---|
| `execute(options, fn)` | `Promise<IdempotencyExecuteResult<T>>` | High-level helper: acquire lock → background renew → commit on success / release on error; returns `{ key, replayed, value }` |
| `begin(options)` | `Promise<IdempotencyBeginResult<T>>` | Manual lifecycle orchestration returning `{ status: "acquired", lock }`, `{ status: "replayed", record, waited }`, or `{ status: "bypassed", reason, error }` |
| `get(key)` | `Promise<IdempotencyRecord<T> \| undefined>` | Inspect an active record snapshot |
| `delete(key)` | `Promise<boolean>` | Manually remove an active record (ops reset) |
| `close()` | `Promise<void>` | Stop all heartbeat timers and close owned stores |

---

## 2. Deduplicating `@sunxjs/queue` Jobs

```ts
import { Injectable } from "@sunxjs/core";
import { IdempotencyService } from "@sunxjs/idempotency";
import { Process, Processor, type JobContext } from "@sunxjs/queue";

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
        // Derive a stable business key so at-least-once redeliveries never send twice
        key: `worker:receipt:${job.data.orderId}`,
        // Detect conflicting payloads reusing the same orderId
        fingerprint: `${job.data.email}:${job.data.amountCents}`,
        ttlMs: 7 * 24 * 60 * 60 * 1000, // Suppress duplicate receipts for 7 days
        lockTtlMs: 30_000,              // 30s lock lease
        renewIntervalMs: 10_000,        // Auto-extend every 10s for slow PDF generation
        signal: job.signal,             // Propagate queue shutdown / timeout cancellation
      },
      async () => {
        // Executed only by the first winner; thrown errors auto-release the lock for retry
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

---

## 3. Standalone Stripe Webhook Deduplication

```ts
import { createIdempotencyService } from "@sunxjs/idempotency";

interface StripeWebhookEvent {
  readonly id: string;
  readonly type: "payment_intent.succeeded";
  readonly orderId: string;
  readonly amountCents: number;
}

const idempotency = createIdempotencyService({
  ttlMs: 72 * 60 * 60 * 1000, // Cover Stripe's 72-hour retry window
  lockTtlMs: 30_000,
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
  // 1. First delivery fulfills the order (replayed: false)
  const first = await handleStripeWebhook(event);
  // 2. Retried delivery replays the cached result (replayed: true, fulfillCount stays 1)
  const duplicate = await handleStripeWebhook(event);
  console.log(first.replayed, duplicate.replayed, fulfillCount); // false true 1
} finally {
  await idempotency.close();
}
```

---

## 4. Manual Orchestration (`begin()` + `IdempotencyLockHandle`)

For custom RPC, WebSocket, or gRPC interceptors, call `begin()` to control commit and release explicitly:

```ts
const outcome = await idempotency.begin({
  key: `rpc:transfer:${requestId}`,
  fingerprint: payloadHash,
  lockTtlMs: 30_000,
});

if (outcome.status === "replayed") return outcome.record.value;
if (outcome.status === "bypassed") return await runBusiness();

// status === "acquired": lock runs background heartbeat automatically
try {
  const result = await runBusiness();
  await outcome.lock.complete(result, 24 * 60 * 60 * 1000);
  return result;
} catch (error) {
  await outcome.lock.release("handler-error");
  throw error;
}
```

---

## Next Steps

- [Events, Errors, Custom Stores & Testing](./events-errors-and-testing) — Implement a custom `IdempotencyStore`, run `verifyIdempotencyStoreContract()`, and review all error classes and events.
