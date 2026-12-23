---
title: 快速开始与模块配置
---

# 快速开始与模块配置

本章介绍如何安装 `@sunxjs/schedule`，通过 `ScheduleModule.forRoot()` / `forRootAsync()` 将其接入 `@sunxjs/core` 应用图，或在脚本与 CLI 中使用 `createScheduler()` 独立运行。

## 安装与运行时要求

```bash
bun add @sunxjs/core @sunxjs/schedule
```

:::info IANA 时区与 Bun 版本

默认时区为 `"UTC"`。若配置任何非 `"UTC"` 的 IANA 时区（如 `"Asia/Shanghai"`），需要 **Bun >= 1.5.0**。模块初始化阶段会自动探测运行时的 `Bun.cron.parse(..., { tz })` 行为；若当前版本不支持时区，将立刻抛出 `ScheduleConfigurationError` / `ScheduleDefinitionError`，绝不静默回退到 UTC。

:::

## 5 分钟上手：声明任务并确定性验证

任何由 Core 容器管理的 **Singleton** class Provider 只要包含被 `@Cron`、`@Interval` 或 `@Once` 装饰的公开实例方法，无需额外类级装饰器即可被自动发现。

```ts
// quick-start.ts — 运行命令：bun run quick-start.ts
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
class MaintenanceTasks {
  @Cron(CronExpression.HOURLY, {
    id: "maintenance.metrics.hourly",
    timezone: "Asia/Shanghai",
    timeout: 30_000,
  })
  async rollupMetrics(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] run=${ctx.runId.slice(0, 8)} scheduledAt=${ctx.scheduledAt}`);
  }

  @Interval(15_000, { id: "maintenance.cache.refresh", overlap: "skip", timeout: 5_000 })
  async refreshCache(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] cache refreshed`);
  }

  @Once(3_000, { id: "maintenance.warmup", autoRemove: true })
  async warmup(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] warmup completed`);
  }
}

const maintenanceModule = defineModule({
  name: "MaintenanceModule",
  providers: [MaintenanceTasks],
});

// 生产环境保持默认 autoStart: true；脚本或单元测试中可设为 false 配合 trigger() 确定性验证
const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  autoStart: false,
});

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [maintenanceModule, scheduleModule],
  }),
);

try {
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  console.log("discovered:", scheduler.list().map((s) => `${s.definition.id} (${s.status})`));

  const result = await scheduler.trigger("maintenance.warmup");
  console.log("trigger result:", result.status, "duration:", result.duration);
} finally {
  await app.stop();
  await app.close();
}
```

## `ScheduleModule.forRoot()` 与四种发现模式

每个应用只需调用一次 `ScheduleModule.forRoot()`（或 `forRootAsync()`），并将**同一个返回的 `DynamicModule` 引用**导入根模块及需要注入 `Scheduler` 的业务模块（若设置 `global: true`，则其他业务模块无需重复导入即可直接注入 `Scheduler`；详见 [模块边界与依赖注入](/guide/core/modules-and-di)）。

```ts
import { ScheduleModule } from "@sunxjs/schedule";

// 模式 1：默认全图自动发现（未传 modules / schedules 且 autoDiscover !== false）
// 自动扫描整个应用依赖图中所有带 @Cron / @Interval / @Once 的 Singleton class Provider
export const autoMode = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  overlap: "skip",
  timeout: 60_000,
  autoStart: true,
  keepAlive: true,
  maxSchedules: 10_000,
  global: false,
});

// 模式 2：精确模块模式（仅扫描指定模块；模块必须已在应用图中或通过 imports 引入）
export const moduleScopedMode = ScheduleModule.forRoot({
  modules: [billingModule, reportModule],
});

// 模式 3：精确 Provider 模式（传入 schedules 后进入精确模式，不再全图扫描）
// useFactory / useValue / alias 或多模块同名声明时，必须显式提供 module 字段
export const providerScopedMode = ScheduleModule.forRoot({
  schedules: [
    BillingTasks,
    { provider: CUSTOM_REPORT_TASK, module: reportModule },
  ],
});

// 模式 4：关闭隐式全图扫描，仅通过运行期 scheduler.add() 动态注册
export const dynamicOnlyMode = ScheduleModule.forRoot({
  autoDiscover: false,
  autoRemoveCompletedOnce: true,
});
```

:::tip 生命周期时序与模块导入顺序

`Scheduler` 实现了完整的 Core 生命周期接口：

1. **`onApplicationBootstrap`**：执行 Provider 发现、单例解析、Cron 表达式与 IANA 时区校验；任何非法配置在此阶段立即阻断启动（Fail-Fast）。
2. **`onApplicationReady`**：待所有业务模块 bootstrap 完成后，若 `autoStart: true`，才正式装载定时器开始触发。
3. **`onApplicationShutdown`**：调用 `scheduler.stop()` 停止新触发并按 `shutdown` 配置排空在途任务。
4. **`onModuleDestroy`**：调用 `scheduler.dispose()` 清理全部超时定时器与注册表。

推荐在根模块 `imports` 中将 `scheduleModule` 置于业务模块之后，让启动与停机顺序更清晰。

:::

## `ScheduleModule.forRootAsync()` 异步配置

当调度配置依赖强类型配置服务（如 `AppConfig`）、告警服务或分布式锁 Provider 时，使用 `ScheduleModule.forRootAsync()`。外层 `imports`、`inject`、`useFactory` 与 `global` 会在调用期立即校验，工厂返回的 `ScheduleModuleOptions` 在容器初始化时规范化校验。

```ts
import { ScheduleModule } from "@sunxjs/schedule";
import { AppConfig } from "./config.ts";
import { AlertService, alertModule } from "./alert.ts";

export const scheduleModule = ScheduleModule.forRootAsync({
  global: true,           // 可选：注册为受控全局模块，默认 false
  imports: [alertModule], // 同时参与工厂依赖解析与目标模块图
  inject: [AppConfig, AlertService],
  useFactory: (config: AppConfig, alerts: AlertService) => ({
    timezone: config.values.schedule.timezone,
    autoStart: config.values.schedule.autoStart,
    timeout: config.values.schedule.defaultTimeout,
    keepAlive: true,
    maxSchedules: 10_000,
    shutdown: { timeout: 10_000, abortRunning: true },
    onError: (failure) => alerts.notifyScheduleFailure(failure),
  }),
});
```

## `ScheduleModuleOptions` 完整配置参考

所有时间字段均以**毫秒**为单位，不带 `Ms` 后缀。

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `autoStart` | `boolean` | `true` | 是否在 `onApplicationReady` 自动调用 `scheduler.start()` |
| `autoDiscover` | `boolean` | `true` | 未指定 `modules` 与 `schedules` 时是否自动扫描全应用图带调度装饰器的 class Provider |
| `modules` | `readonly ModuleInput[]` | `[]` | 精确扫描的业务模块列表（支持 `defineModule` 对象或 `@Module` 类；提供后关闭全图扫描） |
| `schedules` | `readonly ScheduledProviderInput[]` | `[]` | 精确注册的 Provider Token 或 `{ provider, module }` 列表（提供后关闭全图扫描，优先于 `modules`） |
| `imports` | `readonly ModuleInput[]` | `[]` | 随调度模块一并引入应用图的附加模块（`forRootAsync` 在顶层传入） |
| `global` | `boolean` | `false` | 是否注册为受控全局模块，免去业务模块重复导入 |
| `timezone` | `string` | `"UTC"` | 全局默认 Cron IANA 时区名称 |
| `overlap` | `"skip" \| "allow"` | `"skip"` | 全局默认重叠处理策略 |
| `maxConcurrent` | `number` | `1` | `"allow"` 模式的全局默认最大并发数 |
| `timeout` | `number` | `undefined` | 全局默认单次执行超时时间（毫秒，`1` 至 `2_147_483_647`） |
| `keepAlive` | `boolean` | `true` | 为 `false` 时对底层 `Bun.cron` 与定时器调用 `.unref()`，不阻止进程退出 |
| `maxSchedules` | `number` | `10_000` | 注册表允许容纳的最大调度条目数 |
| `autoRemoveCompletedOnce` | `boolean` | `false` | 动态 `once` 任务落定后是否立即自动移出注册表（不覆盖显式 `autoRemove`） |
| `logger` | `Logger` | Core `LOGGER` | 自定义 Logger（自动附加 `package: "schedule"` 诊断字段） |
| `onError` | `(context: ScheduleFailureContext) => void \| Promise<void>` | `undefined` | 全局失败/超时旁路回调（非阻塞，异常自动隔离） |
| `wrapExecution` | `ScheduleExecutionWrapper` | `undefined` | 环绕每次任务执行的包装钩子（追踪、上下文绑定、耗时观测） |
| `lock` | `ScheduleLock` | `undefined` | 全局默认分布式锁实现，可被单条调度的 `lock` 选项覆盖 |
| `shutdown` | `ScheduleShutdownOptions` | `{ timeout: 10_000, abortRunning: true }` | 停机排空超时时间（毫秒）及是否向活动执行发送中止信号 |

## 脱离容器独立使用：`createScheduler()`

在 CLI 工具、一次性运维脚本或无 `@sunxjs/core` 容器的场景中，可直接调用 `createScheduler(options?)`。`CreateSchedulerOptions` 继承全部 `ScheduleModuleOptions` 并额外支持可选的 `events?: EventBus`（省略时自动创建独立 `EventBus`）。

`Scheduler` 实现了 `AsyncDisposable`（`[Symbol.asyncDispose]()` 调用 `close()`），配合 `await using` 离开作用域即可自动排空并释放所有底层句柄：

```ts
// standalone-scheduler.ts — 运行命令：bun run standalone-scheduler.ts
import { createEventBus } from "@sunxjs/core";
import { createScheduler, SCHEDULE_EVENTS } from "@sunxjs/schedule";

const events = createEventBus();
events.on(SCHEDULE_EVENTS.ScheduleSucceeded, (payload) => {
  console.log("[event] succeeded:", payload);
});

await using scheduler = createScheduler({
  timezone: "UTC",
  keepAlive: false, // 调用 unref()，避免短脚本退出被定时器阻塞
  events,
  shutdown: { timeout: 5_000, abortRunning: true },
});

scheduler.interval("heartbeat", 1_000, ({ runId, startedAt }) => {
  console.log(`[heartbeat] run=${runId.slice(0, 8)} at=${new Date(startedAt).toISOString()}`);
});

await scheduler.start();
await Bun.sleep(2_500);
// 离开作用域自动执行 close()：先 stop() 排空在途任务，再 dispose() 释放全部句柄
```

:::warning 独立模式不支持模块级声明式发现

`createScheduler()` 内部绑定空的 `ModuleRegistry`。若需要自动发现并注入 `@Cron` / `@Interval` / `@Once` class Provider，请使用 `ScheduleModule.forRoot()` 或 `ScheduleModule.forRootAsync()`。

:::

## 下一步

- 深入学习 `@Cron` / `@Interval` / `@Once`、`CronExpression`、`ScheduleTaskContext` 与确定性测试：阅读 **[装饰器与任务上下文](/infra/schedule/decorators)**。
- 掌握 `Scheduler` 运行时增删改查、快照统计与并发控制：阅读 **[Scheduler 核心类与动态调度](/infra/schedule/runtime-control)**。
