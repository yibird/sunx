---
title: Dynamic Control, Overlap & Cancellation
---

# Dynamic Control, Overlap & Cancellation

Beyond static schedules declared with decorators at startup, real services often need to **add, pause, resume, manually trigger, or remove schedules at runtime** (for example, tenant-configurable report deliveries in a SaaS app) while protecting the process against overlapping slow runs and draining cleanly during shutdown.

## Runtime Dynamic Management APIs

Inject `Scheduler` from the DI container (or obtain one from `createScheduler()`) to manage both decorated and dynamically registered schedules uniformly:

| Method / Property | Return Type | Key Semantics |
|---|---|---|
| `scheduler.state` | `SchedulerState` | Read-only lifecycle state: `"idle" \| "running" \| "stopping" \| "stopped"` |
| `scheduler.add(definition, task)` | `ScheduleSnapshot` | Dynamically registers a `"cron"`, `"interval"`, or `"once"` schedule; arms immediately if `running` (rolls back on arm failure). Shorthand helpers `scheduler.cron(id, expr, task, opts?)`, `scheduler.interval(id, ms, task, opts?)`, and `scheduler.once(id, delay, task, opts?)` are also available |
| `scheduler.get(id)` | `ScheduleSnapshot \| undefined` | Returns a frozen read-only snapshot; check existence via `scheduler.get(id) !== undefined` |
| `scheduler.list()` | `readonly ScheduleSnapshot[]` | Returns all frozen snapshots sorted lexicographically by `id` (never exposes task closures, timers, or `AbortController`s) |
| `scheduler.pause(id, options?)` | `boolean` | Disarms future triggers; pass `{ abortRunning: true }` to abort active runs; returns `false` if unknown, stopped, or already-started/terminal `once` |
| `scheduler.resume(id)` | `boolean` | Re-arms future triggers (rolls back `desiredArmed` on arm failure); returns `false` if unknown, stopped, or already-started/terminal `once` |
| `scheduler.remove(id, options?)` | `boolean` | Deletes the entry and disarms future triggers; defaults to `{ abortRunning: false }` (in-flight runs stay tracked by `stop()` / `dispose()`) |
| `scheduler.trigger(id)` | `Promise<ScheduleRunResult>` | Runs once immediately without altering periodic cadence; works even while `paused`; task exceptions resolve to `status: "failed"` instead of rejecting |
| `scheduler.start()` | `Promise<void>` | Runs preparation if needed and arms all enabled schedules (idempotent; rolls back partially armed handles on failure) |
| `scheduler.stop(options?)` | `Promise<void>` | Disarms future ticks and drains in-flight runs up to timeout (idempotent; omitted options fall back to module `shutdown` defaults) |
| `scheduler.close(options?)` | `Promise<void>` | Calls `stop(options)` to drain gracefully, then `dispose()` to release all entries and timeout timers; equivalent to `[Symbol.asyncDispose]()` |
| `scheduler.dispose()` | `Promise<void>` | Idempotently disarms all handles, aborts active runs, clears timeout timers, and empties the registry |

### Discriminated `ScheduleDefinition` Variants

```ts
import { Scheduler } from "@sunx/schedule";

const scheduler = app.get(Scheduler);

// 1. Dynamic Cron schedule (5-field expression or CronExpression constant + IANA timezone)
scheduler.add(
  {
    id: "tenant:acme:digest",
    kind: "cron",
    expression: "0 9 * * 1-5",
    timezone: "Asia/Shanghai",
    timeout: 30_000,
    description: "Acme weekday morning digest",
  },
  async ({ runId, signal }) => {
    if (signal.aborted) return;
    await sendDigest("acme", runId, signal);
  },
);

// 2. Dynamic fixed interval (1ms to 2,147,483,647ms)
scheduler.add(
  {
    id: "probe:payment-gateway",
    kind: "interval",
    milliseconds: 30_000,
    overlap: "allow",
    maxConcurrent: 2,
  },
  async ({ signal }) => probeGateway(signal),
);

// 3. Dynamic one-shot delayed task (0ms to 2,147,483,647ms)
scheduler.add(
  {
    id: "trial:reminder:u42",
    kind: "once",
    delay: 60_000,
    autoRemove: true, // Remove from registry as soon as settled
  },
  async () => sendTrialReminder("u42"),
);
```

### Bounded `Once` Lifecycle, Eviction & `autoRemoveCompletedOnce`

Long-running servers that dynamically register thousands of one-shot tasks are protected by three layers of memory-leak prevention:

1. **Immediate closure release**: As soon as a `once` schedule enters a terminal state (`completed` or `failed`) and has no active runs remaining, its `task` closure reference is cleared so captured objects can be garbage-collected immediately.
2. **Bounded FIFO eviction**: Terminal snapshots remain inspectable via `get()` / `list()` by default. When the registry hits `maxSchedules` (default `10_000`), the oldest completed dynamic `once` entries are evicted in FIFO completion order (emitting `schedule.removed`) to keep the registry bounded.
3. **Immediate auto-removal**: Set `autoRemove: true` per task, or `autoRemoveCompletedOnce: true` at the module level (applies to dynamic `once` entries without an explicit `autoRemove` flag), to delete terminal entries immediately once idle.

:::info Calling `trigger()` on a Pending `Once` Task

Calling `scheduler.trigger(id)` on an unstarted `once` task **consumes its single execution immediately and cancels its pending timer**. Any subsequent `trigger(id)` call rejects with `ScheduleFinishedError` (`SXS4006`).

:::

## Complete Runnable Demo: SaaS Tenant Dynamic Schedule Controller

This runnable example exposes `Scheduler` through an `@sunx/http` controller so SaaS tenants can create, list, pause, resume, manually test-run, and delete custom report schedules while inspecting frozen `ScheduleSnapshot` and `ScheduleStats` records.

```ts
// demo-tenant-schedules.ts — Run: bun run demo-tenant-schedules.ts
import { defineModule, Injectable } from "@sunx/core";
import {
  BadRequestError,
  ConflictError,
  Controller,
  Delete,
  Get,
  HttpFactory,
  HttpModule,
  NotFoundError,
  Post,
  type Input,
} from "@sunx/http";
import {
  DuplicateScheduleError,
  SCHEDULE_ERROR_CODES,
  ScheduleDefinitionError,
  ScheduleError,
  ScheduleModule,
  Scheduler,
  type ScheduleSnapshot,
} from "@sunx/schedule";

interface CreateReportScheduleBody {
  readonly reportId: string;
  readonly expression: string;
  readonly timezone?: string;
  readonly timeoutMs?: number;
}

@Injectable()
class TenantReportService {
  async generate(
    tenantId: string,
    reportId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    console.log(`[report] tenant=${tenantId} report=${reportId} run=${runId.slice(0, 8)}`);
  }
}

function serializeSnapshot(snapshot: ScheduleSnapshot) {
  return {
    id: snapshot.definition.id,
    kind: snapshot.definition.kind,
    status: snapshot.status, // "registered" | "scheduled" | "paused" | "completed" | "failed" | "stopped"
    running: snapshot.stats.activeRuns > 0, // Always use stats.activeRuns > 0 to check active execution
    definition: snapshot.definition,
    stats: {
      runs: snapshot.stats.runs,
      succeeded: snapshot.stats.succeeded,
      failed: snapshot.stats.failed,
      skipped: snapshot.stats.skipped,
      timedOut: snapshot.stats.timedOut,
      activeRuns: snapshot.stats.activeRuns,
      lastStartedAt: snapshot.stats.lastStartedAt,
      lastFinishedAt: snapshot.stats.lastFinishedAt,
      lastDurationMs: snapshot.stats.lastDurationMs,
      lastError: snapshot.stats.lastError,
      nextRunAt: snapshot.stats.nextRunAt,
    },
  };
}

@Injectable(Scheduler, TenantReportService)
@Controller("/tenants/:tenantId/schedules")
class TenantSchedulesController {
  constructor(
    private readonly scheduler: Scheduler,
    private readonly reports: TenantReportService,
  ) {}

  #scheduleId(tenantId: string, reportId: string): string {
    return `tenant:${tenantId}:report:${reportId}`;
  }

  @Get("/")
  list(input: Input<{}, "/:tenantId">) {
    const prefix = `tenant:${input.params.tenantId}:report:`;
    return this.scheduler
      .list()
      .filter((entry) => entry.definition.id.startsWith(prefix))
      .map(serializeSnapshot);
  }

  @Post("/")
  async create(input: Input<{}, "/:tenantId">) {
    const body = (await input.request.json()) as CreateReportScheduleBody;
    const tenantId = input.params.tenantId;
    const id = this.#scheduleId(tenantId, body.reportId);

    try {
      const snapshot = this.scheduler.add(
        {
          id,
          kind: "cron",
          expression: body.expression,
          timezone: body.timezone ?? "Asia/Shanghai",
          overlap: "skip",
          timeout: body.timeoutMs ?? 30_000,
          description: `Tenant ${tenantId} report ${body.reportId}`,
        },
        async ({ runId, signal }) => {
          await this.reports.generate(tenantId, body.reportId, runId, signal);
        },
      );
      return serializeSnapshot(snapshot);
    } catch (error) {
      if (error instanceof DuplicateScheduleError) {
        throw new ConflictError(`Schedule "${id}" already exists.`);
      }
      if (error instanceof ScheduleDefinitionError) {
        throw new BadRequestError(error.message);
      }
      throw error;
    }
  }

  @Post("/:reportId/pause")
  pause(input: Input<{}, "/:tenantId/:reportId">) {
    const id = this.#scheduleId(input.params.tenantId, input.params.reportId);
    const abortRunning = input.query.get("abortRunning") === "true";
    if (!this.scheduler.pause(id, { abortRunning })) {
      throw new NotFoundError(`Schedule "${id}" cannot be paused.`);
    }
    return serializeSnapshot(this.scheduler.get(id)!);
  }

  @Post("/:reportId/resume")
  resume(input: Input<{}, "/:tenantId/:reportId">) {
    const id = this.#scheduleId(input.params.tenantId, input.params.reportId);
    if (!this.scheduler.resume(id)) {
      throw new NotFoundError(`Schedule "${id}" cannot be resumed.`);
    }
    return serializeSnapshot(this.scheduler.get(id)!);
  }

  @Post("/:reportId/trigger")
  async triggerNow(input: Input<{}, "/:tenantId/:reportId">) {
    const id = this.#scheduleId(input.params.tenantId, input.params.reportId);
    try {
      const result = await this.scheduler.trigger(id);
      const snapshot = this.scheduler.get(id);
      return {
        result,
        snapshot: snapshot ? serializeSnapshot(snapshot) : null,
      };
    } catch (error) {
      if (error instanceof ScheduleError && error.code === SCHEDULE_ERROR_CODES.NotFound) {
        throw new NotFoundError(`Schedule "${id}" does not exist.`);
      }
      throw error;
    }
  }

  @Delete("/:reportId")
  remove(input: Input<{}, "/:tenantId/:reportId">) {
    const id = this.#scheduleId(input.params.tenantId, input.params.reportId);
    if (!this.scheduler.remove(id, { abortRunning: true })) {
      throw new NotFoundError(`Schedule "${id}" does not exist.`);
    }
    return null; // 204 No Content
  }
}

const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  autoRemoveCompletedOnce: true,
});

const tenantModule = defineModule({
  name: "TenantSchedulesModule",
  imports: [scheduleModule],
  providers: [TenantReportService, TenantSchedulesController],
});

const rootModule = defineModule({
  name: "RootModule",
  imports: [
    HttpModule.forRoot({ controllers: [TenantSchedulesController] }),
    tenantModule,
    scheduleModule,
  ],
});

// Exercise routes in-memory via HttpFactory.create + inject() without binding a port
const app = await HttpFactory.create(rootModule);
try {
  // Zero-port verification: start Scheduler directly without listening on a TCP port
  await app.get(Scheduler).start();

  const created = await app.inject({
    method: "POST",
    url: "/tenants/acme/schedules",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reportId: "daily-sales", expression: "0 8 * * *" }),
  });
  console.log("POST create:", created.status, await created.json());

  const triggered = await app.inject({
    method: "POST",
    url: "/tenants/acme/schedules/daily-sales/trigger",
  });
  console.log("POST trigger:", triggered.status, await triggered.json());

  const paused = await app.inject({
    method: "POST",
    url: "/tenants/acme/schedules/daily-sales/pause",
  });
  console.log("POST pause:", paused.status, await paused.json());
} finally {
  await app.close();
}
```

### Understanding `ScheduleStatus` vs. `ScheduleStats`

- **`ScheduleStatus` reflects the entry's lifecycle stage — not whether a run is currently executing**:
  - `registered`: registered while the scheduler is `idle`, or a `once` task that has started running and not yet settled;
  - `scheduled`: scheduler is `running` and the entry's trigger handle is armed;
  - `paused`: paused manually or registered with `enabled: false`;
  - `completed` / `failed`: terminal states for `once` entries;
  - `stopped`: scheduler is `stopping` or `stopped`.
- **Checking active execution**: Always read `snapshot.stats.activeRuns > 0` (which can exceed `1` under `overlap: "allow"`).
- **Self-clearing `lastError`**: Holds `{ name, message, occurredAt }` for the latest failure or timeout and automatically clears back to `undefined` on the next successful run.

## Overlap Policies & Concurrency Control

When a new tick arrives while a previous run is still active, `@sunx/schedule` offers strictly two bounded, predictable policies:

| Policy | Configuration | Effective Concurrency Cap | Behavior at Capacity | Metrics & Event |
|---|---|---|---|---|
| **Skip overlap (default)** | `overlap: "skip"` | Fixed at `1` (explicit `maxConcurrent > 1` throws `SXS4002`) | Drops the incoming tick; **never queues or backfills** | `stats.skipped++`, emits `schedule.skipped` (`reason: "overlap"`) |
| **Bounded concurrency** | `overlap: "allow"` + `maxConcurrent: N` | Up to `N` concurrent runs (default `1`) | Drops incoming ticks once `N` runs are active | `stats.skipped++`, emits `schedule.skipped` (`reason: "max-concurrency"`) |

:::warning Why `@sunx/schedule` Intentionally Has No `"queue"` Policy

Buffering overdue ticks in process memory turns a brief downstream slowdown into an unbounded memory spiral (OOM), and any queued backlog vanishes if the process restarts. Whenever every single trigger must be queued sequentially without loss, enqueue a durable job into [`@sunx/queue`](/en/infra/queue) instead.

:::

## Timeouts & Cooperative Cancellation (`AbortSignal`)

JavaScript cannot forcibly terminate an async function from the outside. `@sunx/schedule` provides a clean cooperative cancellation contract through `context.signal` (`AbortSignal`):

### Exact Timeout Semantics

When a run exceeds its configured `timeout` (ms):

1. `context.signal` aborts with `new ScheduleTimeoutError(id, timeout)` (`SXS4008`) as `signal.reason`.
2. The scheduler **immediately** resolves the logical run outcome as `status: "timed-out"`, increments `stats.timedOut`, updates `stats.lastError`, emits `schedule.timedOut`, and invokes `onError`.
3. If the schedule is `kind: "once"`, it transitions immediately to the `failed` terminal state.
4. **Physical concurrency slot protection**: Until the underlying Promise physically settles, **the run remains counted in `stats.activeRuns` and continues occupying its concurrency slot**. Even if user code ignores `signal`, runaway tasks cannot stack up across ticks; once the underlying Promise finally settles, the slot is released and a `schedule.afterTimeoutSettled` debug log is written.

### Distinguishing Cancellation Reasons & Propagating `signal`

- **Timeout**: `ctx.signal.reason instanceof ScheduleTimeoutError` (`code === "SXS4008"`).
- **Pause / Remove / Shutdown abort** (`abortRunning: true`): `ctx.signal.reason` is `DOMException("Schedule execution aborted.", "AbortError")`.

```ts
import { ScheduleTimeoutError, type ScheduleTaskContext } from "@sunx/schedule";

async function syncInventoryBatch(ctx: ScheduleTaskContext): Promise<void> {
  const pages = [1, 2, 3, 4, 5];

  for (const page of pages) {
    // 1. Check signal at work boundaries
    if (ctx.signal.aborted) {
      if (ctx.signal.reason instanceof ScheduleTimeoutError) {
        console.warn(`[${ctx.id}] stopped early after timeout (${ctx.signal.reason.timeout}ms)`);
      }
      return;
    }

    // 2. Forward signal to AbortSignal-aware I/O (fetch, DB drivers, HTTP clients)
    const res = await fetch(`https://inventory.internal/pages/${page}`, {
      signal: ctx.signal,
    });
    if (!res.ok) throw new Error(`Upstream failed with ${res.status}`);
    await applyInventoryPage(await res.json(), ctx.signal);
  }
}
```

## Graceful Shutdown Draining

Calling `app.stop()`, `scheduler.stop(options?)`, or `scheduler.close(options?)` executes a deterministic draining sequence:

```text
1. Transition state to "stopping" and emit scheduler.stopping
2. Disarm all Cron / Timer handles immediately (no further triggers can fire)
3. Snapshot all scheduler-wide active runs (including in-flight runs whose entries were previously removed)
4. If abortRunning === true (default), abort every active run's AbortController with AbortError
5. Await physical settlement of all active runs up to shutdown.timeout (default 10_000ms)
6. If any runs remain active after timeout, log scheduler.stopTimeout warning;
   transition to "stopped", emit scheduler.stopped({ unfinished }), and clear task references
7. close() / onModuleDestroy() then idempotently runs dispose() to clear timeout timers and registry state
```

```ts
const scheduleModule = ScheduleModule.forRoot({
  shutdown: {
    timeout: 8_000,      // Keep smaller than @sunx/core's closeTimeout for clean headroom
    abortRunning: true,  // Default true; set false to let active runs finish naturally up to timeout
  },
});

// Override shutdown options on a specific stop() / close() call when needed
await scheduler.stop({ timeout: 3_000, abortRunning: true });
```

## Complete Error Code Reference (`SCHEDULE_ERROR_CODES`)

Every scheduler error extends `ScheduleError` and exposes a stable code in the `SXS4000`–`SXS4008` range. Branch on `error.code` or `instanceof` rather than parsing error messages.

| Code | Constant (`SCHEDULE_ERROR_CODES.*`) | Error Class | Extra Fields | Typical Cause |
|---|---|---|---|---|
| `SXS4000` | `Schedule` | `ScheduleError` | — | Base class for all `@sunx/schedule` errors |
| `SXS4001` | `Configuration` | `ScheduleConfigurationError` | — | Invalid `ScheduleModule.forRoot()`, `forRootAsync()`, `createScheduler()`, `stop()`, `pause()`, or `remove()` options |
| `SXS4002` | `Definition` | `ScheduleDefinitionError` | — | Invalid Cron expression, IANA timezone, delay/interval range, ID, `maxConcurrent > 1` on `skip`/`once`, non-Singleton or empty provider, or module outside the app graph |
| `SXS4003` | `Duplicate` | `DuplicateScheduleError` | `id: string` | Registering a schedule whose `id` is already taken |
| `SXS4004` | `Limit` | `ScheduleLimitError` | `limit: number` | Registry hit `maxSchedules` with no evictable completed dynamic `once` entries |
| `SXS4005` | `NotFound` | `ScheduleNotFoundError` | `id: string` | `scheduler.trigger(id)` called with an unknown schedule ID |
| `SXS4006` | `Finished` | `ScheduleFinishedError` | `id: string` | `scheduler.trigger(id)` called on a `once` task that already started or reached a terminal state |
| `SXS4007` | `Stopped` | `ScheduleStoppedError` | — | Calling `add()`, `trigger()`, `start()`, etc. while the scheduler is stopping, stopped, or disposed |
| `SXS4008` | `Timeout` | `ScheduleTimeoutError` | `id: string`, `timeout: number` | Passed as `AbortSignal.reason` and to `onError` when a run exceeds `timeout` |

## Next Steps

- Return to [Architecture & Quick Start](./) for declarative decorators and discovery modes.
- Continue to **[Extensions & Distributed Patterns](./extensions-and-patterns)** for composable `wrapExecution` hooks, `onError` alert routing, `SCHEDULE_EVENTS` metrics, and multi-replica HA patterns.
