---
title: Fallback
---

# Fallback

`fallback` returns a cached snapshot or safe default when a downstream call fails, times out, or hits an open circuit, shielding users from raw `500` errors.

**Analogy: Spare tire / safety net** — when recommendations time out or an FX provider's circuit opens, users prefer a cached snapshot or sensible default over a raw `500 Internal Server Error`.

## Key Details

- **Selective degradation (`shouldFallback`)**: Only fall back on infrastructure/resilience errors (like `CircuitOpenError` or `ResilienceTimeoutError`), letting client validation errors bubble up cleanly.
- **Honors caller cancellation (`fallbackOnAbort: false` by default)**: If the client disconnected or aborted `signal`, `fallback` rethrows immediately instead of doing wasted work.
- **Function shorthand & strong typing**: Pass a handler directly via `fallback((err, ctx) => defaultValue)` or a typed options object `fallback<Quote>({ handler, shouldFallback, onFallback })`.

## Runnable Example

```ts
// fallback-demo.ts — run with: bun run fallback-demo.ts
import { CircuitOpenError, fallback, ResilienceTimeoutError } from "@sunxjs/resilience";

interface FxQuote {
  readonly pair: string;
  readonly rate: number;
  readonly stale: boolean;
}

class InvalidCurrencyError extends Error {}

const quoteFallback = fallback<FxQuote>({
  name: "fx-quote-fallback",
  // Degrade only on open circuits or timeouts; rethrow validation errors
  shouldFallback: (err) =>
    err instanceof CircuitOpenError || err instanceof ResilienceTimeoutError,
  handler: (_err, _ctx) => ({
    pair: "USD/CNY",
    rate: 7.2,
    stale: true,
  }),
  onFallback: ({ policy, durationMs }) => {
    console.log(`[fallback] ${policy} served stale quote in ${durationMs}ms`);
  },
});

// 1) Timeout -> returns typed stale fallback
const degraded = await quoteFallback.execute<FxQuote>(() =>
  Promise.reject(new ResilienceTimeoutError(500, "fx-upstream")),
);
console.log("Degraded quote:", degraded); // { pair: "USD/CNY", rate: 7.2, stale: true }

// 2) Business validation error -> bypasses fallback and rethrows
try {
  await quoteFallback.execute<FxQuote>(() => Promise.reject(new InvalidCurrencyError("bad pair")));
} catch (err) {
  console.log("Passed through:", (err as Error).message); // "bad pair"
}
```

## Next Steps

- [Circuit Breaker](./circuit-breaker) — Combine fallback with open circuits for seamless degradation.
- [Timeout](./timeout) — Catch `ResilienceTimeoutError` and return a backup response.
- [Custom Extensions](./custom-extensions) — Build custom policies that compose cleanly with `fallback`.
- [Events & Errors](./events-and-errors) — Track fallback triggers and latency metrics.
