---
title: 扩展集成与分布式实践
---

# 扩展集成与分布式实践

在生产环境中，定时任务很少孤立运行：你需要为每次触发自动开启链路追踪、统一统计耗时、绑定数据库事务或租户上下文、将超时与业务异常路由到不同告警渠道、导出 Prometheus/OpenTelemetry 指标，并在多副本部署下确保关键任务**全集群每周期仅执行一次**。

本章系统梳理 `@sunxjs/schedule` 提供的全部扩展点与生产级组合模式。

## 1. `wrapExecution` 执行包装钩子

`ScheduleModuleOptions.wrapExecution` 接收一个 `ScheduleExecutionWrapper` 函数，环绕每一次定时任务的执行：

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

### 故障隔离与 `next()` 契约

`@sunxjs/schedule` 将 `wrapExecution` 定位为**强隔离的环绕上下文/观测钩子**，其运行时保障如下：

- **幂等 `next()`**：即使包装器意外重复调用 `next()`，底层真实任务也绝不会执行第二次（返回同一个 Promise）。
- **调用 `next()` 前抛错 / 拒绝**：记录 `schedule.wrapExecutionFailed` 日志，并**自动回退直接执行任务**，防止一个有 Bug 的追踪钩子阻断业务任务。
- **忘记调用 `next()` 直接返回**：记录 `schedule.wrapExecutionSkippedNext` 告警日志，并**自动回退直接执行任务**。
- **调用 `next()` 之后（或 `finally` 中）抛错**：仅记录 `schedule.wrapExecutionFailed` 日志，**不覆盖任务自身的成功/失败结果，也绝不重复执行任务**。
- **钩子在调用 `next()` 前挂起直至超时**：一旦触发超时，即便钩子事后落定，调度器也不会再补跑任务。

:::warning 关键架构约定：不要在 `wrapExecution` 中通过“跳过 `next()`”来拦截执行

由于 `wrapExecution` 具备上述“未调用 `next()` 即自动回退直接执行”的故障隔离语义，**如果你在分布式锁包装器里写出 `if (!locked) return;`，非主节点会触发 `schedule.wrapExecutionSkippedNext` 告警并回退直接执行任务！**

正确做法有两种：

1. **轻量互斥锁（Fail-Closed 包装器）**：在 `wrapExecution` 中通过 `AsyncLocalStorage` 传递锁持有状态并始终调用 `await next()`，业务任务入口调用 `if (!isScheduleLeader()) return;`（即便 Redis 故障触发回退，`isScheduleLeader()` 也会安全返回 `false`，天然 Fail-Closed）。
2. **关键业务任务（推荐）**：直接采用本章第 4 节的 **Schedule 触发 → `@sunxjs/queue` 时间桶 `jobId` 去重入队**，无需手写分布式锁且自带持久化与自动重试。

:::

### 示例 A：可组合执行包装器（追踪 + 耗时统计 + Redis 分布式互斥锁）

下面编写一个通用的 `composeScheduleWrappers(...wrappers)` 组合器，将 `@sunxjs/logger` 内置的 `scheduleTraceWrapper()`、自定义耗时日志包装器以及基于 Bun 原生 `Bun.RedisClient`（`SET NX PX` + 原子 Lua 释放）的 Fail-Closed 分布式互斥锁包装器串联在一起：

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

// 1. 通用洋葱模型组合器（每层 next 均保持幂等，与 Scheduler 内部语义一致）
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

// 2. 自定义耗时与慢任务统计包装器（位于 scheduleTraceWrapper 内层，自动携带 traceId）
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

// 3. 基于 Bun.RedisClient 的 Fail-Closed 分布式互斥锁包装器
interface LeaderLockState {
  readonly acquired: boolean;
  readonly lockKey: string;
  readonly owner: string;
}

const leaderLockAls = new AsyncLocalStorage<LeaderLockState>();

/** 读取当前定时执行是否持有分布式主节点锁；Redis 不可用或未包裹时安全返回 false（Fail-Closed）。 */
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
  /** 锁 TTL（毫秒），应大于单次任务最大耗时或略小于触发周期以覆盖副本时钟偏差。 */
  readonly ttlMs: number;
  /** Redis Key 前缀，默认 "sunx:schedule:lock"。 */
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

    // 原子抢锁：仅当 Key 不存在时写入并设置毫秒级过期时间
    const reply = await redis.send("SET", [lockKey, owner, "NX", "PX", String(options.ttlMs)]);
    const acquired = reply === "OK";

    try {
      // 始终调用 next()，通过 AsyncLocalStorage 传递锁归属状态，避免触发 wrapExecutionSkippedNext 回退
      return await leaderLockAls.run({ acquired, lockKey, owner }, next);
    } finally {
      if (acquired) {
        // 仅当锁仍属于当前 runId 时才原子删除，避免误删因超时易主的锁
        await redis.send("EVAL", [RELEASE_LOCK_LUA, "1", lockKey, owner]);
      }
    }
  };
}

// 4. 在业务任务中通过 isScheduleLeader() 保护临界区，确保多副本仅主节点执行
@Injectable()
export class CacheCompactionTasks {
  @Cron("*/5 * * * *", {
    id: "cache.compact",
    timezone: "Asia/Shanghai",
    timeout: 45_000,
  })
  async compactGlobalIndex(ctx: ScheduleTaskContext): Promise<void> {
    if (!isScheduleLeader() || ctx.signal.aborted) return;
    // 只有成功抢到 Redis 互斥锁的唯一 Pod 会执行此处逻辑
    await runGlobalCompaction(ctx.signal);
  }
}

// 5. 在 ScheduleModule.forRootAsync() 中按外到内顺序组合三层包装器
export function createProductionScheduleModule(redis: Bun.RedisClient) {
  return ScheduleModule.forRootAsync({
    inject: [AppConfig, LOGGER],
    useFactory: (config: AppConfig, logger: Logger) => ({
      timezone: config.values.schedule.timezone,
      wrapExecution: composeScheduleWrappers(
        // 第 1 层：为每次触发生成 W3C traceId / spanId 并绑定日志上下文
        scheduleTraceWrapper({
          extraContext: (ctx) => ({ component: "cron", scheduleKey: ctx.scheduleId }),
        }),
        // 第 2 层：在追踪上下文内记录慢任务与错误耗时
        createDurationWrapper(logger, 5_000),
        // 第 3 层：抢占 Redis 互斥锁并向下游传递主节点标记
        createRedisLockWrapper(redis, { ttlMs: 50_000 }),
      ),
    }),
  });
}

async function runGlobalCompaction(_signal: AbortSignal): Promise<void> {
  // 实际索引压缩逻辑
}
```

### 示例 B：自定义多租户 / 数据库事务上下文包装器

利用 `AsyncLocalStorage`，还可以为每次定时执行自动绑定系统操作人身份、多租户上下文或数据库事务句柄——下游仓储层直接调用 `getScheduleDbContext()` 即可共享同一事务，无需在每层方法签名里层层透传 `tx` 参数：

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
 * 为每次定时任务自动开启数据库事务与租户审计上下文：
 * - 从约定前缀 `tenant:<tenantId>:*` 提取租户 ID，系统任务默认归属 "system"；
 * - 任务成功自动 COMMIT，抛出异常自动 ROLLBACK 并原样透传错误。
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

// 示例：直接运行验证事务提交与回滚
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

## 2. `onError` 全局失败与超时路由钩子

当任意定时任务抛错或超时时，`Scheduler` 会以旁路方式调用 `ScheduleModuleOptions.onError(context)`：

- **非阻塞且故障隔离**：调度器**不会等待** `onError` 返回的 Promise；回调内部同步抛错或异步拒绝会被安全捕获并分别记录为 `schedule.onErrorThrew` / `schedule.onErrorRejected`，绝不干扰调度主循环。
- **完整上下文（`ScheduleFailureContext`）**：包含 `{ id, runId, kind, source, startedAt, durationMs, timedOut, error }`，可直接区分**执行超时**（`timedOut === true`，`error` 为 `ScheduleTimeoutError`）与**普通业务失败**（`timedOut === false`）。

### 完整示例：带去重静默窗口的 Slack / PagerDuty 告警路由器

高频 `@Interval` 任务故障时若不做去重，几分钟内就会打爆值班通道。下面的路由器按 `timedOut` 将**超时路由至 PagerDuty 高优先级事件**、将**业务异常路由至 Slack 渠道**，并内置指纹去重窗口与抑制计数摘要：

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
  /** 同一任务同类错误的告警冷却窗口（毫秒），默认 5 分钟。 */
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
      return; // 处于冷却窗口内，仅累计抑制次数，避免告警风暴
    }

    const suppressedSinceLast = prev?.suppressed ?? 0;
    fingerprints.set(key, { lastSentAt: now, suppressed: 0 });

    if (failure.timedOut) {
      // 超时属于高风险故障（可能持续占用并发槽位），路由至 PagerDuty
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

    // 常规业务异常路由至 Slack 值班频道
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

// 接入 ScheduleModule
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

## 3. 领域事件总线（`SCHEDULE_EVENTS`）与可观测性集成

`@sunxjs/schedule` 通过 Core 的 `EVENT_BUS` 发布 12 个冻结负载的稳定领域事件。监听器应保持快速、同步，监听器异常会被调度器自动捕获并记录为 `schedule.eventListenerFailed`，绝不影响任务主流程。

### `SCHEDULE_EVENTS` 完整事件与负载参考

| 常量 (`SCHEDULE_EVENTS.*`) | 事件名字符串 | 冻结事件负载 |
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

### 接入 `@sunxjs/observability` 与自定义事件订阅

[`@sunxjs/observability`](/ops/observability) 提供了开箱即用的 `scheduleTelemetry(events, telemetry)`（支持按需子路径 `@sunxjs/observability/schedule` 导入），自动将事件转化为低基数指标：

- `schedule.runs`（Counter）：属性 `schedule.id`、`schedule.outcome`（`succeeded` / `failed` / `timedOut` / `skipped`）、`schedule.skip.reason`（仅 `skipped` 时附加）。
- `schedule.run.duration`（Histogram，毫秒）：包含成功、失败与超时耗时（`schedule.timedOut` 自动使用 `timeout` 兜底，避免超时任务从耗时分布中消失）。
- `scheduler.lifecycle`（Counter）：属性 `scheduler.action`（`started` / `stopping` / `stopped`）。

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

// 1. 一行接入官方指标桥接（返回幂等取消订阅函数）
const stopMetrics = scheduleTelemetry(events, prometheus);

// 2. 自定义订阅领域事件：监控连续跳过与优雅停机未完成清单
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

// 导出标准 Prometheus 0.0.4 文本指标
console.log(prometheus.render());

stopMetrics();
for (const unsub of stopAudit) unsub();
await app.stop();
await app.close();
```

## 4. 集群高可用最佳实践：Schedule + `@sunxjs/queue` 模式

在 Kubernetes / 多副本部署中，所有 Pod 都会在整点同时触发相同的 `@Cron` 任务。对比三种生产方案：

| 方案 | 集群单次执行 | 失败自动重试与退避 | 进程崩溃不丢任务 | 适用场景 |
|---|---|---|---|---|
| 仅 `@sunxjs/schedule` | 否（每 Pod 各跑一次） | 否 | 否 | 本地缓存预热、单机指标采集、本机文件清理 |
| `wrapExecution` + Redis 互斥锁（Demo A） | 是（主节点抢锁） | 否 | 否（主节点中途崩溃需等下次周期） | 允许偶尔漏跑一次的轻量级全集群巡检、索引压缩 |
| **Schedule 触发 → `@sunxjs/queue` 幂等入队（推荐）** | **是（`jobId` 原子去重）** | **是（指数退避 + 抖动 + DLQ）** | **是（持久化至 Redis / BullMQ）** | **账单结算、发票生成、状态对账、合规通知等所有核心业务** |

### 完整生产示例：日终结算 Cron 触发 + 去重入队 + 端到端链路追踪

下面展示完整的多副本生产接线：

1. 所有 Pod 上的 `SettlementScheduler` 都在上海时间 `02:00` 触发；
2. 利用 `ctx.scheduledAt` 按业务时区（`Asia/Shanghai`）计算确定性日期桶 `dateBucket`（注意不要用 `toISOString().slice(0, 10)`，否则上海时间 `02:00` 会因 UTC 偏移落在前一天！）；
3. 以 `jobId: \`daily-settlement:${dateBucket}\`` 与 `deduplicationTtlMs` 投递到 [`@sunxjs/queue`](/infra/queue)（`RedisQueueDriver` 底层采用原子 `SET NX PX` 去重）；多副本同时触发时**只有第一条真正入队**，其余副本安全返回 `{ deduplicated: true }`；
4. 搭配 `scheduleTraceWrapper()`（`@sunxjs/logger`）与 `queueTraceInterceptor()`（`@sunxjs/logger/queue`），Cron 触发自动生成的 W3C `traceId` 会通过队列 `traceparent` 头无缝透传到真正消费任务的 Worker Pod！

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

/** 按指定 IANA 时区生成稳定的 YYYY-MM-DD 业务日期桶，避免 UTC 偏移导致的跨日错位。 */
function formatDateBucket(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epochMs));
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

    // 多个副本同时触发时，相同 jobId 在 Redis / BullMQ 驱动上自动原子去重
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
      // 其他副本已经抢先入队，当前副本静默退出即可
      return;
    }
  }
}

// 2. 执行端：由集群中任意一个健康 Worker 消费，具备持久化、重试退避与 DLQ 兜底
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
    // 执行真正幂等的日终结算逻辑（日志自动继承上游 Cron 触发的 W3C traceId）
  }
}

// 3. 生产模块总装：Schedule + Queue + 端到端链路追踪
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

- 想了解队列驱动能力矩阵（Redis Streams / BullMQ / RabbitMQ）、死信重放与 `mode: "producer"`？阅读 [`@sunxjs/queue` 任务队列](/infra/queue)。
- 想进一步将调度日志与 OpenTelemetry / Prometheus 统一接入生产监控体系？阅读 [`@sunxjs/logger` 结构化日志](/ops/logger) 与 [`@sunxjs/observability` 指标与追踪](/ops/observability)。

:::
