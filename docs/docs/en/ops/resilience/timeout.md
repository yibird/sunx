---
title: Timeout
---

# Timeout

`timeout` enforces a hard deadline on every async call and propagates `AbortSignal` automatically so stalled requests never hang forever.

**Analogy: Strict stopwatch** — puts a hard ceiling on every outbound call and fires `AbortSignal` when time runs out so a dead TCP socket can never stall a request forever.

`timeout` links automatically to any parent `AbortSignal` and supports two strategies (`strategy`):

| Strategy | Behavior | Best For |
|---|---|---|
| `"aggressive"` (default) | Rejects **immediately** on expiry with `ResilienceTimeoutError`, aborts the child `signal`, and safely swallows late rejections from the orphaned promise so the process never crashes with an unhandled rejection. | Outbound `fetch`, third-party HTTP APIs, latency-sensitive handlers |
| `"cooperative"` | Aborts the child `signal` and **awaits cleanup** (such as rolling back a transaction or releasing file handles) before throwing `ResilienceTimeoutError`. | Cooperative tasks that must finish rollback before unwinding |

:::tip Shorthand Form

When defaults suffice, pass a plain millisecond number: `timeout(3_000)` is equivalent to `timeout({ timeoutMs: 3_000 })`.

:::

## Runnable Example: Cooperative `signal` Forwarding

```ts
// timeout-demo.ts — run with: bun run timeout-demo.ts
import { ResilienceTimeoutError, timeout } from "@sunxjs/resilience";

// Cooperative timeout: aborts signal and waits for rollback before throwing
const dbTxTimeout = timeout({
  name: "order-tx-timeout",
  timeoutMs: 80,
  strategy: "cooperative",
  onTimeout: ({ policy, timeoutMs, durationMs }) => {
    console.log(`[timeout] ${policy} exceeded ${timeoutMs}ms (actual=${durationMs}ms)`);
  },
});

let rolledBack = false;

try {
  await dbTxTimeout.execute(async ({ signal }) => {
    // Forward signal to cancellable async work (e.g. fetch(..., { signal }))
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          // Perform safe cleanup / transaction rollback on abort
          rolledBack = true;
          resolve();
        },
        { once: true },
      );
    });
  });
} catch (err) {
  if (err instanceof ResilienceTimeoutError) {
    console.log("Timed out cleanly:", { timeoutMs: err.timeoutMs, rolledBack });
    // { timeoutMs: 80, rolledBack: true }
  }
}
```

## Next Steps

- [Fallback](./fallback) — Return a cached value or default when `ResilienceTimeoutError` occurs.
- [Retry & Budget](./retry) — Wrap per-attempt timeouts in bounded retries with jitter.
- [Events & Errors](./events-and-errors) — Inspect `ResilienceTimeoutError` and timeout event payloads.
- [Testing](./testing) — Verify cooperative cancellation and cleanup paths.
