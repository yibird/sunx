---
title: Scheduler 核心类与动态调度
---

# Scheduler 核心类与动态调度

除启动期通过装饰器声明的静态任务外，业务常需要在服务运行期间**动态创建、暂停、恢复、手动触发或移除调度任务**（例如 SaaS 租户自定义报表计划），同时观测任务运行统计并控制重叠并发。所有这些能力都由核心类 `Scheduler` 统一提供。

## `Scheduler` 核心 API 全览

从 `@sunxjs/core` 容器注入 `Scheduler`（或通过 `createScheduler()` 创建）后，即可统一管理声明式与动态注册的全部条目：

| 方法 / 属性 | 返回值 | 关键行为与说明 |
|---|---|---|
| `scheduler.state` | `SchedulerState` | 只读生命周期状态：`"idle" \| "running" \| "stopping" \| "stopped"` |
| `scheduler.add(definition, task)` | `ScheduleSnapshot` | 按 `kind: "cron" \| "interval" \| "once"` 动态注册任务；`running` 状态下立即装载，装载失败自动回滚注册表 |
| `scheduler.cron(id, expression, task, options?)` | `ScheduleSnapshot` | `add({ kind: "cron", id, expression, ...options }, task)` 的便捷方法 |
| `scheduler.interval(id, milliseconds, task, options?)` | `ScheduleSnapshot` | `add({ kind: "interval", id, milliseconds, ...options }, task)` 的便捷方法 |
| `scheduler.once(id, delay, task, options?)` | `ScheduleSnapshot` | `add({ kind: "once", id, delay, ...options }, task)` 的便捷方法 |
| `scheduler.get(id)` | `ScheduleSnapshot \| undefined` | 返回单条调度的冻结只读快照；判断条目是否存在检查 `scheduler.get(id) !== undefined` |
| `scheduler.list()` | `readonly ScheduleSnapshot[]` | 返回按 `id` 字典序排列的全部冻结快照（不暴露任务函数、定时器句柄或 `AbortController`） |
| `scheduler.pause(id, options?)` | `boolean` | 暂停未来自动触发；传入 `{ abortRunning: true }` 同时中止在途执行；未知 ID、已启动/终态 `once` 或停机态返回 `false` |
| `scheduler.resume(id)` | `boolean` | 恢复未来自动触发；重装失败自动回滚 `desiredArmed`；未知 ID、已启动/终态 `once` 或停机态返回 `false` |
| `scheduler.remove(id, options?)` | `boolean` | 移出注册表并取消未来触发；默认 `{ abortRunning: false }`（在途执行仍由 `stop()` / `dispose()` 追踪） |
| `scheduler.trigger(id)` | `Promise<ScheduleRunResult>` | 立即手动执行一次，不改变周期计划；即使条目处于 `paused` 也可触发；任务自身抛错不会 reject，而是返回 `status: "failed"` |
| `scheduler.start()` | `Promise<void>` | 完成准备并装载全部已启用条目（幂等；装载中途失败会回滚已创建的句柄） |
| `scheduler.stop(options?)` | `Promise<void>` | 停止新触发并按配置排空在途任务（幂等；缺省字段回退到模块 `shutdown` 配置） |
| `scheduler.close(options?)` | `Promise<void>` | 先执行 `stop(options)` 优雅排空，再执行 `dispose()` 释放全部条目与超时定时器；等价于 `[Symbol.asyncDispose]()` |
| `scheduler.dispose()` | `Promise<void>` | 幂等立即取消全部句柄、中止全部活动执行、清理超时定时器并清空注册表 |

## 动态注册的三种定义与快捷方法

动态注册支持 `scheduler.add(definition, task)` 通用形态，也提供更简洁的 `cron()`、`interval()`、`once()` 快捷方法：

```ts
import { CronExpression, Scheduler } from "@sunxjs/schedule";

const scheduler = app.get(Scheduler);

// 1. 通用 add() 形态：Cron 调度
scheduler.add(
  {
    id: "tenant:acme:digest",
    kind: "cron",
    expression: "0 9 * * 1-5",
    timezone: "Asia/Shanghai",
    timeout: 30_000,
    description: "Acme 工作日早报",
  },
  async ({ runId, signal }) => {
    if (signal.aborted) return;
    await sendDigest("acme", runId, signal);
  },
);

// 2. 快捷方法：cron() / interval() / once()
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

### 一次性任务（`Once`）的有界防泄漏机制

动态创建大量 `once` 延迟任务时，如果长期保留已完成条目，注册表最终会撞上 `maxSchedules`（默认 `10_000`）并导致闭包内存泄漏。`@sunxjs/schedule` 提供三层内置防护：

1. **终态立即释放闭包**：`once` 进入 `completed` 或 `failed` 终态且所有在途执行落定后，调度器立刻清除其 `task` 函数引用，避免闭包捕获的大对象无法被 GC 回收。
2. **满容 FIFO 自动淘汰**：默认保留终态统计快照便于通过 `get()` / `list()` 观测；当条目总数达到 `maxSchedules` 时，按完成先后顺序（FIFO）自动淘汰最早的已完成动态 `once` 条目并发布 `schedule.removed` 事件。
3. **即时自动清理**：对单条任务设置 `autoRemove: true`，或在模块级设置 `autoRemoveCompletedOnce: true`（作用于未显式设置 `autoRemove` 的动态 `once` 任务），落定后即刻移出注册表。

:::info 对未执行的 `Once` 调用 `trigger()`

对尚未到达延迟时间的 `once` 任务手动调用 `scheduler.trigger(id)` 时，调度器会**立即消费这次一次性执行并取消其底层定时器**；之后再次调用 `trigger(id)` 会拒绝并抛出 `ScheduleFinishedError`。

:::

## 快照（`ScheduleSnapshot`）、统计与执行结果

### 读懂 `ScheduleStatus` 与 `ScheduleStats`

- **`ScheduleStatus` 反映的是“调度条目所处的阶段”，而非“此刻是否正在执行”**：
  - `"registered"`：已注册但调度器尚未启动（`idle`），或 `once` 任务已开始执行但尚未落定；
  - `"scheduled"`：调度器运行中且已装载底层触发句柄；
  - `"paused"`：已暂停（或初始 `enabled: false`）；
  - `"completed"` / `"failed"`：`once` 任务的两种终态；
  - `"stopped"`：调度器处于 `stopping` 或 `stopped` 状态。
- **判断是否正在执行**：始终检查 `snapshot.stats.activeRuns > 0`（在 `overlap: "allow"` 模式下可能大于 `1`）。

| `ScheduleStats` 字段 | 类型 | 说明 |
|---|---|---|
| `runs` | `number` | 实际开始执行的次数（不含被跳过的触发） |
| `succeeded` | `number` | 成功完成次数 |
| `failed` | `number` | 非超时异常失败次数 |
| `skipped` | `number` | 因重叠、并发上限、包装器或锁被跳过的次数 |
| `timedOut` | `number` | 触发超时的次数 |
| `activeRuns` | `number` | 底层 Promise 尚未物理落定的执行数（含已逻辑超时但尚未结束的执行） |
| `lastStartedAt` | `number \| undefined` | 最近一次开始时间（epoch 毫秒） |
| `lastFinishedAt` | `number \| undefined` | 最近一次结束时间（epoch 毫秒） |
| `lastDuration` | `number \| undefined` | 最近一次执行耗时（毫秒，基于单调时钟） |
| `lastError` | `ScheduleErrorInfo \| undefined` | 最近一次失败/超时摘要 `{ name, message, occurredAt }`；后续执行成功后自动清空 |
| `nextRunAt` | `number \| undefined` | 最佳努力估算的下一次自动触发时间（epoch 毫秒）；未装载时为 `undefined` |

### `ScheduleRunResult` 判别联合类型

`await scheduler.trigger(id)` 返回一个冻结的 `ScheduleRunResult`（按 `status` 判别）：

| `status` | 公共字段 | 特有字段 |
|---|---|---|
| `"succeeded"` | `id`, `runId`, `trigger` (`"scheduled" \| "manual"`), `scheduledAt` | `startedAt`, `finishedAt`, `duration`（毫秒） |
| `"failed"` / `"timed-out"` | 同上 | `startedAt`, `finishedAt`, `duration`, `error: ScheduleErrorInfo` |
| `"skipped"` | 同上 | `skipReason: "overlap" \| "max-concurrency" \| "wrapper" \| "lock"` |

## 重叠策略与有界并发控制

当上一次执行尚未物理落定、下一次定时触发已经到达时，`@sunxjs/schedule` 提供两种可预测的有界策略：

| 策略 | 配置方式 | 有效并发上限 | 达到上限时的行为 | 统计与事件 |
|---|---|---|---|---|
| **跳过重叠（默认）** | `overlap: "skip"` | 固定为 `1`（显式传 `maxConcurrent > 1` 抛出 `ScheduleDefinitionError`） | 直接跳过本次触发，**不排队、不补发** | `stats.skipped++`，发布 `schedule.skipped`（`reason: "overlap"`） |
| **有界并发** | `overlap: "allow"` + `maxConcurrent: N` | 最多允许 `N` 个实例同时运行（默认 `1`） | 达到 `N` 个活动执行后跳过新触发 | `stats.skipped++`，发布 `schedule.skipped`（`reason: "max-concurrency"`） |

连续跳过时，调度器会自动对 `schedule.skipped` 告警日志进行 60 秒节流（汇总 `suppressedCount` 与 `oldestRunAge`），避免高频定时任务刷爆日志。

:::warning 为什么 `@sunxjs/schedule` 刻意不提供 `"queue"` 排队策略？

在进程内存中把来不及消费的 tick 无限堆积，一旦下游出现慢查询或抖动，内存会在几分钟内雪崩（OOM），且进程重启后所有排队 tick 都会瞬间丢失。如果业务要求**每一次触发都必须被顺序消费、绝不丢失**，请让定时任务向 [`@sunxjs/queue`](/infra/queue) 入队，由持久化队列承担背压与重试。

:::

## 完整示例：SaaS 多租户动态报表调度控制器

下面示例通过 `@sunxjs/http` 暴露租户报表调度管理 API，支持动态创建、列出、暂停、恢复、手动试跑和移除，并借助 `HttpFactory.create()` + `app.inject()` 零端口完成端到端验证：

```ts
// demo-tenant-schedules.ts — 运行命令：bun run demo-tenant-schedules.ts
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

## 下一步

- 了解超时语义、`AbortSignal` 协作式取消与优雅停机排空：阅读 **[超时控制与协作取消](/infra/schedule/cancellation)**。
- 了解 `wrapExecution`、`ScheduleLock`、`onError`、`SCHEDULE_EVENTS`、全部 `ScheduleError` 及多副本集群实践：阅读 **[钩子、事件、错误与分布式实践](/infra/schedule/extensions-and-patterns)**。
