---
title: Timeouts & Cancellation
---

# Timeouts & Cancellation

JavaScript and TypeScript cannot forcibly terminate an in-flight async function from outside. `@sunxjs/schedule` establishes a clean cooperative cancellation protocol through `context.signal` (`AbortSignal`), backed by physical concurrency slot protection and deterministic graceful shutdown draining.

## Configuring `timeout` & Exact Timeout Semantics

Set a module-wide default `timeout` (in milliseconds) or override it on individual decorators and dynamic definitions (valid range: `1` to `2_147_483_647`):

```ts
ScheduleModule.forRoot({ timeout: 30_000 });             // 30s default
@Cron("0 * * * *", { id: "slow.job", timeout: 120_000 }) // 120s per-schedule override
```

When a run reaches its `timeout` deadline, the scheduler executes these exact steps:

1. **Abort signal**: Aborts `context.signal` immediately with `new ScheduleTimeoutError(id, timeout)` as `signal.reason`.
2. **Immediate logical settlement**: Resolves `ScheduleRunResult` as `status: "timed-out"`, increments `stats.timedOut`, updates `stats.lastFinishedAt`, `stats.lastDuration`, and `stats.lastError`, emits `schedule.timedOut`, and invokes `onError` with `timedOut: true`.
3. **One-shot terminal state**: If `kind === "once"`, transitions immediately to `"failed"` and disarms its timer.
4. **Physical concurrency slot protection**: Until the underlying Promise physically settles, **the run remains counted in `stats.activeRuns` and continues occupying its concurrency slot**. Even if user code forgets to check `signal`, runaway tasks cannot stack up on subsequent ticks; once the underlying Promise settles later, the slot is released and a `schedule.afterTimeoutSettled` debug log is recorded.

:::info Physical Slot Protection After Timeout

Suppose a schedule with `overlap: "skip"` and `timeout: 5_000` times out at 5s while an un-aborted network call finishes at 12s. Any new ticks arriving between 5s and 12s are safely skipped (`reason: "overlap"`) because `activeRuns` stays `1` until the underlying Promise settles at 12s.

:::

## Distinguishing Cancellation Reasons & Forwarding `signal`

`context.signal.aborted` becomes `true` for two distinct reasons:

| Cause | `ctx.signal.reason` | Trigger |
|---|---|---|
| **Run timeout** | `ScheduleTimeoutError` (carries `id` and `timeout`) | Execution exceeded configured `timeout` |
| **External abort** | `DOMException("Schedule execution aborted.", "AbortError")` | `pause(id, { abortRunning: true })`, `remove(id, { abortRunning: true })`, `stop({ abortRunning: true })`, or `dispose()` |

Write cancellation-friendly tasks by checking `ctx.signal.aborted` at work boundaries and forwarding `ctx.signal` to every `AbortSignal`-aware I/O call (`fetch`, HTTP clients, database queries):

```ts
// demo-cancellation.ts — Run: bun run demo-cancellation.ts
import {
  createScheduler,
  ScheduleTimeoutError,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

function abortableDelay(duration: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, duration);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function syncInventoryBatch(ctx: ScheduleTaskContext): Promise<void> {
  const pages = [1, 2, 3, 4, 5];

  for (const page of pages) {
    // 1. Check cancellation at batch boundaries and branch on reason
    if (ctx.signal.aborted) {
      if (ctx.signal.reason instanceof ScheduleTimeoutError) {
        console.warn(`[${ctx.id}] stopped early: timeout (${ctx.signal.reason.timeout}ms)`);
      } else {
        console.warn(`[${ctx.id}] stopped early: external abort`);
      }
      return;
    }

    // 2. Forward signal to abortable I/O (pass to fetch / DB drivers in production)
    console.log(`[${ctx.id}] syncing page ${page}...`);
    await abortableDelay(80, ctx.signal);
  }
}

await using scheduler = createScheduler({ keepAlive: false });

scheduler.interval("inventory.sync", 60_000, syncInventoryBatch, {
  timeout: 180,
});

await scheduler.start();
const result = await scheduler.trigger("inventory.sync");
console.log("result:", result.status, "duration:", result.duration, "error:", result.error);
```

## Controlling In-Flight Runs with `pause()` & `remove()`

Both `pause(id, options?)` and `remove(id, options?)` accept `{ abortRunning?: boolean }` (defaulting to `false`):

- **`abortRunning: false` (default)**: Disarms future triggers while allowing active runs to complete naturally. Even after `remove(id)`, in-flight runs remain tracked in the scheduler-wide active set so `stop()` and `dispose()` still drain or abort them cleanly.
- **`abortRunning: true`**: Disarms future triggers and immediately aborts every active run for that schedule with `AbortError`.

```ts
// Graceful pause: stop future ticks, let active runs finish naturally
scheduler.pause("inventory.sync");

// Immediate pause + abort in-flight runs
scheduler.pause("inventory.sync", { abortRunning: true });

// Remove schedule and abort in-flight runs
scheduler.remove("inventory.sync", { abortRunning: true });
```

## Graceful Shutdown Draining

Calling `app.stop()` / `app.close()`, or `scheduler.stop(options?)` / `scheduler.close(options?)` directly, executes a 7-step deterministic drain sequence:

```text
1. Transition state to "stopping" and emit scheduler.stopping
2. Disarm all Cron / Timer handles immediately (no further triggers can fire)
3. Snapshot all scheduler-wide active runs (including in-flight runs whose entries were previously removed)
4. If abortRunning === true (default), abort every active run's AbortController with AbortError
5. Await physical settlement of all active runs up to shutdown.timeout (default 10_000ms)
6. If any runs remain active after timeout, log scheduler.stopTimeout warning;
   transition to "stopped", emit scheduler.stopped({ unfinished }), and clear task references & telemetry hooks
7. close() / onModuleDestroy() then idempotently runs dispose() to clear timeout timers and registry state
```

### `ScheduleShutdownOptions` & `StopOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `timeout` | `number` | `10_000` (`StopOptions` falls back to module `shutdown.timeout`) | Maximum time in milliseconds (`1` to `2_147_483_647`) to wait for active runs to settle |
| `abortRunning` | `boolean` | `true` (`StopOptions` falls back to module `shutdown.abortRunning`) | Whether to send `AbortError` to active runs on shutdown |

```ts
// demo-graceful-shutdown.ts — Run: bun run demo-graceful-shutdown.ts
import { createEventBus } from "@sunxjs/core";
import { createScheduler, SCHEDULE_EVENTS } from "@sunxjs/schedule";

const events = createEventBus();
events.on(SCHEDULE_EVENTS.SchedulerStopped, (payload) => {
  console.log("[event] scheduler.stopped:", payload);
});

const scheduler = createScheduler({
  keepAlive: false,
  events,
  shutdown: {
    timeout: 8_000,      // Keep smaller than @sunxjs/core's closeTimeout for clean headroom
    abortRunning: true,  // Default true; set false to let active runs finish naturally up to timeout
  },
});

scheduler.interval("export.job", 60_000, async ({ signal }) => {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        console.log("[export.job] flushed partial state and exited cleanly");
        resolve();
      },
      { once: true },
    );
  });
});

await scheduler.start();
const running = scheduler.trigger("export.job");
await Bun.sleep(50);

// Override module shutdown defaults per stop() / close() call when needed
await scheduler.close({ timeout: 3_000, abortRunning: true });
console.log("final run result:", (await running).status);
```

:::tip Aligning `shutdown.timeout` with Core `closeTimeout`

In `@sunxjs/core` apps, keep `ScheduleModule`'s `shutdown.timeout` **smaller** than your application-level shutdown budget (leaving headroom for DB/Redis pool teardown) so `scheduler.stopped` events and final logs flush cleanly before exit.

:::

## Next Steps

- Explore `wrapExecution`, `ScheduleLock`, `onError`, all 12 `SCHEDULE_EVENTS`, all 9 `ScheduleError` classes, and `Schedule → @sunxjs/queue` cluster HA: **[Hooks, Events, Errors & Distributed Patterns](/en/infra/schedule/extensions-and-patterns)**.
- Return to **[Scheduler API & Dynamic Scheduling](/en/infra/schedule/runtime-control)** for dynamic management and concurrency policies.
