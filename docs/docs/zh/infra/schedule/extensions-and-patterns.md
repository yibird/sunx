---
title: 钩子、事件、错误与分布式实践
---

# 钩子、事件、错误与分布式实践

在生产环境中，定时任务需要与链路追踪、耗时监控、数据库事务上下文、分布式互斥锁、告警路由、指标系统以及持久化任务队列无缝协作。本章完整覆盖 `@sunxjs/schedule` 的全部扩展点、事件契约、错误体系与集群高可用实践。

## 1. `wrapExecution` 执行包装钩子

`ScheduleModuleOptions.wrapExecution` 接收一个 `ScheduleExecutionWrapper` 函数，环绕每一次定时任务执行：

```ts
export interface ScheduleExecutionWrapContext {
  readonly scheduleId: string; // 调度定义唯一 ID
  readonly name: string;       // 可读调度名（与 scheduleId 对应）
  readonly runId: string;      // 本次执行的唯一标识
  readonly attempt: number;    // 尝试序号（@sunxjs/schedule 不内置重试，固定为 1）
}

export type ScheduleExecutionWrapper = <T>(
  context: ScheduleExecutionWrapContext,
  next: () => Promise<T>,
) => Promise<T>;
```

### 故障隔离与 `next()` 精确契约

`@sunxjs/schedule` 对 `wrapExecution` 提供了严格的隔离与幂等保障：

- **幂等 `next()`**：即使包装器重复调用 `next()`，底层真实任务也只会执行一次（返回同一个 Promise）。
- **正常返回但未调用 `next()`**：视为包装器**有意跳过本次执行**——记录 `schedule.wrapExecutionSkippedNext` 调试日志，撤销本次 `runs` 计数并递增 `stats.skipped`，发布 `schedule.skipped` 事件，本次 `ScheduleRunResult` 结算为 `{ status: "skipped", skipReason: "wrapper" }`（若同时配置了 `ScheduleLock`，会自动释放已获取的租约）。
- **调用 `next()` 之前同步抛错或 Promise 拒绝**：记录 `schedule.wrapExecutionFailed` 错误日志，并**自动回退直接执行任务**，避免有 Bug 的观测包装器阻断核心定时任务。
- **调用 `next()` 之后（含 `finally`）抛错**：记录 `schedule.wrapExecutionFailed` 错误日志，**不覆盖真实任务的成功/失败结果，也绝不重复执行任务**。
- **调用 `next()` 前挂起直至超时**：一旦触发超时，即便包装器事后落定，调度器也不会再补跑任务。

### 示例 A：可组合执行包装器（追踪 + 慢任务耗时统计）

下面编写洋葱模型组合器 `composeScheduleWrappers(...wrappers)`，串联 `@sunxjs/logger` 的 `scheduleTraceWrapper()` 与自定义慢任务耗时统计包装器：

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
      // 第 1 层：生成 W3C traceId / spanId 并绑定日志上下文
      scheduleTraceWrapper({
        extraContext: (ctx) => ({ component: "cron", scheduleKey: ctx.scheduleId }),
      }),
      // 第 2 层：在追踪上下文内记录慢任务与错误耗时
      createDurationWrapper(logger, 5_000),
    ),
  }),
});
```

### 示例 B：多租户 / 数据库事务上下文包装器

结合 `AsyncLocalStorage`，可为每次定时任务自动开启数据库事务与租户审计上下文，下游仓储层通过 `getScheduleDbContext()` 共享同一事务：

```ts
// demo-tx-wrapper.ts — 运行命令：bun run demo-tx-wrapper.ts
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

## 2. 内置分布式锁接口（`ScheduleLock`）

针对多副本部署中“只需要轻量单节点互斥、无需持久化队列”的场景，`@sunxjs/schedule` 在模块级 `ScheduleModuleOptions.lock` 与单条调度的 `lock` 选项上直接内置了 `ScheduleLock` 契约：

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

### 运行时语义

- **抢锁成功**（返回 `ScheduleLockLease`）：执行任务（若同时配置 `wrapExecution`，在锁内环绕执行）；任务结束后在 `finally` 中自动调用 `lease.release()`；若 `lease.release()` 抛错，记录 `schedule.lockReleaseFailed` 错误日志且不掩盖任务结果。
- **未抢到锁**（返回 `null` 或 `undefined`）：本次执行以 `skipReason: "lock"` 跳过（撤销 `runs` 计数、`stats.skipped++`、发布 `schedule.skipped` 事件）。
- **抢锁过程抛错**：视为本次执行失败（进入 `stats.failed` 与 `onError`），避免静默双跑（Fail-Closed）。

### 示例：基于 `Bun.RedisClient` 的 Redis 分布式锁实现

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
          // 仅当锁仍属于当前 runId 时原子释放，防止慢任务误删他人新获取的锁
          await redis.send("EVAL", [RELEASE_LOCK_LUA, "1", key, owner]);
        },
      };
    },
  };
}

// 在模块级配置默认锁（也可在单条 @Cron / add() 的 lock 字段按需覆盖）
export function createLockedScheduleModule(redis: Bun.RedisClient) {
  return ScheduleModule.forRoot({
    timezone: "Asia/Shanghai",
    timeout: 45_000,
    lock: createRedisScheduleLock(redis, { ttl: 50_000 }),
  });
}
```

## 3. `onError` 全局失败与超时告警钩子

当任意任务抛错或超时时，调度器以非阻塞旁路方式调用 `ScheduleModuleOptions.onError(context)`：

- **非阻塞与故障隔离**：不等待返回 Promise；回调同步抛错或异步拒绝会安全捕获并分别记录为 `schedule.onErrorThrew` / `schedule.onErrorRejected`。
- **`ScheduleFailureContext` 字段**：`{ id, runId, kind, source, startedAt, duration, timedOut, error }`，可直接按 `timedOut` 区分超时（`error` 为 `ScheduleTimeoutError`）与普通业务失败。

### 示例：带冷却去重窗口的 Slack / PagerDuty 告警路由器

```ts
// demo-alert-router.ts
import { ScheduleModule, type ScheduleFailureContext } from "@sunxjs/schedule";

export interface ScheduleAlertRouterOptions {
  readonly slackWebhookUrl: string;
  readonly pagerDutyEventsUrl: string;
  readonly pagerDutyRoutingKey: string;
  /** 同一任务同类错误的告警冷却窗口（毫秒），默认 5 分钟。 */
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

## 4. 领域事件总线（`SCHEDULE_EVENTS`）与可观测性

`@sunxjs/schedule` 通过 Core 的 `EVENT_BUS` 发布 12 个冻结负载的稳定领域事件（附带强类型 `ScheduleEventPayloadMap`）。监听器异常会被调度器自动捕获并记录为 `schedule.eventListenerFailed`，绝不干扰调度主流程。

### `SCHEDULE_EVENTS` 完整事件与负载参考

| 常量（`SCHEDULE_EVENTS.*`） | 事件名字符串 | 负载接口与字段 |
|---|---|---|
| `ScheduleRegistered` | `"schedule.registered"` | `ScheduleRegisteredEvent`: `{ id, kind, source }` |
| `ScheduleRemoved` | `"schedule.removed"` | `ScheduleIdEvent`: `{ id }` |
| `SchedulePaused` | `"schedule.paused"` | `ScheduleIdEvent`: `{ id }` |
| `ScheduleResumed` | `"schedule.resumed"` | `ScheduleIdEvent`: `{ id }` |
| `ScheduleSkipped` | `"schedule.skipped"` | `ScheduleSkippedEvent`: `{ id, runId, reason }`（并发跳过为 `"overlap" \| "max-concurrency"`；锁或包装器跳过时会附带 `"lock"` / `"wrapper"`） |
| `ScheduleStarted` | `"schedule.started"` | `ScheduleStartedEvent`: `{ id, runId, kind, scheduledAt, startedAt }` |
| `ScheduleSucceeded` | `"schedule.succeeded"` | `ScheduleSucceededEvent`: `{ id, runId, duration }` |
| `ScheduleFailed` | `"schedule.failed"` | `ScheduleFailedEvent`: `{ id, runId, duration, error: ScheduleErrorInfo }` |
| `ScheduleTimedOut` | `"schedule.timedOut"` | `ScheduleTimedOutEvent`: `{ id, runId, timeout }` |
| `SchedulerStarted` | `"scheduler.started"` | `Readonly<Record<string, never>>`（`{}`） |
| `SchedulerStopping` | `"scheduler.stopping"` | `Readonly<Record<string, never>>`（`{}`） |
| `SchedulerStopped` | `"scheduler.stopped"` | `SchedulerStoppedEvent`: `{ unfinished: readonly string[] }` |

### 接入 `@sunxjs/observability` 与自定义订阅

[`@sunxjs/observability`](/ops/observability) 提供了开箱即用的 `scheduleTelemetry(events, telemetry)`（`@sunxjs/observability/schedule`），将事件自动映射为 `schedule.runs`、`schedule.run.duration` 与 `scheduler.lifecycle` 低基数指标：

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

// 1. 一行接入官方指标桥接
const stopMetrics = scheduleTelemetry(events, prometheus);

// 2. 自定义订阅关键运维事件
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

## 5. 完整错误体系（全部 9 个 `ScheduleError` 子类）

所有错误均继承自 `ScheduleError`。请始终基于 `instanceof` 与附加结构化属性分支处理，不要解析错误消息文本：

| 错误类 | 附加属性 | 典型触发场景 |
|---|---|---|
| `ScheduleError` | — | 所有调度错误的公共基类 |
| `ScheduleConfigurationError` | — | `ScheduleModule.forRoot()` / `forRootAsync()` / `createScheduler()`、`stop()`、`pause()`、`remove()` 等选项非法 |
| `ScheduleDefinitionError` | — | Cron 表达式或 IANA 时区非法、间隔/延迟越界、ID 非法、`skip`/`once` 配置 `maxConcurrent > 1`、Provider 非 Singleton 或无调度方法、模块不在应用图内 |
| `DuplicateScheduleError` | `readonly id: string` | 两个调度条目使用相同 `id` 注册 |
| `ScheduleLimitError` | `readonly limit: number` | 已注册条目数达到 `maxSchedules` 上限，且无已完成动态 `once` 条目可淘汰 |
| `ScheduleNotFoundError` | `readonly id: string` | `scheduler.trigger(id)` 指定的调度 ID 不存在 |
| `ScheduleFinishedError` | `readonly id: string` | 对已经开始执行或进入终态的 `once` 任务再次调用 `scheduler.trigger(id)` |
| `ScheduleStoppedError` | — | 调度器处于 `stopping`、`stopped` 或已释放状态时调用 `add()`、`trigger()`、`start()` 等受限操作 |
| `ScheduleTimeoutError` | `readonly id: string`, `readonly timeout: number` | 单次执行超过配置的 `timeout` 时作为 `AbortSignal.reason` 传递并传给 `onError` |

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
      throw new Error(`任务 ${error.id} 已存在`);
    }
    if (error instanceof ScheduleLimitError) {
      throw new Error(`调度总数已达上限 (${error.limit})`);
    }
    if (error instanceof ScheduleDefinitionError) {
      throw new Error(`调度参数非法：${error.message}`);
    }
    if (error instanceof ScheduleStoppedError) {
      throw new Error("调度器已停止，拒绝新注册");
    }
    if (error instanceof ScheduleError) {
      throw new Error(`调度异常：${error.message}`);
    }
    throw error;
  }
}
```

## 6. 集群高可用实战：`Schedule → @sunxjs/queue` 模式

在 Kubernetes / 多副本部署中，每个 Pod 都会按时触发 `@Cron`。对比三种架构：

| 方案 | 集群单次执行 | 失败自动重试与退避 | 进程崩溃不丢任务 | 适用场景 |
|---|---|---|---|---|
| 仅 `@sunxjs/schedule` | 否（每 Pod 各跑一次） | 否 | 否 | 本地缓存预热、单机指标采集、本机文件清理 |
| `ScheduleLock` 分布式锁（如 Redis `SET NX PX`） | 是（主节点抢锁，其余节点 `skipReason: "lock"`） | 否 | 否（主节点中途崩溃需等下次周期） | 允许偶尔漏跑一次的轻量全集群巡检、索引压缩 |
| **Schedule 触发 → `@sunxjs/queue` 幂等入队（推荐）** | **是（`jobId` 原子去重）** | **是（指数退避 + 抖动 + DLQ）** | **是（持久化至 Redis / BullMQ）** | **账单结算、发票生成、对账、合规通知等全部核心业务** |

### 完整生产示例：日终结算 Cron 触发 + 去重入队 + 端到端链路追踪

1. 所有 Pod 上的 `SettlementScheduler` 都在上海时间 `02:00` 触发；
2. 利用 `ctx.scheduledAt` 按业务时区（`Asia/Shanghai`）计算确定性日期桶 `bizDate`；
3. 以 `jobId: \`daily-settlement:${bizDate}\`` 与 `deduplicationTtl` 投递到 [`@sunxjs/queue`](/infra/queue)——多副本并发入队时只有第一条真正进入队列，其余副本安全返回 `{ deduplicated: true }`；
4. 搭配 `scheduleTraceWrapper()`（`@sunxjs/logger`）与 `queueTraceInterceptor()`（`@sunxjs/logger/queue`），Cron 自动生成的 W3C `traceId` 通过队列透传到消费 Worker Pod。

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

/** 按业务 IANA 时区生成稳定的 YYYY-MM-DD 日期桶，避免 UTC 偏移导致跨日错位。 */
function formatDateBucket(epoch: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epoch));
}

// 1. 触发端：轻量、快速（5 秒超时），只负责计算时间桶并幂等入队
@Injectable(QueueManager)
export class SettlementScheduler {
  constructor(private readonly queues: QueueManager) {}

  @Cron("0 2 * * *", {
    id: "settlement.daily.trigger",
    timezone: "Asia/Shanghai",
    timeout: 5_000,
    description: "每天凌晨 02:00 投递去重日终结算任务",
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

// 2. 执行端：由集群任意健康 Worker 消费，具备持久化、重试退避与 DLQ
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
    // 执行幂等日终结算逻辑（日志自动继承上游 Cron 的 W3C traceId）
  }
}

// 3. 生产模块总装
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

:::tip 延伸阅读

- 深入了解持久化队列驱动（Redis Streams / BullMQ / RabbitMQ）与死信重放：阅读 [`@sunxjs/queue` 任务队列](/infra/queue)。
- 将调度日志、追踪与指标统一接入监控体系：阅读 [`@sunxjs/logger` 结构化日志](/ops/logger) 与 [`@sunxjs/observability` 指标与追踪](/ops/observability)。

:::
