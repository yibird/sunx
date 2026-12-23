---
title: 装饰器与任务上下文
---

# 装饰器与任务上下文

`@sunxjs/schedule` 提供三个标准 TC39 方法装饰器（`@Cron`、`@Interval`、`@Once`）和冻结命名常量 `CronExpression`。装饰器仅向方法写入不可变元数据，不启动任何定时器；所有表达式解析、时区校验与定时装载均在调度器准备与启动阶段统一执行。

## 三种声明式装饰器

| 装饰器 | 底层机制 | 参数范围与说明 | 典型用途 |
|---|---|---|---|
| `@Cron(expression, options?)` | 原生 `Bun.cron` | 5 字段 Cron 表达式（分、时、日、月、周）或 `CronExpression` 常量；支持独立 IANA `timezone` | 每日对账、每小时指标汇总、工作日晨报 |
| `@Interval(milliseconds, options?)` | 固定周期定时器 | 安全整数 `1` 至 `2_147_483_647`（毫秒，约 24.8 天）；从装载时刻起按固定节拍触发，错过不补发 | 秒级缓存刷新、连接池探活、本地指标采样 |
| `@Once(delay, options?)` | 一次性延迟定时器 | 安全整数 `0` 至 `2_147_483_647`（毫秒）；最多执行一次，`maxConcurrent` 固定为 `1`；支持 `autoRemove` | 启动后延迟预热、一次性初始化检查 |

### 内置 `CronExpression` 命名常量

`CronExpression` 冻结导出了 `Bun.cron` 原生支持的 7 个命名表达式，可直接用于 `@Cron(...)` 与动态调度定义的 `expression` 字段：

| 常量 | 表达式值 | 触发周期 |
|---|---|---|
| `CronExpression.YEARLY` | `"@yearly"` | 每年 1 月 1 日 00:00 |
| `CronExpression.ANNUALLY` | `"@annually"` | 同 `@yearly` |
| `CronExpression.MONTHLY` | `"@monthly"` | 每月 1 日 00:00 |
| `CronExpression.WEEKLY` | `"@weekly"` | 每周日 00:00 |
| `CronExpression.DAILY` | `"@daily"` | 每天 00:00 |
| `CronExpression.MIDNIGHT` | `"@midnight"` | 同 `@daily` |
| `CronExpression.HOURLY` | `"@hourly"` | 每小时整点 |

- **亚分钟级周期请用 `@Interval`**：标准 `Bun.cron` 采用 5 字段分钟级格式，不支持秒字段。
- **严格校验 IANA 时区**：默认时区为 `"UTC"`。拒绝 `"+08:00"` 等纯数字偏移写法，确保夏令时与历史时区规则准确；非法表达式、8 年内无未来触发点的表达式或非法时区会在启动/注册阶段立刻抛出 `ScheduleDefinitionError`。
- **`@Once(0)` 始终异步触发**：即使 `delay` 为 `0`，也只在调度器启动后通过异步定时器派发，绝不在注册或启动调用栈内同步执行。

## 装饰器选项参考（`CommonScheduleOptions`）

| 选项 | 适用范围 | 类型 | 默认值 | 说明 |
|---|---|---|---|---|
| `id` | 全部 | `string` | `${ProviderName}.${methodName}` | 稳定的任务唯一标识（非空、非纯空白、长度 `<= 256`、不含 Unicode 控制字符）；**代码可能混淆压缩时务必显式指定** |
| `enabled` | 全部 | `boolean` | `true` | 调度器启动时是否自动装载；设为 `false` 时初始处于 `paused` 状态（仍支持手动 `trigger()`） |
| `overlap` | `@Cron`、`@Interval` | `"skip" \| "allow"` | 继承模块配置（默认 `"skip"`） | 上一次执行未结束时新触发到达的处理策略 |
| `maxConcurrent` | `@Cron`、`@Interval` | `number` | 继承模块配置（默认 `1`） | 仅在 `overlap: "allow"` 下允许大于 `1`；`"skip"` 模式或 `@Once` 传入 `> 1` 会抛出 `ScheduleDefinitionError` |
| `timeout` | 全部 | `number` | 继承模块配置（默认不限制） | 单次执行超时时间（毫秒，`1` 至 `2_147_483_647`），超时后中止 `context.signal` |
| `lock` | 全部 | `ScheduleLock` | 继承模块级 `lock` | 单条任务的分布式锁实现，覆盖模块默认锁 |
| `description` | 全部 | `string` | `undefined` | 诊断与运维展示用描述，不参与唯一性校验 |
| `timezone` | 仅 `@Cron` | `string` | 继承模块配置（默认 `"UTC"`） | 单条 Cron 任务使用的 IANA 时区名称 |
| `autoRemove` | 仅 `@Once` | `boolean` | 装饰器默认 `false` | 任务进入终态且全部在途执行落定后是否立刻从注册表移除 |

## 发现规则与校验约束

- **仅限公开字符串命名实例方法**：拒绝静态方法（`static`）、私有方法（`#private`）与 `Symbol` 方法名；同一个方法不能叠加多个调度装饰器，否则在类定义期立即抛出 `ScheduleDefinitionError`。
- **严格 Singleton 约束**：包含调度方法的 Provider 必须是 Core 容器管理的 **Singleton**（拒绝 `scoped` 与 `transient`，启动期抛出 `ScheduleDefinitionError`）。
- **原型链继承与覆写遮蔽**：子类未覆写父类调度方法时自动继承该调度；若子类覆写了同名方法且未重新标注调度装饰器，父类调度会自动被遮蔽失效。
- **支持模块私有 Provider**：被发现的 class Provider 无需列入模块的 `exports` 数组；若使用工厂、`useValue` 或 alias 提供带装饰器实例，可在 `ScheduleModule.forRoot({ schedules: [{ provider, module }] })` 中显式注册。

## 任务执行上下文（`ScheduleTaskContext`）

每次定时触发或手动 `trigger()` 时，调度器都会向被装饰方法（或动态任务函数）传入一个冻结的 `ScheduleTaskContext` 对象：

| 属性 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 调度条目的唯一标识 |
| `runId` | `string` | 本次执行的 UUID 唯一标识，适合日志关联、链路追踪与下游幂等键 |
| `kind` | `"cron" \| "interval" \| "once"` | 调度类型 |
| `source` | `ScheduleSource` | 注册来源元数据（按 `type` 判别的联合类型） |
| `scheduledAt` | `number` | 计划触发时间戳（epoch 毫秒）；`@Interval` 报告实际派发时间，手动 `trigger()` 报告调用时间 |
| `startedAt` | `number` | 实际开始执行时间戳（epoch 毫秒），可用于计算派发延迟 `startedAt - scheduledAt` |
| `signal` | `AbortSignal` | 协作式取消信号（超时、暂停/移除 `abortRunning: true` 或停机排空时触发） |

### `ScheduleSource` 来源判别联合类型

```ts
export type ScheduleSource =
  | { readonly type: "dynamic" }
  | {
      readonly type: "decorator";
      readonly module: string;   // 声明所属模块名
      readonly provider: string; // Provider 名称
      readonly method: string;   // 方法名
    };
```

:::tip 正确使用 `scheduledAt` 计算业务日期桶

涉及按天/按小时分桶的定时任务（如日终对账），应基于 `ctx.scheduledAt` 配合 `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })` 生成业务日期，不要直接调用 `new Date().toISOString().slice(0, 10)`，避免因为 UTC 偏移或轻微派发抖动造成跨日错位。

:::

## 完整示例：账单任务模块与 0ms 确定性测试

下面演示一个包含全部三种装饰器的 `BillingTasks` 模块，并通过 `autoStart: false` + `scheduler.trigger()` 实现不依赖真实时钟的确定性测试：

```ts
// demo-billing-schedule.ts — 运行命令：bun run demo-billing-schedule.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  Cron,
  CronExpression,
  Interval,
  Once,
  ScheduleModule,
  Scheduler,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

@Injectable()
class BillingService {
  readonly settledRuns: string[] = [];
  warmedUp = false;
  cacheRefreshes = 0;

  async preloadTaxRates(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.warmedUp = true;
  }

  async refreshExchangeRates(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.cacheRefreshes++;
  }

  async runDailyReconciliation(
    runId: string,
    scheduledAt: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const bizDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
    }).format(new Date(scheduledAt));
    this.settledRuns.push(`${bizDate}#${runId.slice(0, 8)}`);
  }
}

@Injectable(BillingService)
class BillingTasks {
  constructor(private readonly billing: BillingService) {}

  // 1. 每天上海时间 02:30 执行账单日终对账
  @Cron("30 2 * * *", {
    id: "billing.reconcile.daily",
    timezone: "Asia/Shanghai",
    timeout: 60_000,
    description: "每日凌晨 02:30 生成账单对账单",
  })
  async reconcileDaily(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    const lag = ctx.startedAt - ctx.scheduledAt;
    const origin =
      ctx.source.type === "decorator"
        ? `${ctx.source.module}/${ctx.source.provider}.${ctx.source.method}`
        : "dynamic";
    console.log(`[${ctx.id}] run=${ctx.runId.slice(0, 8)} lag=${lag}ms source=${origin}`);
    await this.billing.runDailyReconciliation(ctx.runId, ctx.scheduledAt, ctx.signal);
  }

  // 2. 使用内置命名表达式每小时汇总一次发票指标
  @Cron(CronExpression.HOURLY, { id: "billing.metrics.hourly" })
  async rollupHourlyMetrics(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] kind=${ctx.kind} run=${ctx.runId.slice(0, 8)}`);
  }

  // 3. 每 15 秒刷新汇率热点缓存（跳过重叠，防止慢查询堆积）
  @Interval(15_000, {
    id: "billing.fx.refresh",
    overlap: "skip",
    timeout: 5_000,
  })
  async refreshFxCache(ctx: ScheduleTaskContext): Promise<void> {
    await this.billing.refreshExchangeRates(ctx.signal);
  }

  // 4. 启动后延迟 3 秒预热税率表，完成后自动从注册表移除
  @Once(3_000, {
    id: "billing.tax.preload",
    autoRemove: true,
    timeout: 10_000,
  })
  async preloadTaxRates(ctx: ScheduleTaskContext): Promise<void> {
    await this.billing.preloadTaxRates(ctx.signal);
  }
}

const billingModule = defineModule({
  name: "BillingModule",
  providers: [BillingService, BillingTasks],
  exports: [BillingService],
});

const scheduleModule = ScheduleModule.forRoot({
  autoStart: false,
  timezone: "Asia/Shanghai",
});

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [billingModule, scheduleModule],
  }),
);

try {
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  const billing = app.get(BillingService);

  console.log(
    "discovered:",
    scheduler.list().map((item) => `${item.definition.id} (${item.status})`),
  );

  // 0ms 确定性触发并断言结构化结果，无需 Bun.sleep()
  const preload = await scheduler.trigger("billing.tax.preload");
  const refresh = await scheduler.trigger("billing.fx.refresh");
  const reconcile = await scheduler.trigger("billing.reconcile.daily");

  console.log("preload:", preload.status, "warmedUp:", billing.warmedUp);
  console.log("preload auto-removed:", scheduler.get("billing.tax.preload") === undefined);
  console.log("refresh:", refresh.status, "count:", billing.cacheRefreshes);
  console.log("reconcile:", reconcile.status, "settled:", billing.settledRuns);
} finally {
  await app.stop();
  await app.close();
}
```

:::tip 为什么用 `autoStart: false` + `scheduler.trigger()` 做单元测试？

在 `autoStart: false` 模式下，`app.init()` 仍会完整执行装饰器发现、单例解析、Cron 表达式与 IANA 时区校验；但不会装载真实定时器。测试代码随后通过 `await scheduler.trigger(id)` 直接获得冻结的 `ScheduleRunResult`，既能 100% 校验接线与业务逻辑，又不会引入脆弱的睡眠等待。

:::

## 下一步

- 需要在运行期按租户动态增删、暂停恢复、查询快照统计与控制并发？阅读 **[Scheduler 核心类与动态调度](/infra/schedule/runtime-control)**。
- 需要掌握超时语义、`AbortSignal` 协作取消与优雅停机？阅读 **[超时控制与协作取消](/infra/schedule/cancellation)**。
