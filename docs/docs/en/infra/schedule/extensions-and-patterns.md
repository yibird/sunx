---
title: Extensions & Distributed Patterns
---

# Extensions & Distributed Patterns

In production, scheduled jobs rarely operate in isolation: you need automatic distributed trace propagation, unified duration logging, scoped database transactions or tenant context, structured failure/timeout alert routing, Prometheus/OpenTelemetry metrics, and **cluster-wide single execution** across multiple replicas.

This chapter covers every extension hook in `@sunxjs/schedule` along with production-ready composition patterns.

## 1. The `wrapExecution` Hook (`ScheduleExecutionWrapper`)

`ScheduleModuleOptions.wrapExecution` wraps every scheduled execution with a frozen context and an idempotent `next()` callback:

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

### Fault Isolation & the `next()` Contract

`@sunxjs/schedule` treats `wrapExecution` strictly as a **fault-isolated around-execution hook** so a buggy instrumentation wrapper can never silently suppress business schedules:

- **Idempotent `next()`**: Calling `next()` more than once returns the same underlying Promise and never executes the task twice.
- **Throws / rejects before `next()`**: Logs `schedule.wrapExecutionFailed` and **falls back to executing the task directly**.
- **Returns without calling `next()`**: Logs `schedule.wrapExecutionSkippedNext` warning and **falls back to executing the task directly**.
- **Throws after `next()` (including `finally`)**: Logs `schedule.wrapExecutionFailed` without overwriting the task's actual succeeded/failed outcome and never re-runs the task.
- **Hangs before `next()` until timeout**: Once the run times out, the scheduler will **not** backfill the task even if the hook resolves later.

:::warning Crucial Invariant: Never Skip `next()` Inside `wrapExecution` to Gate Execution

Because `Scheduler` falls back to direct execution whenever a wrapper omits `next()`, **writing `if (!locked) return;` inside a `wrapExecution` Redis lock hook will log `schedule.wrapExecutionSkippedNext` and run the task anyway on every follower pod!**

Choose one of two safe patterns instead:

1. **Lightweight distributed mutex (Fail-Closed wrapper)**: Acquire the lock inside `wrapExecution`, propagate ownership via `AsyncLocalStorage`, **always call `await next()`**, and guard the task body with `if (!isScheduleLeader()) return;`. If Redis fails and triggers the fallback path, `isScheduleLeader()` safely evaluates to `false` (fail-closed).
2. **Mission-critical jobs (Recommended)**: Use the **Schedule → `@sunxjs/queue` deduplicated enqueue** pattern in Section 4 — zero custom locks, durable persistence, and automatic retries.

:::

### Example A: Composable Wrappers (Tracing + Duration Telemetry + Redis Leader Lock)

Build a reusable `composeScheduleWrappers(...wrappers)` helper to chain `scheduleTraceWrapper()` from `@sunxjs/logger`, a slow-run duration wrapper, and a fail-closed `Bun.RedisClient` `SET NX PX` leader-lock wrapper with atomic Lua release:

```ts
// demo-composed-wrappers.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { Injectable, LOGGER, type Logger } from "@sunxjs/core";
import { AppConfig } from "./config.ts";
import { scheduleTraceWrapper } from "@sunxjs/logger";
import {
  Cron,
  ScheduleModule,
  type ScheduleExecutionWrapContext,
  type ScheduleExecutionWrapper,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

// 1. Onion-style wrapper composer with idempotent per-layer next()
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

// 2. Duration & slow-execution wrapper (runs inside scheduleTraceWrapper so logs include traceId)
export function createDurationWrapper(
  logger: Logger,
  slowThresholdMs = 5_000,
): ScheduleExecutionWrapper {
  return async (ctx, next) => {
    const startNs = Bun.nanoseconds();
    try {
      const result = await next();
      const durationMs = Math.round((Bun.nanoseconds() - startNs) / 1_000_000);
      if (durationMs >= slowThresholdMs) {
        logger.warn("Slow scheduled execution", {
          scheduleId: ctx.scheduleId,
          runId: ctx.runId,
          durationMs,
        });
      }
      return result;
    } catch (error) {
      const durationMs = Math.round((Bun.nanoseconds() - startNs) / 1_000_000);
      logger.error("Scheduled execution threw", error, {
        scheduleId: ctx.scheduleId,
        runId: ctx.runId,
        durationMs,
      });
      throw error;
    }
  };
}

// 3. Fail-closed Redis SET NX PX leader-lock wrapper using native Bun.RedisClient
interface LeaderLockState {
  readonly acquired: boolean;
  readonly lockKey: string;
  readonly owner: string;
}

const leaderLockAls = new AsyncLocalStorage<LeaderLockState>();

/** Returns true only when this pod holds the Redis leader lock (fail-closed if Redis is down). */
export function isScheduleLeader(): boolean {
  return leaderLockAls.getStore()?.acquired === true;
}

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface RedisLockWrapperOptions {
  /** Lock TTL in milliseconds (exceed max run time or cover cross-pod clock skew). */
  readonly ttlMs: number;
  /** Key prefix, defaults to "sunx:schedule:lock". */
  readonly keyPrefix?: string;
}

export function createRedisLockWrapper(
  redis: Bun.RedisClient,
  options: RedisLockWrapperOptions,
): ScheduleExecutionWrapper {
  const prefix = options.keyPrefix ?? "sunx:schedule:lock";

  return async (ctx, next) => {
    const lockKey = `${prefix}:${ctx.scheduleId}`;
    const owner = `${process.pid}:${ctx.runId}`;

    // Atomic acquire: set only if absent with millisecond expiration
    const reply = await redis.send("SET", [lockKey, owner, "NX", "PX", String(options.ttlMs)]);
    const acquired = reply === "OK";

    try {
      // Always invoke next() and propagate leadership via AsyncLocalStorage
      return await leaderLockAls.run({ acquired, lockKey, owner }, next);
    } finally {
      if (acquired) {
        // Compare-and-delete atomically so a slow run never deletes another pod's renewed lock
        await redis.send("EVAL", [RELEASE_LOCK_LUA, "1", lockKey, owner]);
      }
    }
  };
}

// 4. Guard the task body with isScheduleLeader() so only the winning replica executes
@Injectable()
export class CacheCompactionTasks {
  @Cron("*/5 * * * *", {
    id: "cache.compact",
    timezone: "Asia/Shanghai",
    timeout: 45_000,
  })
  async compactGlobalIndex(ctx: ScheduleTaskContext): Promise<void> {
    if (!isScheduleLeader() || ctx.signal.aborted) return;
    await runGlobalCompaction(ctx.signal);
  }
}

// 5. Wire all three wrappers outer-to-inner in ScheduleModule.forRootAsync()
export function createProductionScheduleModule(redis: Bun.RedisClient) {
  return ScheduleModule.forRootAsync({
    inject: [AppConfig, LOGGER],
    useFactory: (config: AppConfig, logger: Logger) => ({
      timezone: config.values.schedule.timezone,
      wrapExecution: composeScheduleWrappers(
        // Layer 1: mint a fresh W3C traceId / spanId and bind log context
        scheduleTraceWrapper({
          extraContext: (ctx) => ({ component: "cron", scheduleKey: ctx.scheduleId }),
        }),
        // Layer 2: measure duration with traceId already bound
        createDurationWrapper(logger, 5_000),
        // Layer 3: acquire Redis leader lock and propagate ownership to the task
        createRedisLockWrapper(redis, { ttlMs: 50_000 }),
      ),
    }),
  });
}

async function runGlobalCompaction(_signal: AbortSignal): Promise<void> {
  // Perform global index compaction
}
```

### Example B: Custom Multi-Tenant / Database Transaction Wrapper

You can also use `wrapExecution` + `AsyncLocalStorage` to bind a scoped database transaction and tenant/actor audit context for every scheduled run — letting downstream repositories call `getScheduleDbContext()` without threading transaction parameters through every method signature:

```ts
// demo-tx-wrapper.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { createScheduler, type ScheduleExecutionWrapper } from "@sunxjs/schedule";

interface DbTransaction {
  readonly txId: string;
  query(sql: string, params?: readonly unknown[]): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

interface DbPool {
  beginTransaction(meta: { readonly actor: string; readonly tenantId: string }): Promise<DbTransaction>;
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

/**
 * Opens a scoped database transaction & tenant audit context per scheduled run:
 * - Extracts tenantId from `tenant:<tenantId>:*` IDs (falls back to "system");
 * - Commits on success and rolls back automatically on error.
 */
export function createTransactionalWrapper(pool: DbPool): ScheduleExecutionWrapper {
  return async (ctx, next) => {
    const match = /^tenant:([^:]+):/.exec(ctx.scheduleId);
    const tenantId = match?.[1] ?? "system";
    const actor = `schedule:${ctx.scheduleId}`;
    const tx = await pool.beginTransaction({ actor, tenantId });

    try {
      const result = await dbScopeAls.run(
        { tenantId, actor, runId: ctx.runId, tx },
        next,
      );
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  };
}

// Standalone runnable verification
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

scheduler.add(
  { id: "tenant:acme:ledger-rollup", kind: "interval", milliseconds: 60_000 },
  async () => {
    const { tenantId, tx } = getScheduleDbContext();
    await tx.query(`UPDATE ledger_summary SET synced_at = NOW() WHERE tenant_id = '${tenantId}'`);
  },
);

await scheduler.start();
await scheduler.trigger("tenant:acme:ledger-rollup");
```

## 2. Global Failure & Timeout Routing Hook (`onError`)

Whenever any task throws or times out, the scheduler invokes `ScheduleModuleOptions.onError(context)` as a non-blocking side-channel hook:

- **Non-blocking & fault-isolated**: The scheduler does **not** await any Promise returned by `onError`; synchronous throws and async rejections are caught and logged as `schedule.onErrorThrew` / `schedule.onErrorRejected`.
- **Structured `ScheduleFailureContext`**: Provides `{ id, runId, kind, source, startedAt, durationMs, timedOut, error }` so you can separate **timeouts** (`timedOut === true`, `error` is `ScheduleTimeoutError`) from **business exceptions** (`timedOut === false`).

### Complete Example: Deduplicated Slack / PagerDuty Alert Router

Without deduplication, a broken 5-second `@Interval` task will flood on-call channels within minutes. This router sends **timeouts to PagerDuty** (high urgency, because timed-out tasks may still occupy concurrency slots) and **business failures to Slack**, with a per-fingerprint cooldown window and suppressed-count reporting:

```ts
// demo-alert-router.ts
import {
  ScheduleModule,
  type ScheduleFailureContext,
} from "@sunxjs/schedule";

export interface ScheduleAlertRouterOptions {
  readonly slackWebhookUrl: string;
  readonly pagerDutyEventsUrl: string;
  readonly pagerDutyRoutingKey: string;
  /** Cooldown window per (scheduleId, category) fingerprint in ms; defaults to 5 minutes. */
  readonly dedupWindowMs?: number;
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
  const windowMs = options.dedupWindowMs ?? 5 * 60_000;
  const fingerprints = new Map<string, DedupEntry>();

  return async (failure: ScheduleFailureContext): Promise<void> => {
    const err = summarizeError(failure.error);
    const category = failure.timedOut ? "timeout" : err.name;
    const key = `${failure.id}:${category}`;
    const now = Date.now();

    const prev = fingerprints.get(key);
    if (prev && now - prev.lastSentAt < windowMs) {
      prev.suppressed++;
      return; // Suppress alert storms during cooldown
    }

    const suppressedSinceLast = prev?.suppressed ?? 0;
    fingerprints.set(key, { lastSentAt: now, suppressed: 0 });

    if (failure.timedOut) {
      // Route timeouts to PagerDuty (may hold physical concurrency slots until settled)
      await fetch(options.pagerDutyEventsUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          routing_key: options.pagerDutyRoutingKey,
          event_action: "trigger",
          dedup_key: `sunx-schedule-timeout:${failure.id}`,
          payload: {
            summary: `[Schedule Timeout] ${failure.id} exceeded deadline (${failure.durationMs}ms)`,
            severity: "error",
            source: failure.source.module ?? "dynamic",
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

    // Route regular business exceptions to Slack
    const suppressedNote = suppressedSinceLast > 0
      ? ` (+${suppressedSinceLast} suppressed in previous window)`
      : "";

    await fetch(options.slackWebhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text:
          `:warning: *Schedule Failed* \`${failure.id}\` (${failure.kind}) ` +
          `in ${failure.durationMs}ms — *${err.name}*: ${err.message}${suppressedNote}\n` +
          `runId=\`${failure.runId}\` source=\`${failure.source.type}\``,
      }),
    });
  };
}

// Wire into ScheduleModule
export const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  timeout: 30_000,
  onError: createScheduleAlertRouter({
    slackWebhookUrl: process.env.SLACK_ALERT_WEBHOOK ?? "https://hooks.slack.com/services/demo",
    pagerDutyEventsUrl: "https://events.pagerduty.com/v2/enqueue",
    pagerDutyRoutingKey: process.env.PAGERDUTY_ROUTING_KEY ?? "demo-routing-key",
    dedupWindowMs: 5 * 60_000,
  }),
});
```

## 3. Domain Event Bus (`SCHEDULE_EVENTS`) & Observability

`@sunxjs/schedule` emits 12 stable domain events over Core's `EVENT_BUS` with frozen payloads. Keep listeners fast and synchronous; any listener exception is isolated and logged as `schedule.eventListenerFailed`.

### Complete `SCHEDULE_EVENTS` Reference

| Constant (`SCHEDULE_EVENTS.*`) | Event String | Frozen Payload |
|---|---|---|
| `ScheduleRegistered` | `"schedule.registered"` | `{ id, kind, source }` |
| `ScheduleRemoved` | `"schedule.removed"` | `{ id }` |
| `SchedulePaused` | `"schedule.paused"` | `{ id }` |
| `ScheduleResumed` | `"schedule.resumed"` | `{ id }` |
| `ScheduleSkipped` | `"schedule.skipped"` | `{ id, runId, reason: "overlap" \| "max-concurrency" }` |
| `ScheduleStarted` | `"schedule.started"` | `{ id, runId, kind, scheduledAt, startedAt }` |
| `ScheduleSucceeded` | `"schedule.succeeded"` | `{ id, runId, durationMs }` |
| `ScheduleFailed` | `"schedule.failed"` | `{ id, runId, durationMs, error: ScheduleErrorInfo }` |
| `ScheduleTimedOut` | `"schedule.timedOut"` | `{ id, runId, timeout }` |
| `SchedulerStarted` | `"scheduler.started"` | `{}` |
| `SchedulerStopping` | `"scheduler.stopping"` | `{}` |
| `SchedulerStopped` | `"scheduler.stopped"` | `{ unfinished: readonly string[] }` |

### Wiring `@sunxjs/observability` & Custom Event Subscribers

[`@sunxjs/observability`](/en/ops/observability) ships `scheduleTelemetry(events, telemetry)` (available via the tree-shakeable `@sunxjs/observability/schedule` subpath), automatically translating `SCHEDULE_EVENTS` into low-cardinality metrics:

- `schedule.runs` (Counter): attributes `schedule.id`, `schedule.outcome` (`succeeded` / `failed` / `timedOut` / `skipped`), and `schedule.skip.reason` (when skipped).
- `schedule.run.duration` (Histogram, ms): records duration for succeeded, failed, and timed-out runs (falls back to `timeout` on `schedule.timedOut` so timed-out runs stay visible in latency histograms).
- `scheduler.lifecycle` (Counter): attribute `scheduler.action` (`started` / `stopping` / `stopped`).

```ts
// demo-events-and-observability.ts
import { createApp, defineModule, EVENT_BUS, LOGGER } from "@sunxjs/core";
import { scheduleTraceWrapper } from "@sunxjs/logger";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";
import { scheduleTelemetry } from "@sunxjs/observability/schedule";
import { SCHEDULE_EVENTS, ScheduleModule, Scheduler } from "@sunxjs/schedule";

const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  wrapExecution: scheduleTraceWrapper(),
});

const app = createApp(defineModule({ name: "Root", imports: [scheduleModule] }));
await app.init();

const events = app.get(EVENT_BUS);
const logger = app.get(LOGGER);
const prometheus = createPrometheusTelemetry();

// 1. One-line official telemetry bridge (returns an idempotent unsubscribe function)
const stopMetrics = scheduleTelemetry(events, prometheus);

// 2. Subscribe to custom operational events (concurrency saturation & unfinished shutdown runs)
const stopAudit = [
  events.on(SCHEDULE_EVENTS.ScheduleSkipped, (payload) => {
    const data = payload as { readonly id: string; readonly runId: string; readonly reason: string };
    logger.warn("Schedule tick skipped due to concurrency saturation", data);
  }),
  events.on(SCHEDULE_EVENTS.SchedulerStopped, (payload) => {
    const data = payload as { readonly unfinished: readonly string[] };
    if (data.unfinished.length > 0) {
      logger.error("Scheduler exited with unfinished runs", undefined, {
        unfinished: data.unfinished,
      });
    }
  }),
];

await app.start();
const scheduler = app.get(Scheduler);
scheduler.add(
  { id: "health.ping", kind: "interval", milliseconds: 30_000 },
  async () => { /* ... */ },
);
await scheduler.trigger("health.ping");

// Export standard Prometheus 0.0.4 exposition text
console.log(prometheus.render());

stopMetrics();
for (const unsub of stopAudit) unsub();
await app.stop();
await app.close();
```

## 4. Cluster High Availability: The Schedule + `@sunxjs/queue` Pattern

In Kubernetes or multi-replica deployments, every pod's `@Cron` fires on schedule. Compare the three production architectures:

| Architecture | Cluster-Wide Single Execution | Automatic Retries & Backoff | Crash-Safe Durability | Best Fit |
|---|---|---|---|---|
| `@sunxjs/schedule` alone | No (runs on every pod) | No | No | Local cache refresh, per-pod metrics, temp-file cleanup |
| `wrapExecution` + Redis Lock (Demo A) | Yes (leader wins mutex) | No | No (crash mid-run waits for next tick) | Best-effort cluster sweeps and index compaction |
| **Schedule → `@sunxjs/queue` Deduplicated Enqueue (Recommended)** | **Yes (atomic `jobId` dedup)** | **Yes (exponential backoff + jitter + DLQ)** | **Yes (persisted in Redis / BullMQ)** | **Billing, settlements, invoicing, reconciliation, compliance jobs** |

### Complete Production Example: Daily Settlement Cron → Deduplicated Queue + End-to-End Tracing

In this architecture:

1. Every replica's `SettlementScheduler` fires at `02:00 Asia/Shanghai`.
2. It derives a deterministic business-timezone date bucket from `ctx.scheduledAt` using `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })` (avoiding `.toISOString().slice(0, 10)`, which shifts `02:00 CST` back to the previous UTC day!).
3. It enqueues into [`@sunxjs/queue`](/en/infra/queue) with `jobId: \`daily-settlement:${bizDate}\`` and `deduplicationTtlMs`. On `RedisQueueDriver` / `BullMQQueueDriver`, concurrent enqueues across all replicas deduplicate atomically so **exactly one job enters the queue**.
4. Combining `scheduleTraceWrapper()` (`@sunxjs/logger`) with `queueTraceInterceptor()` (`@sunxjs/logger/queue`) propagates the W3C `traceId` seamlessly from the triggering Cron tick through `traceparent` headers straight into the consuming Worker pod!

```ts
// demo-schedule-plus-queue.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { AppConfig } from "./config.ts";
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

interface DailySettlementPayload {
  readonly bizDate: string;
  readonly triggeredByRunId: string;
}

/** Format a stable YYYY-MM-DD bucket in the business IANA timezone (avoids UTC date-shift bugs). */
function formatDateBucket(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epochMs));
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

    // Atomic jobId deduplication across all replicas on Redis / BullMQ drivers
    const job = await queue.enqueue(
      "run-daily",
      { bizDate, triggeredByRunId: ctx.runId },
      {
        jobId: `daily-settlement:${bizDate}`,
        deduplicationTtlMs: 24 * 60 * 60_000,
        maxAttempts: 5,
        timeout: 120_000,
        backoff: {
          type: "exponential",
          delayMs: 5_000,
          maxDelayMs: 300_000,
          jitter: true,
        },
      },
    );

    if (job.deduplicated) {
      // Another replica already enqueued this window; exit cleanly
      return;
    }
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

// 3. Production module wiring: Schedule + Queue + end-to-end trace propagation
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

- Explore queue driver capabilities (Redis Streams / BullMQ / RabbitMQ), DLQ replay, and `mode: "producer"` in [`@sunxjs/queue` Task Queue](/en/infra/queue).
- Connect structured logs and metrics to your monitoring stack with [`@sunxjs/logger` Structured Logging](/en/ops/logger) and [`@sunxjs/observability` Metrics & Tracing](/en/ops/observability).

:::
