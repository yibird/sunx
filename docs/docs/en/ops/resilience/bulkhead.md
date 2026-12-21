---
title: Bulkhead
---

# Bulkhead

`bulkhead` isolates each downstream dependency with a concurrency semaphore and optional bounded queue so a single slow endpoint cannot starve your entire service.

**Analogy: Watertight ship compartments** — a hull divided into isolated compartments keeps floating even if one section floods.

Without concurrency isolation, a single sluggish "export PDF report" endpoint can pile up hundreds of in-flight calls and starve unrelated login or checkout endpoints of sockets and DB connections. `bulkhead` bounds each dependency with a **concurrency semaphore + optional bounded FIFO queue**:

- **`maxConcurrent`**: Maximum simultaneous executions (required positive integer).
- **`maxQueue`**: Maximum waiters queued when all slots are busy (defaults to `0` = immediate rejection).
- **`queueTimeoutMs`**: Optional max time a request may wait in the queue before rejecting with `BulkheadRejectedError` (`reason: "queue-timeout"`).
- **Fairness & leak safety**: Released slots hand off directly to the head of the queue (no race steals); aborting the caller's `AbortSignal` removes a waiter immediately; `dispose()` rejects all queued waiters cleanly (`reason: "disposed"`).

## Runnable Example

```ts
// bulkhead-demo.ts — run with: bun run bulkhead-demo.ts
import { bulkhead, BulkheadRejectedError } from "@sunxjs/resilience";

const reportBulkhead = bulkhead({
  name: "report-export",
  maxConcurrent: 2,     // run at most 2 exports at once
  maxQueue: 1,          // allow at most 1 queued waiter
  queueTimeoutMs: 500,  // reject if queued longer than 500ms
});

const slowJob = (id: number) =>
  reportBulkhead.execute(async () => {
    await Bun.sleep(100);
    return `done-${id}`;
  });

// Launch 4 calls at once: 2 execute immediately, 1 queues, 4th rejects with reason: "capacity"
const results = await Promise.allSettled([slowJob(1), slowJob(2), slowJob(3), slowJob(4)]);

console.log(
  "Outcomes:",
  results.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as BulkheadRejectedError).reason)),
);
// ["done-1", "done-2", "done-3", "capacity"]

console.log("Live stats:", reportBulkhead.stats());
// { active: 0, queued: 0, maxConcurrent: 2, maxQueue: 1, availableSlots: 2, availableQueue: 1 }

reportBulkhead.dispose();
```

## Next Steps

- [Rate Limiter](./rate-limiter) — Control request rates per time window alongside concurrency limits.
- [Timeout](./timeout) — Put a hard deadline on every call occupying a concurrency slot.
- [HTTP Guards & Route Decorators](./http-protection) — Apply bulkhead isolation directly to HTTP routes.
- [Events & Errors](./events-and-errors) — Inspect `BulkheadRejectedError` rejection reasons and events.
