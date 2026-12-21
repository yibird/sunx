# Cancellation & Timeouts

When a client disconnects early, an HTTP request exceeds its deadline, or a container receives `SIGTERM` to shut down gracefully, letting downstream `fetch()` calls, database queries, or background loops keep running wastes compute and eats into your shutdown budget.

Instead of inventing a proprietary cancellation token, Sunx standardizes on the Web **`AbortSignal`** across the entire stack — from HTTP request contexts and `APPLICATION_LIFECYCLE` to `@sunxjs/schedule` jobs and `@sunxjs/queue` processors.

## 1. HTTP Request Cancellation & Timeouts (`@sunxjs/http`)

### Lazy `ctx.signal`, `ctx.onAbort()`, and `ctx.abort()`

Route handlers and middleware receive three cooperative cancellation members on `HttpContext`:

| Member | Signature | Behavior |
|---|---|---|
| `ctx.signal` | `readonly AbortSignal` | **Lazily allocated**: creates an internal `AbortController` and attaches to `request.signal` only on first read (zero cost on fast paths). Aborts on client disconnect, timeout, or server teardown |
| `ctx.onAbort(listener)` | `(listener: (reason?: unknown) => void) => () => void` | **Lazily attached**: registers a cancellation listener and returns an unsubscribe function. Invokes immediately (errors isolated) if already aborted; detaches the underlying listener when empty and `ctx.signal` was never read |
| `ctx.abort(reason?)` | `(reason?: unknown) => void` | Cooperatively aborts the request context, firing `ctx.signal` and all registered `onAbort` listeners |

```ts
import { Controller, Get, type HttpContext } from "@sunxjs/http";

@Controller("/reports")
export class ReportsController {
  // Per-route timeout: overrides the global default from HttpModule.forRoot({ timeout })
  @Get("/summary", { timeoutMs: 2_000 })
  async summary(ctx: HttpContext) {
    // Lazily subscribe to abort notifications (fires on client disconnect or 2s timeout)
    const unsubscribe = ctx.onAbort((reason) => {
      console.warn("Report request aborted:", reason);
    });

    try {
      // Forward ctx.signal to downstream fetch / DB drivers so in-flight I/O actually stops
      const res = await fetch("https://analytics.internal/summary", {
        signal: ctx.signal,
      });
      return await res.json();
    } finally {
      // Always clean up listeners when the handler finishes normally
      unsubscribe();
    }
  }

  // Cooperative manual abort example
  @Get("/check")
  check(ctx: HttpContext) {
    if (ctx.query.get("cancel") === "1") {
      ctx.abort(new Error("Cancelled by query flag"));
      return ctx.json({ aborted: ctx.signal.aborted }, { status: 499 });
    }
    return { aborted: false };
  }
}
```

### Global Timeout & Per-Route `timeoutMs` (Returns `504`)

`@sunxjs/http` supports timeouts globally and per route:

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { ReportsController } from "./reports.controller.ts";

export const AppModule = defineModule({
  name: "AppModule",
  imports: [
    HttpModule.forRoot({
      controllers: [ReportsController],
      timeout: 15_000, // Global default timeout in ms (defaults to 30_000; 0 disables)
    }),
  ],
  providers: [ReportsController],
});
```

- Override per route via `timeoutMs` in the route decorator's second argument (`RouteSchemas`), e.g. `@Get("/export", { timeoutMs: 60_000 })` or `@Get("/stream", { timeoutMs: 0 })` (`0` disables timeout for that route).
- `@Sse()` streaming routes default to `timeoutMs: 0` (no short request timeout) and abort automatically when the stream closes or the server shuts down.
- **What happens on timeout**: the server creates `new HttpError(504, "Request timed out")` → calls `ctx.abort(err)` so downstream `ctx.signal` / `onAbort` handlers fire immediately → returns HTTP **`504`** through `ErrorFilter` → disposes the request scope if not deferred.

:::warning Cancellation Is Cooperative

`ctx.abort()` and `504` timeouts do **not** forcibly kill running JavaScript code or Promises that ignore `signal`. Always forward `ctx.signal` into `fetch()`, database drivers, or loop guards (`ctx.signal.aborted`) so downstream work stops immediately.

:::

## 2. Application-Wide Cancellation (`APPLICATION_LIFECYCLE`)

For background consumers, pollers, or cache refreshers that live for the entire process, inject the reserved `APPLICATION_LIFECYCLE` token (`ApplicationLifecycle`):

```ts
export interface ApplicationLifecycle {
  /** Synchronously aborted on init/start failure or when stop() / close() begins. */
  readonly signal: AbortSignal;
  /** Runs synchronously in registration order after bootstrap + onApplicationReady succeed. */
  onReady(callback: () => void): () => void;
}
```

```ts
import {
  APPLICATION_LIFECYCLE,
  Injectable,
  type ApplicationLifecycle,
  type Disposable,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable(APPLICATION_LIFECYCLE)
export class FeedPoller implements OnModuleInit, Disposable {
  private unsubscribe?: () => void;
  private loop?: Promise<void>;

  constructor(private readonly lifecycle: ApplicationLifecycle) {}

  onModuleInit() {
    // onReady callback MUST be synchronous; kick off the async loop without returning a Promise
    this.unsubscribe = this.lifecycle.onReady(() => {
      this.loop = this.runLoop(this.lifecycle.signal);
    });
  }

  private async runLoop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        // Passing lifecycle.signal aborts in-flight HTTP immediately on shutdown
        const res = await fetch("https://feeds.internal/events", { signal });
        if (res.ok) {
          // Process event batch
        }
      } catch (err) {
        // Abort triggered by shutdown is expected, not an operational error
        if (signal.aborted) return;
        console.error("Feed poll failed:", err);
      }

      // Abort-aware backoff delay so shutdown never waits the full 5s
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(resolve, 5_000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  async dispose() {
    this.unsubscribe?.();
    await this.loop;
  }
}
```

:::info `onReady(callback)` Must Be Synchronous

`onReady()` callbacks run **synchronously** in registration order right after the application enters `running`. Throwing inside a callback synchronously aborts `lifecycle.signal`, reports `lifecycle.hook.failed`, throws `LifecycleError`, and triggers startup rollback. Start async background loops inside the callback and await their completion in `onApplicationShutdown()` / `dispose()` (see [Lifecycle events](/en/guide/core/lifecycle-events)).

:::

## 3. Composing Signals & Propagating to Background Work

### Combining Signals (`AbortSignal.any` / `AbortSignal.timeout`)

When an HTTP request must stop on client disconnect (`ctx.signal`), process shutdown (`lifecycle.signal`), OR a tight downstream budget (`AbortSignal.timeout(800)`), compose them with standard Web APIs built into Bun:

```ts
// Cancels as soon as ANY source aborts (client disconnect, route timeout, shutdown, or 800ms budget)
const combined = AbortSignal.any([
  ctx.signal,
  lifecycle.signal,
  AbortSignal.timeout(800),
]);

const res = await fetch("https://inventory.internal/stock", { signal: combined });
```

### Timeout-Bounded Jobs in `@sunxjs/schedule`

`@sunxjs/schedule` passes `ScheduleTaskContext` to every `@Cron`, `@Interval`, and `@Once` handler. Its `context.signal` aborts when `timeout` fires, the job is paused/removed, or the scheduler stops (see [Schedule](/en/infra/schedule)):

```ts
import { Injectable } from "@sunxjs/core";
import { Interval, type ScheduleTaskContext } from "@sunxjs/schedule";

@Injectable()
export class DigestJob {
  // Aborts context.signal and records a timeout if a single run exceeds 5s
  @Interval(60_000, { id: "digest.sync", timeout: 5_000 })
  async sync(context: ScheduleTaskContext) {
    for (const tenantId of ["t1", "t2", "t3"]) {
      // Check abort state at loop boundaries to exit cleanly
      if (context.signal.aborted) return;

      await fetch(`https://api.internal/digest/${tenantId}`, {
        method: "POST",
        signal: context.signal,
      });
    }
  }
}
```

### Queue Processors in `@sunxjs/queue`

`@sunxjs/queue` passes an immutable `JobContext<T>` containing `job.signal` (aborted on job timeout or worker/app shutdown) alongside its dedicated `job.scope` (see [Queue](/en/infra/queue)):

```ts
import { Injectable } from "@sunxjs/core";
import { Process, Processor, type JobContext } from "@sunxjs/queue";

interface ExportPayload {
  readonly reportId: string;
}

@Injectable()
@Processor("exports")
export class ExportsProcessor {
  @Process("report.generate")
  async handle(job: JobContext<ExportPayload>) {
    // Forward job.signal so timeouts or shutdowns immediately cancel the remote export call
    const res = await fetch(`https://exporter.internal/${job.data.reportId}`, {
      method: "POST",
      signal: job.signal,
    });
    if (!res.ok) {
      throw new Error(`Export failed with HTTP ${res.status}`);
    }
    job.log("Export finished", { reportId: job.data.reportId });
  }
}
```

## Cancellation Summary

| Context | Signal Source | Trigger Reasons | Automatic Behavior |
|---|---|---|---|
| HTTP request | `ctx.signal` / `ctx.onAbort()` | Client disconnect, `ctx.abort()`, timeout, shutdown abort | Returns `504` on timeout and disposes request scope |
| Background singleton | `APPLICATION_LIFECYCLE.signal` | `init()` / `start()` failure, `stop()`, `close()` | Synchronously aborts and drops pending `onReady` callbacks |
| Scheduled job | `ScheduleTaskContext.signal` | Per-run `timeout`, pause/remove, scheduler stop | Marks run timed out/stopped and emits events |
| Queue processor | `JobContext.signal` | Job timeout, worker/app shutdown | Aborts signal and disposes `job.scope` after completion |

## Next Steps

- Review the full state machine, `closeTimeout`, and rollback semantics: [Lifecycle events](/en/guide/core/lifecycle-events)
- Explore HTTP server and routing configuration: [Web overview](/en/web/overview)
- Dive into scheduling and queue reliability: [Schedule](/en/infra/schedule), [Queue](/en/infra/queue)
