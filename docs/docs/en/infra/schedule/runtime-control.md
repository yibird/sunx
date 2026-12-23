---
title: Scheduler API & Dynamic Scheduling
---

# Scheduler API & Dynamic Scheduling

Beyond static schedules declared via decorators at startup, real services often need to **add, pause, resume, manually trigger, or remove schedules at runtime** (for example, tenant-configurable report plans in a SaaS product), inspect live execution stats, and bound overlapping runs. The core `Scheduler` class provides a single unified API for both decorated and dynamic entries.

## Complete `Scheduler` Class API Reference

Inject `Scheduler` from `@sunxjs/core` (or create one via `createScheduler()`):

| Method / Property | Return Type | Key Semantics |
|---|---|---|
| `scheduler.state` | `SchedulerState` | Read-only lifecycle state: `"idle" \| "running" \| "stopping" \| "stopped"` |
| `scheduler.add(definition, task)` | `ScheduleSnapshot` | Dynamically registers a `"cron"`, `"interval"`, or `"once"` schedule; arms immediately if `running` (rolls back on arm failure) |
| `scheduler.cron(id, expression, task, options?)` | `ScheduleSnapshot` | Shorthand for `add({ kind: "cron", id, expression, ...options }, task)` |
| `scheduler.interval(id, milliseconds, task, options?)` | `ScheduleSnapshot` | Shorthand for `add({ kind: "interval", id, milliseconds, ...options }, task)` |
| `scheduler.once(id, delay, task, options?)` | `ScheduleSnapshot` | Shorthand for `add({ kind: "once", id, delay, ...options }, task)` |
| `scheduler.get(id)` | `ScheduleSnapshot \| undefined` | Returns a frozen read-only snapshot; check existence with `scheduler.get(id) !== undefined` |
| `scheduler.list()` | `readonly ScheduleSnapshot[]` | Returns all frozen snapshots sorted lexicographically by `id` (never exposes task closures, timers, or `AbortController`s) |
| `scheduler.pause(id, options?)` | `boolean` | Disarms future triggers; pass `{ abortRunning: true }` to abort active runs; returns `false` if unknown, stopped, or already-started/terminal `once` |
| `scheduler.resume(id)` | `boolean` | Re-arms future triggers (rolls back `desiredArmed` on arm failure); returns `false` if unknown, stopped, or already-started/terminal `once` |
| `scheduler.remove(id, options?)` | `boolean` | Removes the entry and disarms future triggers; defaults to `{ abortRunning: false }` (in-flight runs stay tracked by `stop()` / `dispose()`) |
| `scheduler.trigger(id)` | `Promise<ScheduleRunResult>` | Runs once immediately without altering periodic cadence; works even while `paused`; task exceptions resolve to `status: "failed"` instead of rejecting |
| `scheduler.start()` | `Promise<void>` | Runs preparation if needed and arms all enabled schedules (idempotent; rolls back partially armed handles on failure) |
| `scheduler.stop(options?)` | `Promise<void>` | Disarms future triggers and drains in-flight runs up to timeout (idempotent; omitted fields fall back to module `shutdown` defaults) |
| `scheduler.close(options?)` | `Promise<void>` | Runs `stop(options)` to drain gracefully, then `dispose()` to clear all entries and timeout timers; equivalent to `[Symbol.asyncDispose]()` |
| `scheduler.dispose()` | `Promise<void>` | Idempotently disarms all handles, aborts active runs, clears timeout timers, and empties the registry |

## Dynamic Registration (`add()` & Shorthands)

Register schedules at runtime using either the discriminated `ScheduleDefinition` object with `scheduler.add()` or the concise `cron()`, `interval()`, and `once()` helpers:

```ts
import { CronExpression, Scheduler } from "@sunxjs/schedule";

const scheduler = app.get(Scheduler);

// 1. Discriminated definition with add()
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

// 2. Shorthand helpers: cron() / interval() / once()
scheduler.cron(
  "metrics.hourly",
  CronExpression.HOURLY,
  async ({ signal }) => {
    if (!signal.aborted) await flushHourlyMetrics();
  },
  { timezone: "UTC", timeout: 15_000 },
);

scheduler.interval(
  "probe:payment-gateway",
  30_000,
  async ({ signal }) => probeGateway(signal),
  { overlap: "allow", maxConcurrent: 2 },
);

scheduler.once(
  "trial:reminder:u42",
  60_000,
  async () => sendTrialReminder("u42"),
  { autoRemove: true },
);
```

### Bounded `Once` Lifecycle & Memory-Leak Prevention

Long-running services that dynamically register thousands of one-shot tasks are protected by three built-in safeguards:

1. **Immediate closure release**: Once a `once` schedule enters a terminal state (`completed` or `failed`) and all active runs settle, its `task` closure reference is cleared so captured objects can be garbage-collected immediately.
2. **Bounded FIFO eviction**: Terminal snapshots remain inspectable via `get()` / `list()` by default. When the registry hits `maxSchedules` (default `10_000`), the oldest completed dynamic `once` entries are evicted in FIFO completion order (emitting `schedule.removed`).
3. **Immediate auto-removal**: Set `autoRemove: true` per task, or `autoRemoveCompletedOnce: true` at the module level (for dynamic `once` tasks without an explicit `autoRemove` flag), to delete terminal entries immediately once idle.

:::info Calling `trigger()` on a Pending `Once` Task

Calling `scheduler.trigger(id)` on an unstarted `once` task **consumes its single execution immediately and cancels its pending timer**. Any subsequent `trigger(id)` call rejects with `ScheduleFinishedError`.

:::

## Snapshots (`ScheduleSnapshot`), Stats & Run Results

### Understanding `ScheduleStatus` vs. `ScheduleStats`

- **`ScheduleStatus` reflects the entry's lifecycle stage — not whether a run is currently executing**:
  - `"registered"`: registered while the scheduler is `idle`, or a `once` task that has started running and not yet settled;
  - `"scheduled"`: scheduler is `running` and the entry's trigger handle is armed;
  - `"paused"`: paused manually or registered with `enabled: false`;
  - `"completed"` / `"failed"`: terminal states for `once` entries;
  - `"stopped"`: scheduler is `stopping` or `stopped`.
- **Checking active execution**: Always inspect `snapshot.stats.activeRuns > 0` (which may exceed `1` under `overlap: "allow"`).

| `ScheduleStats` Field | Type | Description |
|---|---|---|
| `runs` | `number` | Number of runs that actually started (excludes skipped triggers) |
| `succeeded` | `number` | Number of successful completions |
| `failed` | `number` | Number of non-timeout failures |
| `skipped` | `number` | Number of skipped triggers (overlap, max concurrency, wrapper, or lock) |
| `timedOut` | `number` | Number of runs that exceeded `timeout` |
| `activeRuns` | `number` | Runs whose underlying Promise has not physically settled yet (includes timed-out runs still settling) |
| `lastStartedAt` | `number \| undefined` | Most recent run start timestamp (epoch ms) |
| `lastFinishedAt` | `number \| undefined` | Most recent run completion/failure/timeout timestamp (epoch ms) |
| `lastDuration` | `number \| undefined` | Most recent run duration in milliseconds (monotonic clock) |
| `lastError` | `ScheduleErrorInfo \| undefined` | Most recent error summary `{ name, message, occurredAt }`; clears to `undefined` on the next success |
| `nextRunAt` | `number \| undefined` | Best-effort next scheduled trigger timestamp (epoch ms); `undefined` when disarmed |

### `ScheduleRunResult` Discriminated Union

`await scheduler.trigger(id)` resolves to a frozen `ScheduleRunResult` discriminated by `status`:

| `status` | Common Fields | Variant-Specific Fields |
|---|---|---|
| `"succeeded"` | `id`, `runId`, `trigger` (`"scheduled" \| "manual"`), `scheduledAt` | `startedAt`, `finishedAt`, `duration` (ms) |
| `"failed"` / `"timed-out"` | Same as above | `startedAt`, `finishedAt`, `duration`, `error: ScheduleErrorInfo` |
| `"skipped"` | Same as above | `skipReason: "overlap" \| "max-concurrency" \| "wrapper" \| "lock"` |

## Overlap Policies & Bounded Concurrency

When a new tick arrives while a previous run is still physically active, `@sunxjs/schedule` provides exactly two bounded, predictable policies:

| Policy | Configuration | Effective Concurrency Cap | Behavior at Capacity | Metrics & Event |
|---|---|---|---|---|
| **Skip overlap (default)** | `overlap: "skip"` | Fixed at `1` (explicit `maxConcurrent > 1` throws `ScheduleDefinitionError`) | Drops the incoming tick; **never queues or backfills** | `stats.skipped++`, emits `schedule.skipped` (`reason: "overlap"`) |
| **Bounded concurrency** | `overlap: "allow"` + `maxConcurrent: N` | Up to `N` concurrent runs (default `1`) | Drops incoming ticks once `N` runs are active | `stats.skipped++`, emits `schedule.skipped` (`reason: "max-concurrency"`) |

During sustained overlap, `schedule.skipped` warning logs are automatically throttled to once per 60 seconds (reporting `suppressedCount` and `oldestRunAge`) so high-frequency tasks cannot flood logs.

:::warning Why `@sunxjs/schedule` Intentionally Has No `"queue"` Policy

Buffering overdue ticks in process memory turns a brief downstream slowdown into an unbounded memory spiral (OOM), and any queued backlog vanishes on process restart. Whenever every single trigger must be queued sequentially without loss, enqueue a durable job into [`@sunxjs/queue`](/en/infra/queue).

:::

## Complete Example: SaaS Tenant Dynamic Schedule Controller

This runnable example exposes `Scheduler` via an `@sunxjs/http` controller so tenants can create, list, pause, resume, manually trigger, and delete custom report schedules — verified in-memory via `HttpFactory.create()` + `app.inject()` without binding a port:

```ts
// demo-tenant-schedules.ts — Run: bun run demo-tenant-schedules.ts
import { defineModule, Injectable } from "@sunxjs/core";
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
  type RouteContext,
} from "@sunxjs/http";
import {
  DuplicateScheduleError,
  ScheduleDefinitionError,
  ScheduleModule,
  ScheduleNotFoundError,
  Scheduler,
  type ScheduleSnapshot,
} from "@sunxjs/schedule";

interface CreateReportScheduleBody {
  readonly reportId: string;
  readonly expression: string;
  readonly timezone?: string;
  readonly timeout?: number;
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
    status: snapshot.status,
    running: snapshot.stats.activeRuns > 0,
    definition: snapshot.definition,
    stats: snapshot.stats,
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
  list(ctx: RouteContext<"/:tenantId">) {
    const prefix = `tenant:${ctx.params.tenantId}:report:`;
    return this.scheduler
      .list()
      .filter((entry) => entry.definition.id.startsWith(prefix))
      .map(serializeSnapshot);
  }

  @Post("/")
  async create(ctx: RouteContext<"/:tenantId">) {
    const body = (await ctx.request.json()) as CreateReportScheduleBody;
    const tenantId = ctx.params.tenantId;
    const id = this.#scheduleId(tenantId, body.reportId);

    try {
      const snapshot = this.scheduler.cron(
        id,
        body.expression,
        async ({ runId, signal }) => {
          await this.reports.generate(tenantId, body.reportId, runId, signal);
        },
        {
          timezone: body.timezone ?? "Asia/Shanghai",
          overlap: "skip",
          timeout: body.timeout ?? 30_000,
          description: `Tenant ${tenantId} report ${body.reportId}`,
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
  pause(ctx: RouteContext<"/:tenantId/:reportId">) {
    const id = this.#scheduleId(ctx.params.tenantId, ctx.params.reportId);
    const abortRunning = ctx.query.get("abortRunning") === "true";
    if (!this.scheduler.pause(id, { abortRunning })) {
      throw new NotFoundError(`Schedule "${id}" cannot be paused.`);
    }
    return serializeSnapshot(this.scheduler.get(id)!);
  }

  @Post("/:reportId/resume")
  resume(ctx: RouteContext<"/:tenantId/:reportId">) {
    const id = this.#scheduleId(ctx.params.tenantId, ctx.params.reportId);
    if (!this.scheduler.resume(id)) {
      throw new NotFoundError(`Schedule "${id}" cannot be resumed.`);
    }
    return serializeSnapshot(this.scheduler.get(id)!);
  }

  @Post("/:reportId/trigger")
  async triggerNow(ctx: RouteContext<"/:tenantId/:reportId">) {
    const id = this.#scheduleId(ctx.params.tenantId, ctx.params.reportId);
    try {
      const result = await this.scheduler.trigger(id);
      const snapshot = this.scheduler.get(id);
      return {
        result,
        snapshot: snapshot ? serializeSnapshot(snapshot) : null,
      };
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) {
        throw new NotFoundError(`Schedule "${id}" does not exist.`);
      }
      throw error;
    }
  }

  @Delete("/:reportId")
  remove(ctx: RouteContext<"/:tenantId/:reportId">) {
    const id = this.#scheduleId(ctx.params.tenantId, ctx.params.reportId);
    if (!this.scheduler.remove(id, { abortRunning: true })) {
      throw new NotFoundError(`Schedule "${id}" does not exist.`);
    }
    return null;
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

const app = await HttpFactory.create(rootModule);
try {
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

## Next Steps

- Learn timeout semantics, cooperative `AbortSignal` cancellation, and graceful shutdown draining: **[Timeouts & Cancellation](/en/infra/schedule/cancellation)**.
- Wire `wrapExecution`, `ScheduleLock`, `onError`, `SCHEDULE_EVENTS`, all `ScheduleError` classes, and cluster HA patterns: **[Hooks, Events, Errors & Distributed Patterns](/en/infra/schedule/extensions-and-patterns)**.
