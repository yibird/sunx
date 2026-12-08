# @sunx/schedule

基于 `@sunx/core` 的进程内任务调度模块。支持 Cron、固定间隔和一次性延迟任务、声明式装饰器、动态注册、不可变快照、超时、协作式取消、暂停/恢复和可配置关闭排空。

`@sunx/schedule` 只负责“何时触发”，不负责“可靠地完成任务”。需要持久化、重试、跨实例单次执行时，应把触发转换为 Queue Job。

可运行示例见 [`examples/basic.ts`](./examples/basic.ts)：

```sh
bun --cwd packages/schedule example
```

## 快速开始

```ts
import { createApp, defineModule, Injectable } from "@sunx/core";
import {
  Cron,
  ScheduleModule,
  Scheduler,
  type ScheduleTaskContext,
} from "@sunx/schedule";

@Injectable()
class ReportService {
  @Cron("0 3 * * *", {
    id: "reports.daily",
    timezone: "Asia/Shanghai",
    description: "生成每日报表",
  })
  async generate(context: ScheduleTaskContext): Promise<void> {
    if (context.signal.aborted) return;
    // ...
  }
}

const reportModule = defineModule({
  name: "Report",
  providers: [ReportService],
  exports: [ReportService],
});

const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  // 默认自动发现全应用图中所有带 @Cron/@Interval/@Once 的 class Provider；
  // 也可传入 modules: [reportModule] 或 schedules: [ReportService] 限定范围。
});

const app = createApp(defineModule({
  name: "Root",
  // 推荐把调度模块放在被调度模块之后导入
  imports: [reportModule, scheduleModule],
}));

await app.init();
await app.start();

const scheduler = app.get(Scheduler);
const result = await scheduler.trigger("reports.daily");
// result.status: "succeeded" | "failed" | "timed-out" | "skipped"
```

Provider 必须是由 Core 容器管理的 **Singleton**。构造依赖可用 `@Injectable(...)` / `static inject` 声明，不必加载 Transform preload；也可以继续使用 `@sunx/transform/preload` 自动生成。调度方法也可以通过工厂/`useValue` 提供，但 Scheduler 只用解析出的同一个实例执行。

## 装饰器

```ts
class Tasks {
  @Cron("@daily", { id: "daily", timezone: "UTC" })
  daily(): void {}

  @Interval(30_000, { id: "probe", overlap: "skip" })
  probe(): void {}

  @Once(5_000, { id: "warmup" })
  warmup(): void {}
}
```

- `@Cron` 使用 5 字段表达式或 `@yearly` / `@monthly` / `@daily` 等命名表达式；秒级任务请用 `@Interval`。
- 默认时区为 `UTC`；`@Cron` 可以单独设置 IANA 时区。
- `@Interval` 从装载时刻开始按固定周期触发，不等待上次任务完成；错过的 tick 不补发。
- `@Once` 从装载时刻开始计算延迟；`Once(0)` 也不会在注册阶段同步执行。
- 默认 ID 为 `${ProviderName}.${methodName}`；类名可能被压缩时建议显式设置 `id`。
- 一个方法只能声明一个调度；只支持公开、字符串命名的实例方法。
- 父类上未被覆写的调度方法会被子类继承；子类覆写但未重新装饰时不会继承父类调度。

`CronExpression` 可作为配置对象中的命名表达式常量：

```ts
import { CronExpression } from "@sunx/schedule";
scheduler.add({ id: "hourly", kind: "cron", expression: CronExpression.HOURLY }, task);
```

## 注册与发现

支持全应用图默认自动发现、模块级发现、显式 Provider 注册以及脱离容器的独立工厂四种方式：

```ts
interface ScheduledProvider {
  readonly provider: InjectionToken<object>;
  readonly module?: ModuleInput;   // 可从唯一 class Provider 推断
}

// 1. 默认自动发现：扫描全应用图中所有带 @Cron/@Interval/@Once 的 class Provider
ScheduleModule.forRoot();

// 关闭默认全图自动发现（仅保留显式注册或动态 add）
ScheduleModule.forRoot({ autoDiscover: false });

// 2. 直传 token（精确模式）
ScheduleModule.forRoot({ schedules: [ReportService] });

// 或完整条目（可显式指定 module）
ScheduleModule.forRoot({ schedules: [{ provider: ReportService, module: reportModule }] });

// 3. 模块级发现：仅扫描指定模块内带 @Cron/@Interval/@Once 的 class Provider
ScheduleModule.forRoot({ modules: [reportModule] });

// 4. 脱离 @sunx/core 容器独立运行（支持 await using 自动停机释放）
await using scheduler = createScheduler({ timezone: "Asia/Shanghai" });
await scheduler.start();
```

- Provider 可以是模块私有 Provider，不需要导出。
- 省略 `module` 时通过 `@sunx/core` 的 `indexClassProviderModules` 从唯一的 class Provider 声明推断；工厂、`useValue`、alias，或多个模块都有 class 声明时必须显式提供 `module`。
- 传入 `modules` 或 `schedules`（含空数组）后会进入精确模式，不再全图自动扫描；显式 `schedules` 优先，重复 token 跳过发现结果。
- 入口模块必须已进入应用依赖图，或通过 `ScheduleModuleOptions.imports` 引入。
- 每个应用只调用一次 `ScheduleModule.forRoot()`，并把同一个返回对象导入给需要 `Scheduler` 的模块。
- 需要从容器异步读取配置时使用 `ScheduleModule.forRootAsync({ imports, inject, useFactory })`；工厂返回的 `modules` 只能扫描已在应用图中的模块，需要一并导入时使用配置级 `imports`。
- 模块 `name` 可选，仅影响日志/诊断。

## Scheduler

```ts
import { Scheduler } from "@sunx/schedule";

const scheduler = app.get(Scheduler);

scheduler.add(
  {
    id: "tenant-7.cleanup",
    kind: "interval",
    milliseconds: 60_000,
    overlap: "skip",
    timeout: 30_000,
  },
  async ({ signal }) => tenantService.cleanup({ signal }),
);

scheduler.list();                  // 按 ID 排序的只读快照
scheduler.get("tenant-7.cleanup");
scheduler.pause("tenant-7.cleanup");
scheduler.resume("tenant-7.cleanup");
await scheduler.trigger("tenant-7.cleanup");
scheduler.remove("tenant-7.cleanup", { abortRunning: true });
```

- `get` / `list` 返回冻结快照，不暴露任务函数、Timer 或 AbortController。
- 使用 `stats.activeRuns > 0` 判断是否正在执行；`allow` 模式可能有多个并发实例。
- `trigger()` 立即执行一次，不改变周期任务的下次计划，并返回结构化结果。任务异常不会 reject；只有未知 ID、已完成的 Once、调度器停止等操作错误会抛出。
- 暂停/禁用条目仍可手动 `trigger()`，便于运维和测试。
- 对尚未执行的 Once 调用 `trigger()` 会消耗这次一次性执行并取消其自动 Timer。
- `Once` 成功后状态为 `completed`，失败/超时为 `failed`；默认保留统计便于观测，但在注册表达到 `maxSchedules` 上限时会自动按完成顺序淘汰最早的已完成动态 `Once` 条目（也可设置单条 `autoRemove: true` 或模块级 `autoRemoveCompletedOnce: true` 在落定后立即移除）。

## 重叠、并发与超时

```ts
interface CommonScheduleOptions {
  id?: string;
  enabled?: boolean;
  overlap?: "skip" | "allow";   // 默认 skip
  maxConcurrent?: number;       // allow 模式有效；默认 1
  timeout?: number;             // 毫秒；默认不限制
  description?: string;
}
```

- `skip`：已有活动执行时跳过，不排队、不补执行；跳过计入 `stats.skipped`。
- `allow + maxConcurrent`：允许并发，但绝不超过上限；达到上限时跳过。
- `timeout` 使用 `AbortSignal` 协作式取消。超时后：
  - 立即产生 `timed-out` 结果并计入 `stats.timedOut`；
  - **底层 Promise 落定前继续占用并发槽位**，避免旧任务仍在运行时启动第二份；
  - 忽略 signal 的任务无法被 JavaScript 强制终止，关闭时只能等待到上限并记录。
- 暂停、移除和关闭可以选择 `{ abortRunning: true }`。

## 生命周期与配置

```ts
const scheduleModule = ScheduleModule.forRoot({
  autoStart: true,                  // 默认 true
  autoDiscover: true,               // 默认 true（未传 schedules/modules 时扫描全图）
  autoRemoveCompletedOnce: false,   // 默认 false（达到 maxSchedules 时仍自动淘汰已完成动态 Once）
  timezone: "UTC",
  overlap: "skip",
  maxConcurrent: 1,
  timeout: 30_000,
  keepAlive: true,
  maxSchedules: 10_000,
  shutdown: { timeout: 10_000, abortRunning: true },
  onError: (context) => report(context),
  wrapExecution: (ctx, next) => als.run(ctx, next),
  imports: [],
});
```

- 发现与校验在 `onApplicationBootstrap` 完成；自动启动在 `onApplicationReady` 执行，所有业务 bootstrap 钩子成功后才会开始触发。
- 启动校验失败会使应用启动失败。需要完全手动控制启动时机时使用 `autoStart: false`，在 `app.start()` 之后自行调用 `app.get(Scheduler).start()`。
- 推荐在根模块中把 `scheduleModule` 放在被调度模块之后导入，使业务 Provider 的钩子顺序更直观。

- `keepAlive: false` 会对 Cron/Timer 句柄 `unref()`，适合工具型进程；常驻服务通常保持 `true`。
- 应用停止/关闭时 Scheduler 取消未来触发、按配置 abort 并等待活动执行；超过 `shutdown.timeout` 只记录未完成任务。`shutdown.timeout` 应小于 Core 的 `closeTimeout`。
- `close(options?)` 先执行 `stop(options)` 优雅排空，再执行 `dispose()` 彻底释放；`[Symbol.asyncDispose]()` 等价于 `close()`，`onModuleDestroy()` 与 `dispose()` 幂等覆盖启动中途失败等清理路径。

## 错误类型

```ts
ScheduleError
ScheduleConfigurationError
ScheduleDefinitionError
DuplicateScheduleError
ScheduleLimitError
ScheduleNotFoundError
ScheduleFinishedError
ScheduleStoppedError
ScheduleTimeoutError
```

- 所有错误都带稳定 `code`（`SXS4xxx`，由 `SCHEDULE_ERROR_CODES` 导出），分支判断请使用 `code`，不要解析消息。
- Cron 表达式、时区、延迟、ID、并发配置和 Provider 无调度方法等问题在注册阶段报错；任务自身异常只记录并返回失败结果，不产生未处理的 Promise rejection。

## 事件与可观测性

通过 Core `EVENT_BUS` 发布：

```text
schedule.registered
schedule.started
schedule.succeeded
schedule.failed
schedule.timedOut
schedule.skipped
schedule.paused
schedule.resumed
schedule.removed
scheduler.started
scheduler.stopping
scheduler.stopped
```

- 事件名由 `SCHEDULE_EVENTS` 常量导出，字符串值稳定；订阅时优先使用常量。
- **迁移**：旧事件名 `schedule.timed-out` 已重命名为 `schedule.timedOut`；旧名不再发布。
- 事件负载是冻结的进程内数据，监听器应快速、同步处理；监听器抛错不会影响任务执行。
- 日志使用 Core `Logger`，统一带 `package: "schedule"` 与稳定的 `event` 字段，并包含 `schedule`、`runId`、耗时和状态等机器可读字段。

## 可靠性边界

- 单进程：每个应用实例都有自己的 Scheduler，多副本会各自执行所有任务。
- 不持久化任务定义、统计或下一次运行时间；进程重启后全部丢失。
- 不补偿错过的触发。
- 不保证 exactly-once；人工触发、多副本和业务重试都可能重复执行，任务必须幂等。
- 不内置重试、退避或死信队列；失败交给 Queue 或业务处理。
- 不提供分布式锁、DAG 或可视化任务管理。

需要全集群只执行一次或可靠投递时，请将触发转换为 `@sunx/queue` 的 Job。

## 运行测试

```sh
bun --cwd packages/schedule test
bun --cwd packages/schedule test:coverage
bun check -p packages/schedule
```
