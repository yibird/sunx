---
title: 动态调度、并发控制与取消
---

# 动态调度、并发控制与取消

除了启动期通过装饰器声明固定任务外，许多真实业务还需要在服务运行期间**动态创建、暂停、恢复、手动触发或移除调度任务**（例如 SaaS 租户自定义的报表计划），同时保证慢任务不会叠加拖垮进程、停机时在途任务能够优雅排空。

## 运行时动态管理 API

从容器注入 `Scheduler`（或使用独立工厂 `createScheduler()`）后，可以通过以下完整 API 管理所有声明式与动态注册的调度条目：

| 方法 / 属性 | 返回值 | 关键行为与说明 |
|---|---|---|
| `scheduler.state` | `SchedulerState` | 只读生命周期状态：`"idle" \| "running" \| "stopping" \| "stopped"` |
| `scheduler.add(definition, task)` | `ScheduleSnapshot` | 按 `kind: "cron" \| "interval" \| "once"` 动态注册任务；`running` 状态下立即装载，装载失败自动回滚注册表；也可使用快捷方法 `scheduler.cron(id, expr, task, opts?)`、`scheduler.interval(id, ms, task, opts?)`、`scheduler.once(id, delay, task, opts?)` |
| `scheduler.get(id)` | `ScheduleSnapshot \| undefined` | 返回单条调度的冻结只读快照；判断条目是否存在请直接检查 `scheduler.get(id) !== undefined` |
| `scheduler.list()` | `readonly ScheduleSnapshot[]` | 返回按 `id` 字典序排列的全部冻结快照（绝不暴露任务函数、定时器句柄或 `AbortController`） |
| `scheduler.pause(id, options?)` | `boolean` | 暂停未来自动触发；可选 `{ abortRunning: true }` 中止在途执行；未知 ID、已启动/终态 `once` 或停机状态返回 `false` |
| `scheduler.resume(id)` | `boolean` | 恢复未来自动触发；重装失败自动回滚 `desiredArmed`；未知 ID、已启动/终态 `once` 或停机状态返回 `false` |
| `scheduler.remove(id, options?)` | `boolean` | 移除条目并取消未来触发；默认 `{ abortRunning: false }`（不中止在途执行，但仍由 `stop()` / `dispose()` 追踪） |
| `scheduler.trigger(id)` | `Promise<ScheduleRunResult>` | 立即手动执行一次，不改变周期计划；即使条目处于 `paused` 状态也可触发；任务自身抛错不会 reject，而是返回 `status: "failed"` |
| `scheduler.start()` | `Promise<void>` | 完成准备并装载全部已启用条目（幂等；装载中途失败会回滚已创建的句柄） |
| `scheduler.stop(options?)` | `Promise<void>` | 停止未来触发并按配置排空在途任务（幂等；`options` 缺省字段回退到模块 `shutdown` 配置） |
| `scheduler.close(options?)` | `Promise<void>` | 先执行 `stop(options)` 优雅排空，再执行 `dispose()` 清理全部条目与超时定时器；等价于 `[Symbol.asyncDispose]()` |
| `scheduler.dispose()` | `Promise<void>` | 幂等立即释放全部句柄、中止全部活动执行、清理超时定时器并清空注册表 |

### 动态注册定义的三种形态（`ScheduleDefinition`）

```ts
import { Scheduler } from "@sunx/schedule";

const scheduler = app.get(Scheduler);

// 1. Cron 调度（5 字段表达式或 CronExpression 命名常量 + IANA 时区）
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

// 2. 固定间隔调度（1ms 至 2,147,483,647ms）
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

// 3. 一次性延迟任务（0ms 至 2,147,483,647ms）
scheduler.add(
  {
    id: "trial:reminder:u42",
    kind: "once",
    delay: 60_000,
    autoRemove: true, // 终态且无在途执行后自动移出注册表
  },
  async () => sendTrialReminder("u42"),
);
```

### 一次性任务（`Once`）的有界防泄漏与 `autoRemoveCompletedOnce`

动态创建大量 `once` 延迟任务时，如果长期保留已完成条目，注册表最终会撞上 `maxSchedules`（默认 `10_000`）并造成闭包内存泄漏。`@sunx/schedule` 内置了三层保护：

1. **终态立即释放闭包引用**：`once` 任务进入 `completed` 或 `failed` 终态且所有在途执行落定后，调度器立刻清除其 `task` 函数引用，避免闭包捕获的大对象无法被 GC 回收。
2. **到达容量上限时 FIFO 自动淘汰**：默认保留终态统计快照便于通过 `get()` / `list()` 观测；当条目总数触及 `maxSchedules` 时，调度器会按完成先后顺序（FIFO）自动淘汰最早的已完成动态 `once` 条目并发布 `schedule.removed` 事件。
3. **即时自动清理**：对单条任务设置 `autoRemove: true`，或在模块级设置 `autoRemoveCompletedOnce: true`（仅作用于未显式设置 `autoRemove` 的动态 `once` 任务），即可在落定后立刻移出注册表。

:::info 对未执行的 `Once` 调用 `trigger()`

如果对一个尚未到达延迟时间的 `once` 任务手动调用 `scheduler.trigger(id)`，调度器会**立即消费这次一次性执行并取消其底层定时器**；之后再次调用 `trigger(id)` 会抛出 `ScheduleFinishedError`（`SXS4006`）。

:::

## 完整可运行 Demo：SaaS 多租户动态报表调度控制器

下面的完整示例展示如何在 `@sunx/http` 控制器中把 `Scheduler` 暴露为运维与租户配置 API：支持动态创建、暂停、恢复、手动试跑、移除租户报表计划，并直接读取冻结快照 `ScheduleSnapshot` 与运行统计 `ScheduleStats`。

```ts
// demo-tenant-schedules.ts — 运行命令：bun run demo-tenant-schedules.ts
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
    running: snapshot.stats.activeRuns > 0, // 判断是否正在执行请读取 stats.activeRuns > 0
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
      return {
        result,
        snapshot: this.scheduler.get(id) ? serializeSnapshot(this.scheduler.get(id)!) : null,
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

// 使用 HttpFactory.create + inject() 无需监听端口即可完整验证接口
const app = await HttpFactory.create(rootModule);
try {
  // 零端口测试：无需启动 HTTP 监听，直接启动 Scheduler 即可配合 app.inject() 完整验证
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

### 读懂 `ScheduleStatus` 与 `ScheduleStats`

- **`ScheduleStatus` 反映的是“调度条目所处的阶段”，而非“此刻是否正在执行”**：
  - `registered`：已注册但调度器尚未启动（`idle`），或一次性任务已经开始运行但尚未落定；
  - `scheduled`：调度器运行中且已装载底层触发句柄；
  - `paused`：已暂停（或初始 `enabled: false`）；
  - `completed` / `failed`：`once` 任务的两种终态；
  - `stopped`：调度器处于 `stopping` 或 `stopped` 状态。
- **判断是否正在执行**：始终检查 `snapshot.stats.activeRuns > 0`（在 `overlap: "allow"` 模式下可能大于 `1`）。
- **`lastError` 自动清零**：记录最近一次失败或超时的 `{ name, message, occurredAt }`，一旦后续执行成功会自动清空为 `undefined`。

## 重叠策略与并发控制

当上一次执行尚未结束、下一次定时触发已经到达时，`@sunx/schedule` 仅提供两种有界且可预测的策略：

| 策略 | 配置方式 | 并发上限 | 超限时的行为 | 统计与事件 |
|---|---|---|---|---|
| **跳过重叠（默认）** | `overlap: "skip"` | 固定为 `1`（显式传 `maxConcurrent > 1` 会抛出 `SXS4002`） | 直接跳过本次触发，**不排队、不补发** | `stats.skipped++`，发布 `schedule.skipped`（`reason: "overlap"`） |
| **有界并发** | `overlap: "allow"` + `maxConcurrent: N` | 最多允许 `N` 个实例同时运行（默认 `1`） | 达到 `N` 个活动执行后跳过新触发 | `stats.skipped++`，发布 `schedule.skipped`（`reason: "max-concurrency"`） |

:::warning 为什么 `@sunx/schedule` 刻意不提供 `"queue"` 排队策略？

在进程内把来不及消费的定时触发无限堆积到内存队列中，一旦下游出现慢查询或抖动，内存会在几分钟内雪崩（OOM），而且进程重启后所有堆积的 tick 都会瞬间丢失。如果业务要求**“每一次触发都必须被顺序排队执行、绝不丢弃”**，请让定时任务将事件投递给 [`@sunx/queue`](/infra/queue)，由外部持久化队列承担背压、重试与死信保护。

:::

## 超时控制与协作式取消（`AbortSignal`）

JavaScript / TypeScript 无法从外部强行终止正在运行的异步函数。`@sunx/schedule` 通过标准的 `context.signal`（`AbortSignal`）提供清晰的协作式取消协议：

### 超时后的精确语义

当单次执行耗时达到 `timeout`（毫秒）时：

1. 调度器立即以 `new ScheduleTimeoutError(id, timeout)`（错误码 `SXS4008`）作为 `signal.reason` 中止 `context.signal`。
2. 调度器**立即**产出逻辑结果 `status: "timed-out"`，递增 `stats.timedOut`，更新 `stats.lastError`，发布 `schedule.timedOut` 事件，并异步旁路调用 `onError`。
3. 若该任务为 `once`，立即转入 `failed` 终态。
4. **物理并发槽位保护**：在底层任务 Promise 真正落定之前，**该执行会继续占用 `stats.activeRuns` 与并发配额**。这样即使任务代码忘记检查 `signal`，失控的慢任务也不会在每次 tick 时无限叠加拖垮进程；当底层 Promise 最终落定时，调度器会释放槽位并记录一条 `schedule.afterTimeoutSettled` 调试日志。

### 区分取消原因与正确传递 `signal`

- **超时取消**：`ctx.signal.reason instanceof ScheduleTimeoutError`（`code === "SXS4008"`）。
- **暂停 / 移除 / 停机中止**（`abortRunning: true`）：`ctx.signal.reason` 为标准 `DOMException("Schedule execution aborted.", "AbortError")`。

```ts
import { ScheduleTimeoutError, type ScheduleTaskContext } from "@sunx/schedule";

async function syncInventoryBatch(ctx: ScheduleTaskContext): Promise<void> {
  const pages = [1, 2, 3, 4, 5];

  for (const page of pages) {
    // 1. 在每个批次边界检查取消信号
    if (ctx.signal.aborted) {
      if (ctx.signal.reason instanceof ScheduleTimeoutError) {
        console.warn(`[${ctx.id}] stopped early due to timeout (${ctx.signal.reason.timeout}ms)`);
      }
      return;
    }

    // 2. 将 signal 透传给支持 AbortSignal 的 I/O（fetch、数据库查询、HTTP 客户端等）
    const res = await fetch(`https://inventory.internal/pages/${page}`, {
      signal: ctx.signal,
    });
    if (!res.ok) throw new Error(`Upstream failed with ${res.status}`);
    await applyInventoryPage(await res.json(), ctx.signal);
  }
}
```

## 优雅停机排空（Graceful Shutdown）

当调用 `app.stop()` / `scheduler.stop(options?)` / `scheduler.close(options?)` 时，调度器会按以下确定性步骤执行排空：

```text
1. 状态切为 "stopping"，发布 scheduler.stopping 事件
2. 立即 disarm 全部已注册条目的 Cron / Timer 句柄（不再产生任何新触发）
3. 抓取调度器级全部活动执行快照（包含此前已被 remove() 移出注册表的在途执行）
4. 若 abortRunning === true（默认），向全部活动执行发送 AbortError 中止信号
5. 在 shutdown.timeout（默认 10_000ms）内等待全部活动执行物理落定
6. 若超时仍有未落定任务，记录 scheduler.stopTimeout 告警日志；
   状态切为 "stopped"，发布 scheduler.stopped({ unfinished })，并释放任务引用
7. close() / onModuleDestroy() 随后幂等执行 dispose()，清理全部超时定时器与注册表
```

```ts
const scheduleModule = ScheduleModule.forRoot({
  shutdown: {
    timeout: 8_000,      // 应小于 @sunx/core 的 closeTimeout，留出停机缓冲余量
    abortRunning: true,  // 默认 true；若希望等待任务自然跑完而不主动取消，可设为 false
  },
});

// 单次 stop() / close() 也可按需覆盖默认排空选项
await scheduler.stop({ timeout: 3_000, abortRunning: true });
```

## 完整错误码（`SCHEDULE_ERROR_CODES`）

所有错误均继承自 `ScheduleError` 并携带稳定错误码 `SXS4000`–`SXS4008`。业务代码应基于 `error.code` 或 `instanceof` 分支判断，不要解析错误消息文本。

| 错误码 | 常量名 (`SCHEDULE_ERROR_CODES.*`) | 错误类 | 附加属性 | 典型触发场景 |
|---|---|---|---|---|
| `SXS4000` | `Schedule` | `ScheduleError` | — | 所有调度错误的公共基类 |
| `SXS4001` | `Configuration` | `ScheduleConfigurationError` | — | `ScheduleModule.forRoot()` / `forRootAsync()` / `createScheduler()`、`stop()`、`pause()` 或 `remove()` 选项非法 |
| `SXS4002` | `Definition` | `ScheduleDefinitionError` | — | Cron 表达式或 IANA 时区非法、间隔/延迟越界、ID 非法、`skip`/`once` 配置 `maxConcurrent > 1`、Provider 非 Singleton 或无调度方法、模块不在应用图内 |
| `SXS4003` | `Duplicate` | `DuplicateScheduleError` | `id: string` | 两个调度条目使用相同 `id` 注册 |
| `SXS4004` | `Limit` | `ScheduleLimitError` | `limit: number` | 已注册条目数达到 `maxSchedules` 上限，且无已完成动态 `once` 条目可淘汰 |
| `SXS4005` | `NotFound` | `ScheduleNotFoundError` | `id: string` | `scheduler.trigger(id)` 指定的调度 ID 不存在 |
| `SXS4006` | `Finished` | `ScheduleFinishedError` | `id: string` | 对已经开始执行或进入终态的 `once` 任务再次调用 `scheduler.trigger(id)` |
| `SXS4007` | `Stopped` | `ScheduleStoppedError` | — | 调度器处于 `stopping`、`stopped` 或已释放状态时调用 `add()`、`trigger()`、`start()` 等受限操作 |
| `SXS4008` | `Timeout` | `ScheduleTimeoutError` | `id: string`, `timeout: number` | 单次执行超过配置的 `timeout` 时作为 `AbortSignal.reason` 传递并传给 `onError` |

## 下一步

- 回到 [架构与快速上手](./) 回顾声明式装饰器与模块发现模式。
- 继续阅读 **[扩展集成与分布式实战](./extensions-and-patterns)**，掌握 `wrapExecution` 可组合包装器、`onError` 告警路由、`SCHEDULE_EVENTS` 指标集成以及多副本集群高可用架构。
