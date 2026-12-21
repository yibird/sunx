---
title: Hedge
---

# Hedge

`hedge` launches staggered backup requests and returns whichever resolves first while aborting slower attempts, cutting P99 tail latency on idempotent reads.

**Analogy: Calling two cabs to the airport and taking whichever arrives first** — most of the time cab #1 arrives quickly, but if it hits a sudden traffic jam (tail latency), waiting a short `delayMs` and dispatching a backup cab lets you take whichever shows up first and immediately cancel the slower one.

Inspired by Google's *The Tail at Scale*:

- If the primary attempt takes longer than `delayMs` (or fails early with an error matching `shouldHedgeError`), `hedge` launches up to `maxHedges` backup attempts concurrently (default `1`, total max concurrency = `1 + maxHedges`).
- **The first attempt to resolve wins immediately and aborts every slower in-flight attempt** via its per-attempt `context.signal`, dramatically shrinking P99 tail latency.

:::warning Strictly for Safe, Idempotent Read Calls Only!

`hedge` executes multiple copies of the same call concurrently. **Only apply `hedge` to safe, idempotent read operations** (such as product catalog lookups, search queries, or read-only database replicas). Never use `hedge` on payments, inventory deductions, order creation, or email/SMS sends!

:::

## Runnable Example

```ts
// hedge-demo.ts — run with: bun run hedge-demo.ts
import { hedge } from "@sunxjs/resilience";

const catalogHedge = hedge({
  name: "catalog-read-hedge",
  delayMs: 40,   // launch a backup read if primary exceeds 40ms
  maxHedges: 1,  // max concurrent attempts = 1 + 1 = 2
  onHedge: ({ hedgeIndex, delayMs }) => {
    console.log(`[hedge] spawned backup #${hedgeIndex} after ${delayMs}ms`);
  },
});

let primaryAborted = false;

const item = await catalogHedge.execute(async ({ signal, attempt }) => {
  if (attempt === 1) {
    // Simulate a slow primary node hitting a 300ms GC pause
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 300);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          primaryAborted = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
    return { sku: "sku-1", from: "slow-primary" };
  }

  // Backup replica responds in 10ms, wins, and aborts the slow primary!
  await Bun.sleep(10);
  return { sku: "sku-1", from: "fast-replica" };
});

console.log("Winner:", item, "primaryAborted:", primaryAborted);
// Winner: { sku: "sku-1", from: "fast-replica" } primaryAborted: true
```

## Next Steps

- [Retry & Budget](./retry) — Compare serial retries after failure with staggered concurrent hedges.
- [Timeout](./timeout) — Put an outer deadline around hedged operations.
- [Custom Extensions](./custom-extensions) — Extend policies to record winning replicas and cancellations.
- [Events & Errors](./events-and-errors) — Subscribe to hedge events and track tail-latency gains.
