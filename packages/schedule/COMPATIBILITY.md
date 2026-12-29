# `@sunxjs/schedule` 兼容性说明

**状态：pre-1.0。当前不承诺 semver，公开契约按人工评审演进。**

## 公共入口

仅包根入口 `@sunxjs/schedule`（`packages/schedule/index.ts`）构成稳定公共 API；`src/` 内部深路径与 `Scheduler` 构造函数的内部测试扩展参数不属于稳定契约。

- 运行时导出集合由 `test/public-api.test.ts` 固定，无默认导出（`default`）：
  - 装饰器与常量：`Cron`、`CronExpression`、`Interval`、`Once`
  - 模块与独立工厂：`ScheduleModule`、`Scheduler`、`createScheduler`
  - 事件常量：`SCHEDULE_EVENTS`
  - 错误体系：`ScheduleError`、`ScheduleConfigurationError`、`ScheduleDefinitionError`、`DuplicateScheduleError`、`ScheduleLimitError`、`ScheduleNotFoundError`、`ScheduleFinishedError`、`ScheduleStoppedError`、`ScheduleTimeoutError`
- 公共类型包含调度定义与选项（`ScheduleDefinition`、`ScheduleModuleOptions`、`ScheduleModuleAsyncOptions`、`CreateSchedulerOptions`、`ScheduleExecutionWrapContext`、`ScheduleExecutionWrapper`、`ScheduleSnapshot`、`ScheduleStats`、`ScheduleRunResult`、`ScheduleTaskContext`、`ScheduleFailureContext`、`StopOptions` 等）。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（基于原生 `Bun.cron`、`Bun.nanoseconds`、`crypto.randomUUID` 与 `AbortController`）。
- 仅依赖 `@sunxjs/core`，零第三方依赖。

## 自动发现与模块注册

- **默认全图自动发现**：当 `ScheduleModule.forRoot()` / `forRootAsync()` 既未提供 `schedules` 也未提供 `modules`，且未设置 `autoDiscover: false` 时，自动扫描 `MODULES.classProviders()` 全应用图中所有带 `@Cron` / `@Interval` / `@Once` 方法的 class Provider。
- **显式精确模式**：传入 `schedules` 或 `modules`（含空数组）时仅处理显式范围；设置 `autoDiscover: false` 可关闭隐式全图扫描。
- 省略 `module` 的显式 `schedules` 条目通过 `@sunxjs/core` 的 `indexClassProviderModules` 从唯一 class Provider 声明推断所属模块；`useValue` / `useFactory` / `useAlias` 或多模块声明冲突时需显式指定 `module`。
- 装饰器调度 Provider 必须为容器管理的 Singleton（拒绝 `scoped` 与 `transient`）；`createScheduler()` 独立实例不含模块注册表，仅用于动态注册调度。

## 一次性任务（Once）容量保护与回收

- 一次性任务进入终态（`completed` / `failed`）且所有在途执行落定后立即释放任务函数引用。
- 默认保留终态条目以便通过 `get()` / `list()` 查询统计，但当注册表达到 `maxSchedules` 上限时，会按完成顺序（FIFO）自动淘汰最早进入终态且无在途执行的动态 `once` 条目，确保长期运行不会耗尽配额。
- 可通过单条 `autoRemove: true`（动态定义或 `@Once` 选项）或模块级 `autoRemoveCompletedOnce: true`（作用于动态 `once`）在任务落定后立即自动移除并发布 `schedule.removed` 事件。

## 执行包装钩子（`wrapExecution`）

- `ScheduleModuleOptions.wrapExecution` 在每次调度执行外层运行，接收冻结上下文 `{ scheduleId, name, runId, attempt }` 与幂等 `next()`，可用于在 1 行内绑定 `AsyncLocalStorage` 或 OpenTelemetry Span。
- 钩子本身处于完全故障隔离之下：调用 `next()` 前同步抛错或异步拒绝时记录日志并自动回退直接执行任务；正常完成但未调用 `next()` 时按 `"wrapper"` 原因跳过本次执行（若持有分布式锁，会等待异步 `lease.release()` 完成后再落定跳过结果，同时保留任务 `timeout` 语义）；调用 `next()` 后抛错/拒绝仅记录日志，不覆盖任务真实结果且绝不重复执行。

## 生命周期与停机语义

- Core 生命周期集成：
  - `onApplicationBootstrap`：执行发现、解析与校验，不启动定时器；
  - `onApplicationReady`：`autoStart !== false` 时装载全部待触发条目；
  - `onApplicationShutdown`：调用 `stop()` 执行优雅排空（停机等待定时器自动 `.unref()`，不阻滞进程退出）；
  - `onModuleDestroy` / `dispose`：兜底释放全部句柄、中止在途执行、清理超时定时器、清空注册表，并与 `stop()` 共用幂等遥测退订与引用释放（退订后的延迟挂载不会泄漏订阅）。
- 标准关闭别名：`close(options?)` 先按配置执行 `stop(options)` 优雅排空，再执行 `dispose()` 彻底释放；`[Symbol.asyncDispose]()` 等价于 `close()`，支持 `await using scheduler = createScheduler()`。

## 错误与事件契约

- 所有调度错误均继承自 `ScheduleError`，分支判断应依据 `instanceof`，不要解析错误消息文本。
- 事件名由 `SCHEDULE_EVENTS` 导出，负载均为冻结对象；事件监听器、`onError` 回调、日志与 `wrapExecution` 异常均被隔离，不影响主调度流程。
- 结构化日志统一通过 `packageLogger(logger, "schedule")` 输出，携带稳定 `package: "schedule"` 与 `event` 字段。
