---
title: Hooks, Events, Errors & Distributed Patterns
---

# Hooks, Events, Errors & Distributed Patterns

In production, scheduled tasks rarely operate in isolation: you need distributed tracing, duration telemetry, scoped database transactions, distributed mutual exclusion, deduplicated alerting, Prometheus/OpenTelemetry metrics, typed error handling, and **cluster-wide single execution** across replicas. This chapter covers every extension point and production pattern in `@sunxjs/schedule`.

## 1. Execution Wrapper Hook (`wrapExecution`)

`ScheduleModuleOptions.wrapExecution` wraps every scheduled run with a frozen context and an idempotent `next()` callback:

```ts
export interface ScheduleExecutionWrapContext {
  readonly scheduleId: string; // Unique schedule definition ID
  readonly name: string;       // Human-readable name (matches scheduleId)
  readonly runId: string;      // Unique ID for this specific run
  readonly attempt: number;    // Execution attempt number (always 1 — no built-in retries)
}

export type ScheduleExecutionWrapper = <T>(
  context: ScheduleExecutionWrapContext,
  next: () => Promise<T>,
) => Promise<T>;
```

### Fault Isolation & Exact `next()` Contract

`@sunxjs/schedule` enforces strict isolation and idempotency guarantees around `wrapExecution`:

- **Idempotent `next()`**: Calling `next()` more than once returns the same underlying Promise and never runs the task twice.
- **Returns normally without calling `next()`**: Treated as an **intentional skip** — logs debug `schedule.wrapExecutionSkippedNext`, rolls back the `runs` increment, increments `stats.skipped`, emits `schedule.skipped`, and resolves `ScheduleRunResult` as `{ status: "skipped", skipReason: "wrapper" }` (and automatically releases any acquired `ScheduleLock` lease).
- **Throws or rejects before `next()`**: Logs error `schedule.wrapExecutionFailed` and **falls back to executing the task directly**, preventing buggy instrumentation from breaking business schedules.
- **Throws or rejects after `next()` (including `finally`)**: Logs `schedule.wrapExecutionFailed` without overwriting the task's actual succeeded/failed outcome and never re-runs the task.
- **Hangs before `next()` until `timeout`**: Once timed out, the scheduler will not run the task even if the wrapper settles later.

### Example A: Composable Wrappers (Tracing + Slow-Run Duration Logging)

Build an onion-style `composeScheduleWrappers(...wrappers)` helper to chain `scheduleTraceWrapper()` from `@sunxjs/logger` with a duration telemetry wrapper:

```ts
// demo-composed-wrappers.ts
import { LOGGER, type Logger } from "@sunxjs/core";
import { scheduleTraceWrapper } from "@sunxjs/logger";
import {
  ScheduleModule,
  type ScheduleExecutionWrapContext,
  type ScheduleExecutionWrapper,
} from "@sunxjs/schedule";
import { AppConfig } from "./config.ts";

export function composeScheduleWrappers(
  ...wrappers: readonly ScheduleExecutionWrapper[]
): ScheduleExecutionWrapper {
  return <T>(context: ScheduleExecutionWrapContext, next: () => Promise<T>): Promise<T> => {
    const dispatch = (index: number): Promise<T> => {
      const wrapper = wrappers[index];
      if (!wrapper) return next();
      let downstream: Promise<T> | undefined;
      return wrapper(context, () => (downstream ??= dispatch(index + 1)));
    };
    return dispatch(0);
  };
}

export function createDurationWrapper(
  logger: Logger,
  slowThreshold = 5_000,
): ScheduleExecutionWrapper {
  return async (ctx, next) => {
    const startNs = Bun.nanoseconds();
    try {
      const result = await next();
      const duration = Math.round((Bun.nanoseconds() - startNs) / 1_000_000);
      if (duration >= slowThreshold) {
        logger.warn("Slow scheduled execution", {
          scheduleId: ctx.scheduleId,
          runId: ctx.runId,
          duration,
        });
      }
      return result;
    } catch (error) {
      const duration = Math.round((Bun.nanoseconds() - startNs) / 1_000_000);
      logger.error("Scheduled execution threw", error, {
        scheduleId: ctx.scheduleId,
        runId: ctx.runId,
        duration,
      });
      throw error;
    }
  };
}

export const scheduleModule = ScheduleModule.forRootAsync({
  inject: [AppConfig, LOGGER],
  useFactory: (config: AppConfig, logger: Logger) => ({
    timezone: config.values.schedule.timezone,
    wrapExecution: composeScheduleWrappers(
      // Layer 1: mint W3C traceId / spanId and bind log context
      scheduleTraceWrapper({
        extraContext: (ctx) => ({ component: "cron", scheduleKey: ctx.scheduleId }),
      }),
      // Layer 2: log duration with traceId already bound
      createDurationWrapper(logger, 5_000),
    ),
  }),
});
```

### Example B: Multi-Tenant / Database Transaction Wrapper

Combine `wrapExecution` with `AsyncLocalStorage` to open a scoped database transaction and tenant/actor audit context for every run, allowing downstream repositories to access `getScheduleDbContext()` without threading `tx` through every signature:

```ts
// demo-tx-wrapper.ts — Run: bun run demo-tx-wrapper.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { createScheduler, type ScheduleExecutionWrapper } from "@sunxjs/schedule";

interface DbTransaction {
  readonly txId: string;
  query(sql: string, params?: readonly unknown[]): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

interface DbPool {
  beginTransaction(meta: {
    readonly actor: string;
    readonly tenantId: string;
  }): Promise<DbTransaction>;
}

export interface ScheduleExecutionScope {
  readonly tenantId: string;
  readonly actor: string;
  readonly runId: string;
  readonly tx: DbTransaction;
}

const dbScopeAls = new AsyncLocalStorage<ScheduleExecutionScope>();

export function getScheduleDbContext(): ScheduleExecutionScope {
  const store = dbScopeAls.getStore();
  if (!store) {
    throw new Error("No active schedule database transaction in AsyncLocalStorage.");
  }
  return store;
}

export function createTransactionalWrapper(pool: DbPool): ScheduleExecutionWrapper {
  return async (ctx, next) => {
    const match = /^tenant:([^:]+):/.exec(ctx.scheduleId);
    const tenantId = match?.[1] ?? "system";
    const actor = `schedule:${ctx.scheduleId}`;
    const tx = await pool.beginTransaction({ actor, tenantId });

    try {
      const result = await dbScopeAls.run({ tenantId, actor, runId: ctx.runId, tx }, next);
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  };
}

const demoPool: DbPool = {
  async beginTransaction({ actor, tenantId }) {
    const txId = crypto.randomUUID().slice(0, 8);
    console.log(`[tx:${txId}] BEGIN tenant=${tenantId} actor=${actor}`);
    return {
      txId,
      async query(sql) {
        console.log(`[tx:${txId}] EXEC ${sql}`);
      },
      async commit() {
        console.log(`[tx:${txId}] COMMIT`);
      },
      async rollback() {
        console.log(`[tx:${txId}] ROLLBACK`);
      },
    };
  },
};

await using scheduler = createScheduler({
  keepAlive: false,
  wrapExecution: createTransactionalWrapper(demoPool),
});

scheduler.interval("tenant:acme:ledger-rollup", 60_000, async () => {
  const { tenantId, tx } = getScheduleDbContext();
  await tx.query(`UPDATE ledger_summary SET synced_at = NOW() WHERE tenant_id = '${tenantId}'`);
});

await scheduler.start();
await scheduler.trigger("tenant:acme:ledger-rollup");
```

## 2. Built-in Distributed Lock Interface (`ScheduleLock`)

For multi-replica workloads that only need lightweight single-node mutual exclusion without a durable queue, `@sunxjs/schedule` provides a first-class `lock?: ScheduleLock` option on both `ScheduleModuleOptions` and per-schedule definitions/decorators:

```ts
export interface ScheduleLockLease {
  release(): void | Promise<void>;
}

export interface ScheduleLock {
  acquire(
    scheduleName: string,
    context: ScheduleTaskContext,
  ): Promise<ScheduleLockLease | null | undefined>;
}
```

### Runtime Semantics

- **Lock acquired** (returns a `ScheduleLockLease`): Runs the task (inside `wrapExecution` if configured) and automatically invokes `lease.release()` in `finally`. Release failures are logged as `schedule.lockReleaseFailed` without masking the task result.
- **Lock not acquired** (returns `null` or `undefined`): Skips the run cleanly with `skipReason: "lock"` (rolls back `runs`, increments `stats.skipped`, and emits `schedule.skipped`).
- **Acquisition throws/rejects**: Marks the run as failed (`stats.failed++`, notifies `onError`) rather than double-running across nodes (fail-closed).

### Example: Redis `SET NX PX` + Lua `ScheduleLock` via `Bun.RedisClient`

```ts
// redis-schedule-lock.ts
import {
  ScheduleModule,
  type ScheduleLock,
  type ScheduleLockLease,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export function createRedisScheduleLock(
  redis: Bun.RedisClient,
  options: { readonly ttl: number; readonly keyPrefix?: string },
): ScheduleLock {
  const prefix = options.keyPrefix ?? "sunx:schedule:lock";

  return {
    async acquire(
      scheduleName: string,
      context: ScheduleTaskContext,
    ): Promise<ScheduleLockLease | null> {
      const key = `${prefix}:${scheduleName}`;
      const owner = `${process.pid}:${context.runId}`;
      const reply = await redis.send("SET", [key, owner, "NX", "PX", String(options.ttl)]);
      if (reply !== "OK") return null;

      return {
        async release() {
          // Compare-and-delete atomically so a slow run never deletes another pod's lock
          await redis.send("EVAL", [RELEASE_LOCK_LUA, "1", key, owner]);
        },
      };
    },
  };
}

// Configure a module-wide default lock (or override per @Cron / add() via options.lock)
export function createLockedScheduleModule(redis: Bun.RedisClient) {
  return ScheduleModule.forRoot({
    timezone: "Asia/Shanghai",
    timeout: 45_000,
    lock: createRedisScheduleLock(redis, { ttl: 50_000 }),
  });
}
```

## 3. Global Failure & Timeout Hook (`onError`)

Whenever any task throws or times out, the scheduler invokes `ScheduleModuleOptions.onError(context)` as a non-blocking side-channel hook:

- **Non-blocking & fault-isolated**: Returned Promises are not awaited; synchronous throws and async rejections are caught and logged as `schedule.onErrorThrew` / `schedule.onErrorRejected`.
- **`ScheduleFailureContext`**: `{ id, runId, kind, source, startedAt, duration, timedOut, error }`, letting you route timeouts (`timedOut === true`, `error` is `ScheduleTimeoutError`) separately from regular business failures.

### Example: Deduplicated Slack / PagerDuty Alert Router

```ts
// demo-alert-router.ts
import { ScheduleModule, type ScheduleFailureContext } from "@sunxjs/schedule";

export interface ScheduleAlertRouterOptions {
  readonly slackWebhookUrl: string;
  readonly pagerDutyEventsUrl: string;
  readonly pagerDutyRoutingKey: string;
  /** Cooldown window per (scheduleId, category) fingerprint in ms; defaults to 5 minutes. */
  readonly dedupWindow?: number;
}

interface DedupEntry {
  lastSentAt: number;
  suppressed: number;
}

function summarizeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || "Error", message: error.message };
  }
  return { name: "Error", message: String(error) };
}

export function createScheduleAlertRouter(
  options: ScheduleAlertRouterOptions,
): (failure: ScheduleFailureContext) => Promise<void> {
  const window = options.dedupWindow ?? 5 * 60_000;
  const fingerprints = new Map<string, DedupEntry>();

  return async (failure: ScheduleFailureContext): Promise<void> => {
    const err = summarizeError(failure.error);
    const category = failure.timedOut ? "timeout" : err.name;
    const key = `${failure.id}:${category}`;
    const now = Date.now();

    const prev = fingerprints.get(key);
    if (prev && now - prev.lastSentAt < window) {
      prev.suppressed++;
      return;
    }

    const suppressedSinceLast = prev?.suppressed ?? 0;
    fingerprints.set(key, { lastSentAt: now, suppressed: 0 });
    const sourceLabel = failure.source.type === "decorator" ? failure.source.module : "dynamic";

    if (failure.timedOut) {
      await fetch(options.pagerDutyEventsUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          routing_key: options.pagerDutyRoutingKey,
          event_action: "trigger",
          dedup_key: `sunx-schedule-timeout:${failure.id}`,
          payload: {
            summary: `[Schedule Timeout] ${failure.id} exceeded deadline (${failure.duration}ms)`,
            severity: "error",
            source: sourceLabel,
            custom_details: {
              runId: failure.runId,
              kind: failure.kind,
              suppressedSinceLast,
              error: err.message,
            },
          },
        }),
      });
      return;
    }

    const suppressedNote =
      suppressedSinceLast > 0 ? ` (+${suppressedSinceLast} suppressed in previous window)` : "";

    await fetch(options.slackWebhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text:
          `:warning: *Schedule Failed* \`${failure.id}\` (${failure.kind}) ` +
          `in ${failure.duration}ms — *${err.name}*: ${err.message}${suppressedNote}\n` +
          `runId=\`${failure.runId}\` source=\`${sourceLabel}\``,
      }),
    });
  };
}

export const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  timeout: 30_000,
  onError: createScheduleAlertRouter({
    slackWebhookUrl: process.env.SLACK_ALERT_WEBHOOK ?? "https://hooks.slack.com/services/demo",
    pagerDutyEventsUrl: "https://events.pagerduty.com/v2/enqueue",
    pagerDutyRoutingKey: process.env.PAGERDUTY_ROUTING_KEY ?? "demo-routing-key",
    dedupWindow: 5 * 60_000,
  }),
});
```

## 4. Domain Event Bus (`SCHEDULE_EVENTS`) & Observability

`@sunxjs/schedule` emits 12 stable domain events over Core's `EVENT_BUS` with frozen payloads and a strongly typed `ScheduleEventPayloadMap`. Listener exceptions are caught and logged as `schedule.eventListenerFailed` so they never disrupt the scheduler.

### Complete `SCHEDULE_EVENTS` Reference

| Constant (`SCHEDULE_EVENTS.*`) | Event String | Payload Interface & Fields |
|---|---|---|
| `ScheduleRegistered` | `"schedule.registered"` | `ScheduleRegisteredEvent`: `{ id, kind, source }` |
| `ScheduleRemoved` | `"schedule.removed"` | `ScheduleIdEvent`: `{ id }` |
| `SchedulePaused` | `"schedule.paused"` | `ScheduleIdEvent`: `{ id }` |
| `ScheduleResumed` | `"schedule.resumed"` | `ScheduleIdEvent`: `{ id }` |
| `ScheduleSkipped` | `"schedule.skipped"` | `ScheduleSkippedEvent`: `{ id, runId, reason }` (`"overlap" \| "max-concurrency"` for concurrency; `"lock"` / `"wrapper"` when skipped by lock/wrapper) |
| `ScheduleStarted` | `"schedule.started"` | `ScheduleStartedEvent`: `{ id, runId, kind, scheduledAt, startedAt }` |
| `ScheduleSucceeded` | `"schedule.succeeded"` | `ScheduleSucceededEvent`: `{ id, runId, duration }` |
| `ScheduleFailed` | `"schedule.failed"` | `ScheduleFailedEvent`: `{ id, runId, duration, error: ScheduleErrorInfo }` |
| `ScheduleTimedOut` | `"schedule.timedOut"` | `ScheduleTimedOutEvent`: `{ id, runId, timeout }` |
| `SchedulerStarted` | `"scheduler.started"` | `Readonly<Record<string, never>>` (`{}`) |
| `SchedulerStopping` | `"scheduler.stopping"` | `Readonly<Record<string, never>>` (`{}`) |
| `SchedulerStopped` | `"scheduler.stopped"` | `SchedulerStoppedEvent`: `{ unfinished: readonly string[] }` |

### Wiring `@sunxjs/observability` & Custom Event Subscribers

[`@sunxjs/observability`](/en/ops/observability) ships `scheduleTelemetry(events, telemetry)` (`@sunxjs/observability/schedule`), automatically mapping `SCHEDULE_EVENTS` into low-cardinality `schedule.runs`, `schedule.run.duration`, and `scheduler.lifecycle` metrics:

```ts
// demo-events-and-observability.ts
import { createApp, defineModule, EVENT_BUS, LOGGER } from "@sunxjs/core";
import { scheduleTraceWrapper } from "@sunxjs/logger";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";
import { scheduleTelemetry } from "@sunxjs/observability/schedule";
import {
  SCHEDULE_EVENTS,
  ScheduleModule,
  Scheduler,
  type ScheduleSkippedEvent,
  type SchedulerStoppedEvent,
} from "@sunxjs/schedule";

const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  wrapExecution: scheduleTraceWrapper(),
});

const app = createApp(defineModule({ name: "Root", imports: [scheduleModule] }));
await app.init();

const events = app.get(EVENT_BUS);
const logger = app.get(LOGGER);
const prometheus = createPrometheusTelemetry();

// 1. One-line official telemetry bridge
const stopMetrics = scheduleTelemetry(events, prometheus);

// 2. Custom operational event subscriptions
const stopAudit = [
  events.on(SCHEDULE_EVENTS.ScheduleSkipped, (payload) => {
    const data = payload as ScheduleSkippedEvent;
    logger.warn("Schedule tick skipped", data);
  }),
  events.on(SCHEDULE_EVENTS.SchedulerStopped, (payload) => {
    const data = payload as SchedulerStoppedEvent;
    if (data.unfinished.length > 0) {
      logger.error("Scheduler exited with unfinished runs", undefined, {
        unfinished: data.unfinished,
      });
    }
  }),
];

await app.start();
const scheduler = app.get(Scheduler);
scheduler.interval("health.ping", 30_000, async () => {
  /* ... */
});
await scheduler.trigger("health.ping");

console.log(prometheus.render());

stopMetrics();
for (const unsub of stopAudit) unsub();
await app.stop();
await app.close();
```

## 5. Complete Error Hierarchy (All 9 `ScheduleError` Classes)

Every scheduler error extends `ScheduleError`. Always branch using `instanceof` and structured properties rather than parsing error messages:

| Error Class | Extra Fields | Typical Cause |
|---|---|---|
| `ScheduleError` | — | Base class for all `@sunxjs/schedule` errors |
| `ScheduleConfigurationError` | — | Invalid `ScheduleModule.forRoot()`, `forRootAsync()`, `createScheduler()`, `stop()`, `pause()`, or `remove()` options |
| `ScheduleDefinitionError` | — | Invalid Cron expression, IANA timezone, delay/interval range, ID, `maxConcurrent > 1` on `skip`/`once`, non-Singleton or empty provider, or module outside the app graph |
| `DuplicateScheduleError` | `readonly id: string` | Registering a schedule whose `id` already exists |
| `ScheduleLimitError` | `readonly limit: number` | Registry hit `maxSchedules` with no evictable completed dynamic `once` entries |
| `ScheduleNotFoundError` | `readonly id: string` | `scheduler.trigger(id)` called with an unknown schedule ID |
| `ScheduleFinishedError` | `readonly id: string` | `scheduler.trigger(id)` called on a `once` task that already started or reached a terminal state |
| `ScheduleStoppedError` | — | Calling `add()`, `trigger()`, `start()`, etc. while the scheduler is stopping, stopped, or disposed |
| `ScheduleTimeoutError` | `readonly id: string`, `readonly timeout: number` | Passed as `AbortSignal.reason` and to `onError` when a run exceeds `timeout` |

```ts
import {
  DuplicateScheduleError,
  ScheduleDefinitionError,
  ScheduleError,
  ScheduleLimitError,
  ScheduleStoppedError,
  type Scheduler,
} from "@sunxjs/schedule";

function registerTenantJob(scheduler: Scheduler, id: string, expression: string) {
  try {
    return scheduler.cron(id, expression, async () => {
      /* ... */
    });
  } catch (error) {
    if (error instanceof DuplicateScheduleError) {
      throw new Error(`Schedule ${error.id} already exists`);
    }
    if (error instanceof ScheduleLimitError) {
      throw new Error(`Schedule registry reached capacity (${error.limit})`);
    }
    if (error instanceof ScheduleDefinitionError) {
      throw new Error(`Invalid schedule definition: ${error.message}`);
    }
    if (error instanceof ScheduleStoppedError) {
      throw new Error("Scheduler is stopped and cannot accept new registrations");
    }
    if (error instanceof ScheduleError) {
      throw new Error(`Schedule error: ${error.message}`);
    }
    throw error;
  }
}
```

## 6. Cluster High Availability: `Schedule → @sunxjs/queue` Pattern

In Kubernetes or multi-replica deployments, every pod's `@Cron` fires on schedule. Compare the three production architectures:

| Architecture | Cluster-Wide Single Execution | Automatic Retries & Backoff | Crash-Safe Durability | Best Fit |
|---|---|---|---|---|
| `@sunxjs/schedule` alone | No (runs on every pod) | No | No | Local cache refresh, per-pod metrics, temp-file cleanup |
| `ScheduleLock` (e.g., Redis `SET NX PX`) | Yes (leader acquires lock; followers skip with `skipReason: "lock"`) | No | No (mid-run crash waits for next tick) | Best-effort cluster sweeps and index compaction |
| **Schedule → `@sunxjs/queue` Deduplicated Enqueue (Recommended)** | **Yes (atomic `jobId` dedup)** | **Yes (exponential backoff + jitter + DLQ)** | **Yes (persisted in Redis / BullMQ)** | **Billing, settlements, invoicing, reconciliation, compliance jobs** |

### Complete Production Example: Daily Settlement Cron → Deduplicated Queue + End-to-End Tracing

1. Every replica's `SettlementScheduler` fires at `02:00 Asia/Shanghai`.
2. It derives a deterministic business-timezone date bucket (`bizDate`) from `ctx.scheduledAt`.
3. It enqueues into [`@sunxjs/queue`](/en/infra/queue) with `jobId: \`daily-settlement:${bizDate}\`` and `deduplicationTtl` — concurrent enqueues across replicas deduplicate atomically so only one job enters the queue, while other replicas receive `{ deduplicated: true }`.
4. Combining `scheduleTraceWrapper()` (`@sunxjs/logger`) with `queueTraceInterceptor()` (`@sunxjs/logger/queue`) propagates the W3C `traceId` seamlessly from the Cron trigger into the consuming worker pod.

```ts
// demo-schedule-plus-queue.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { scheduleTraceWrapper } from "@sunxjs/logger";
import { queueTraceInterceptor } from "@sunxjs/logger/queue";
import {
  Process,
  Processor,
  QueueManager,
  QueueModule,
  type JobContext,
} from "@sunxjs/queue";
import { RedisQueueDriver } from "@sunxjs/queue/redis";
import { Cron, ScheduleModule, type ScheduleTaskContext } from "@sunxjs/schedule";
import { AppConfig } from "./config.ts";

interface DailySettlementPayload {
  readonly bizDate: string;
  readonly triggeredByRunId: string;
}

/** Format a stable YYYY-MM-DD bucket in the business IANA timezone (avoids UTC date-shift bugs). */
function formatDateBucket(epoch: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epoch));
}

// 1. Trigger side: fast (5s timeout), only computes the time bucket and enqueues idempotently
@Injectable(QueueManager)
export class SettlementScheduler {
  constructor(private readonly queues: QueueManager) {}

  @Cron("0 2 * * *", {
    id: "settlement.daily.trigger",
    timezone: "Asia/Shanghai",
    timeout: 5_000,
    description: "Enqueue deduplicated daily settlement job at 02:00 CST",
  })
  async enqueueDailySettlement(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;

    const bizDate = formatDateBucket(ctx.scheduledAt, "Asia/Shanghai");
    const queue = this.queues.queue<DailySettlementPayload>("settlement");

    const job = await queue.enqueue(
      "run-daily",
      { bizDate, triggeredByRunId: ctx.runId },
      {
        jobId: `daily-settlement:${bizDate}`,
        deduplicationTtl: 24 * 60 * 60_000,
        maxAttempts: 5,
        timeout: 120_000,
        backoff: {
          type: "exponential",
          delay: 5_000,
          maxDelay: 300_000,
          jitter: true,
        },
      },
    );

    if (job.deduplicated) return;
  }
}

// 2. Execution side: consumed by any healthy worker with persistence, retries, and DLQ
@Injectable()
@Processor("settlement", { concurrency: 2 })
export class SettlementProcessor {
  @Process("run-daily")
  async handleDailySettlement(job: JobContext<DailySettlementPayload>): Promise<void> {
    if (job.signal.aborted) return;
    job.log("Running daily settlement", {
      bizDate: job.data.bizDate,
      attempt: job.attempt,
    });
    // Execute idempotent settlement work (logs automatically inherit the upstream Cron W3C traceId)
  }
}

// 3. Production module wiring
const queueModule = QueueModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    driver: new RedisQueueDriver({
      url: config.getOrThrow("redis.url"),
      keyPrefix: "prod:queue",
      consumerGroup: "settlement-workers",
    }),
    ownsDriver: true,
    interceptors: [queueTraceInterceptor()],
  }),
});

const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  wrapExecution: scheduleTraceWrapper(),
  shutdown: { timeout: 10_000, abortRunning: true },
});

const settlementModule = defineModule({
  name: "SettlementModule",
  imports: [queueModule],
  providers: [SettlementScheduler, SettlementProcessor],
});

export const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [queueModule, settlementModule, scheduleModule],
  }),
);
```

:::tip Further Reading

- Explore durable queue drivers (Redis Streams / BullMQ / RabbitMQ) and DLQ replay in [`@sunxjs/queue` Task Queue](/en/infra/queue).
- Connect structured logs and metrics to your monitoring stack with [`@sunxjs/logger` Structured Logging](/en/ops/logger) and [`@sunxjs/observability` Metrics & Tracing](/en/ops/observability).

:::
