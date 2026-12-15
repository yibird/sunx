# @sunxjs/schedule 设计文档

> 版本：1.0
> 状态：第一版已实现（P0/P1；P2 能力未实现）
> 包名：`@sunxjs/schedule`
> 运行时基线：Bun 1.4.4（已在本仓库环境验证 `Bun.cron`、`Bun.cron.parse` 与 `tz`）
> 调研对象：`@dunx/infra@3.10.6` 的 `@dunx/infra/schedule` 子路径

---

## 1. 摘要

`@sunxjs/schedule` 是 `@sunxjs/core` 的进程内任务调度模块，负责按 Cron、固定间隔或一次性延迟触发任务。它只解决“什么时候触发”，不解决“如何可靠地完成任务”。需要持久化、重试、跨实例单次执行的任务应交给 Queue。

本设计先分析 dunx 的 schedule 子模块：

- dunx 用非常小的代码量，把 `Bun.cron` 和 Bun Timer 包装成了带 DI、装饰器、重叠跳过、错误记录和动态注册的调度器。
- 它做对了几件关键的事：默认 UTC、启动期校验、默认跳过重叠、明确单进程边界、把可靠投递交给 Queue、提供 `trigger` 与 `keepAlive`。
- 它也有明显短板：调度状态是可变活对象、并发场景用布尔值判断运行状态、`trigger` 吞掉失败结果、没有超时/取消/暂停恢复、并发模式无上限、关闭只做固定 5 秒等待且无法中止任务、没有运行上下文和指标。
- 它还依赖框架级的“全量扫描应用内被标记的 Provider”能力。Sunx Core 没有这种能力，也不应该为了 Schedule 引入第二套扫描或 DI 机制。

因此 Sunx 的方案不是照搬 dunx，而是保留它被验证过的 API 形态，同时修正执行控制与可观测性：

1. 显式列出包含调度方法的 Provider（对齐 Sunx HTTP Controller 的注册方式）。
2. 装饰器只写元数据，不启动 Timer。
3. 默认 `skip`，`allow` 必须配合有上限的 `maxConcurrent`。
4. 每次执行有独立 `runId`、`AbortSignal` 和结构化结果。
5. `timeout` 只做协作式取消；超时后仍保留并发槽位，直到底层 Promise 真正落定。
6. 所有对外查询返回不可变快照，内部并发状态使用计数而不是布尔值。
7. 与 Core 的 `onApplicationBootstrap`、`onApplicationReady`、`onApplicationShutdown`、`Disposable` 严格对齐，并在启动失败时清理已经创建的 Timer。

---

## 2. dunx/schedule 分析

### 2.1 包与 API 概览

dunx 没有独立的 `@dunx/schedule` 包。调度能力位于 `@dunx/infra/schedule`，与 db、redis、queue 等基础设施一起发布。

公开导出的主要符号：

| 符号 | 作用 |
|---|---|
| `@Cron(expr, options?)` | 方法装饰器，按 Cron 表达式调度 |
| `@Interval(ms, options?)` | 方法装饰器，按固定间隔调度 |
| `@OnceOnBoot(ms)` | 方法装饰器，启动后延迟执行一次 |
| `CronExpression` | 7 个命名 Cron 表达式的常量 |
| `Overlap` | `skip` / `concurrent` |
| `ScheduleKind` | `cron` / `interval` / `once` |
| `ScheduleOptions` | `enabled`、`tz`、`keepAlive`、`overlap` |
| `ScheduleModule` | `forRoot()` / `forRootAsync()` |
| `ScheduleRegistry` | `add` / `remove` / `get` / `list` / `trigger` / `stopAll` / `inFlight` |
| `ScheduleEntry` | 运行期条目：名称、类型、表达式、状态、统计 |
| `ScheduleError` / `ScheduleErrorCode` | 调度错误 |
| `supportsTz()` | 探测当前 Bun 是否真正支持 `Bun.cron` 的 `tz` 选项 |

### 2.2 它解决了什么问题

对于单进程 Bun 应用，dunx 提供了一套开箱即用的调度基础设施：

1. **声明式调度**：在 Provider 或 Controller 方法上写装饰器即可，不需要手工创建 Timer。
2. **与 DI 集成**：任务方法通过容器实例执行，可以直接使用注入的 Service。
3. **避免各业务重复造轮子**：统一处理 Cron 解析、时区、重叠、异常、日志和生命周期清理。
4. **默认安全**：默认跳过重叠执行，任务失败不会终止调度器。
5. **启动期失败**：非法 Cron、非法时区、重复名称、超长延迟在启动阶段报错，而不是静默不执行。
6. **时区正确性**：默认显式使用 UTC，避免部署环境 `TZ` 改变任务触发时刻；非 UTC 时区在 Bun 不支持 `tz` 时会拒绝启动。
7. **动态运维**：`ScheduleRegistry` 支持运行期注册、移除和手动触发，便于租户级任务和测试。
8. **进程退出控制**：`keepAlive: false` 时对 Timer 句柄 `unref()`，工具型进程不会因为调度器而无法退出。
9. **边界清晰**：明确单进程、多副本重复执行，不伪装成分布式调度；需要全集群只执行一次时交给 BullMQ 的 Job Scheduler。

### 2.3 实现要点（源码观察）

dunx 3.10.6 的实现可以概括为：

- 装饰器把 `{ kind, at, name?, tz?, overlap?, enabled? }` 写入方法函数的 `Symbol.for("dunx.schedule")` 标记。
- `ScheduleRunner` 在 `onInit` 阶段扫描应用模块图，发现标记方法并注册到 `ScheduleRegistry`。
- `ScheduleRegistry` 用 `Map<name, entry>` 保存任务：
  - Cron 使用 `Bun.cron(expr, handler, { tz })`；
  - Interval 使用 `setInterval`；
  - Once 使用 `setTimeout`；
  - `keepAlive: false` 时对句柄 `unref()`。
- 每次触发通过 `#invoke` 执行：
  - 若 `entry.running === true` 且 `overlap === skip`，记录 warn 并跳过；
  - 执行前后更新 `running`、`runs`、`lastRunAt`、`lastError`、`nextRunAt`。
- 任务异常被捕获并写入 `lastError`，不会重新抛给 Timer。
- `onShutdown` 先 `stopAll()`，再以 25ms 间隔轮询 `inFlight`，最多等待 5 秒，超时后仅记录 warn。
- `ScheduleModule.forRoot()` 暴露 `ScheduleOptions` 和 `ScheduleRegistry`；`forRootAsync()` 支持从容器异步构造选项。

### 2.4 优点

- **代码量小、行为集中**，没有为简单调度引入复杂的调度平台抽象。
- **启动期校验彻底**，尤其是 Cron、时区和 Timer 上限，避免“配错了但一直不执行”的静默故障。
- **默认值合理**：默认 `skip`、默认 UTC、默认 `keepAlive: true`。
- **动态注册与手动触发实用**：既能做租户级任务，也能在测试中绕开分钟级 Cron 的等待。
- **明确把可靠执行交给 Queue**，不把内存调度包装成可靠任务系统。
- **不强制 Redis / 数据库依赖**，适合轻量应用和单实例部署。

### 2.5 弊端与风险

下面按影响面分类。标注“边界”的条目不是 dunx 的 bug，而是它主动放弃的能力，但 Sunx 文档必须同样说清楚。

#### 2.5.1 API 与数据模型

1. **`get()` / `list()` 返回内部活对象。**
   `ScheduleEntry` 的字段是公开可写的，调用方可以修改 `running`、`runs`、`lastError` 等状态，直接破坏注册表内部一致性。对外应该只提供不可变快照。

2. **使用布尔值 `running` 表示运行状态。**
   在 `Overlap.CONCURRENT` 下可能同时存在多个执行实例。源码中的 `settle()` 在任意一个实例结束时把 `running` 置为 `false`，于是：
   - `inFlight` 可能漏报仍在运行的实例；
   - `skip` 判断可能在该任务仍有旧实例运行时放行新的执行；
   - “正在运行”的语义在并发模式下不成立。
   正确模型应该是 `activeRuns` 计数或活动执行集合，而不是布尔值。

3. **`trigger()` 吞掉任务失败。**
   源码在失败分支执行 `settle(error)` 后直接 resolve，调用方拿到的是 `undefined`，无法区分成功、失败或超时；只能事后读 `lastError`。这会让运维脚本和测试误判。

4. **`trigger()` 没有结构化结果。**
   返回类型是 `Promise<unknown>`，成功时返回业务返回值，失败时 `undefined`，没有运行 ID、起止时间、耗时、失败原因或跳过原因。

5. **Once 条目永久保留。**
   `OnceOnBoot` 执行后只把 `finished` 置为 `true` 并释放 handler 闭包，条目仍留在 Map 中；运行期大量动态一次性任务会积累条目，必须手工 `remove`。

6. **没有来源信息。**
   条目只有 `name/kind/at/tz/overlap`，没有模块名、Provider 名、方法名、描述，诊断时无法直接定位声明位置。

7. **名称是唯一主键，没有显式稳定 ID 之外的命名空间。**
   默认名称是 `ClassName.methodName`，类名变更、压缩或同名类会导致注册冲突或运维脚本失效。

8. **没有暂停/恢复。**
   `enabled` 只在注册时生效，之后只能 `remove` 并重新 `add`，无法保留统计地临时停用任务。

#### 2.5.2 执行与并发

1. **`Overlap.CONCURRENT` 没有并发上限。**
   每次触发都可能创建新的 Promise。只要任务永不结束，活动实例会无界增长，最终耗尽内存或下游连接。

2. **没有超时。**
   一个挂起的任务在 `skip` 模式下会永久阻塞该任务的所有后续触发；`inFlight` 会一直显示它，关闭时也只能等 5 秒后放弃。

3. **没有 `AbortSignal` / 协作式取消。**
   任务方法无法知道本次执行是否已经超时、暂停或应用正在关闭，只能靠业务自己维护标志。

4. **没有每次执行的上下文。**
   没有 `runId`、`scheduledAt`、`startedAt`、`signal`，任务内部无法做幂等键、超时判断或结构化日志关联。

5. **没有队列语义，也不应该假装有。**
   跳过就是跳过，不会补执行，不会排队。这点本身正确，但 API 文档和监控需要明确，否则业务容易误以为任务“最终会执行”。

6. **没有全局任务数量上限。**
   动态 `add()` 可以无界增长；结合 Once 条目保留问题，长驻服务存在内存风险。

#### 2.5.3 生命周期

1. **关闭流程固定为 5 秒 + 25ms 轮询。**
   不可配置，不可取消正在执行的 Promise，只能等待并记录。忽略取消的任务在 `onShutdown` 返回后仍然可能继续访问已经关闭的数据库连接。

2. **发现发生在 `onInit`，早于 `Bun.serve` 绑定。**
   `@OnceOnBoot(0)` 会在应用真正对外服务之前执行。对依赖 HTTP 服务、外部探活或完整启动流程的任务，这个时机容易产生隐蔽问题。

3. **`enabled: false` 的语义不够清晰。**
   Runner 在 `onInit` 中直接 return，实际不会发现任何调度；日志却描述为“已发现但不装载”。如果用户通过 `registry.list()` 观察，会看到空列表。

4. **没有针对启动失败的显式回滚策略说明。**
   如果在扫描/装载过程中部分任务已经 armed，后续任务失败时，已创建 Timer 依赖框架的销毁路径清理。

#### 2.5.4 可观测性与测试

1. **只有日志和少量字段。**
   没有事件总线、没有运行耗时分布、没有跳过原因分类、没有活动实例列表的准确计数（布尔 `running` 问题）。

2. **Cron 没有指标/追踪集成。**
   官方文档明确 `/schedule` 不在 OpenTelemetry 和计时覆盖范围内。

3. **测试只能靠 `trigger()`。**
   没有可注入的 Clock / Engine，无法在单元测试中控制 Cron 或 Interval 的触发；`trigger` 只能绕过调度验证 handler，不能验证真实周期、重叠、关闭和超时语义。

4. **`lastError` 会被下一次成功执行清空，没有错误历史。**
   对间歇性故障的诊断价值有限。

5. **暴露的 `Date` 字段是可变对象。**
   `lastRunAt`、`nextRunAt` 是 `Date` 实例，调用方可以修改。

#### 2.5.5 运行时与时间语义

1. **Cron 只有分钟级精度。**
   依赖 `Bun.cron` 的 5 字段表达式，不支持秒字段；亚分钟任务必须使用 `@Interval`。

2. **Cron 的调度节奏受 `Bun.cron` 回调 Promise 语义影响。**
   在 `skip` 模式下 dunx 把执行 Promise 返回给 `Bun.cron`，让 Bun 等待 Promise 落定后再安排下一次触发；长任务会导致后续触发被整体推迟，`nextRunAt` 也会与实际触发产生偏差。在 `concurrent` 模式下又返回 `undefined`，语义随模式变化，难以推理。

3. **Interval 使用 `setInterval`，存在事件循环延迟和漂移。**
   不补发错过的 tick；文档若描述为“fixed delay”会误导用户认为下一次是在任务完成后才开始计时。

4. **`nextRunAt` 只对 Cron 计算。**
   Interval / Once 即使可知下一次触发时间也不填充，信息不完整。

5. **Timer 上限处理是正确的。**
   `2,147,483,647ms` 以上会拒绝，避免 Bun 把超长延迟钳制为 1ms 造成热循环；这一点应保留。

6. **时区能力探测依赖固定的探针日期和区域。**
   在 Bun 1.3 / 1.4 的行为差异下是必要且有效的，但增加了对 Bun 具体实现行为的依赖。

#### 2.5.6 明确的能力边界（不是缺陷）

- 多副本部署时每个副本都会执行所有任务。
- 进程重启后不恢复错过的任务。
- 不保证 exactly-once；人工触发、重试、多实例都可能重复执行。
- 无持久化、无重试、无死信、无 DAG、无工作流。
- 需要全集群单次执行时应使用 Queue Scheduler。

这些边界是正确的。Sunx 应继续明确它们，而不是用进程内状态伪装可靠任务平台。

### 2.6 对 Sunx 的启示

| 类别 | 结论 |
|---|---|
| 保留 | `@Cron` / `@Interval` / `@Once` 的声明式体验 |
| 保留 | 默认 `skip`、默认 UTC、5 字段 Cron、启动期校验 |
| 保留 | `keepAlive`、`trigger`、动态注册、单进程/Queue 边界 |
| 修正 | 用不可变快照替代活对象 |
| 修正 | 用 `activeRuns` / 活动执行集合替代布尔 `running` |
| 修正 | `trigger` 返回结构化结果，错误不吞掉 |
| 修正 | `allow` 必须有 `maxConcurrent` 上限 |
| 修正 | 增加 timeout + AbortSignal + 协作式取消说明 |
| 修正 | 可配置关闭等待时间，并区分“逻辑完成”和“底层落定” |
| 修正 | 增加运行上下文、来源信息、事件、计数与准确统计 |
| 避免 | 全应用 Provider 自动扫描（Sunx Core 无此能力，也不应为此扩展） |
| 避免 | 固定 5 秒关闭、无上限并发、活对象暴露、错误结果丢失 |
| 不做 | 分布式调度、持久化执行、内置重试、DAG、管理后台 |

---

## 3. 模块定位

### 3.1 目标

- 支持 Cron、Interval、Once 三种调度。
- 支持装饰器声明式任务和运行时动态任务。
- 任务通过 Core 容器管理的 Provider 实例执行。
- 提供稳定的任务 ID、状态快照、运行统计和结构化执行结果。
- 默认跳过重叠；允许有上限的并发。
- 提供超时、协作式取消、暂停/恢复、移除和关闭排空。
- 任务失败不影响调度器、其他任务或应用主流程。
- 与 Core 生命周期严格集成，启动失败和关闭时清理所有 Timer / AbortController。
- 核心逻辑可通过注入 Clock / Engine 做快速、确定性的单元测试。
- 不引入额外的 DI、反射、元数据框架或第三方调度库。

### 3.2 非目标

第一版明确不做：

- 分布式调度、分布式锁、Leader Election。
- 多实例去重、跨进程执行。
- 任务定义/执行记录的持久化。
- 进程重启后的错过任务补偿。
- 自动重试、指数退避、死信队列。
- 任务依赖、DAG、工作流。
- Worker 池或把调度器当作 Queue。
- 可视化任务管理后台。
- 通过调度器执行任意字符串代码。
- 全局 Provider 自动扫描。

需要可靠投递或跨实例单次执行时，应将调度触发转换为 Queue Job。

### 3.3 设计原则

1. **触发与执行分离**：Engine 只负责“到点回调”，执行控制由 Scheduler 统一负责。
2. **显式注册**：谁被调度必须写清楚，不扫描隐式标记，不惊吓导入的第三方库。
3. **状态不可变**：对外只暴露冻结快照，不暴露 Timer、AbortController、内部 Map 或任务函数。
4. **默认安全**：默认 `skip`，默认并发上限 1，非法配置在启动期失败。
5. **准确表达边界**：AbortSignal 是协作式取消，不承诺强制终止 Promise。
6. **不丢错误**：任务错误不会成为未处理 rejection；手动触发必须能得到失败结果。
7. **生命周期拥有资源**：谁创建 Timer / AbortController，谁负责在停止、失败和销毁时清理。
8. **可测试**：Clock、Engine 可注入；时间相关测试不依赖真实等待。
9. **渐进扩展**：先稳定基础 API，不预先构建调度平台抽象。

### 3.4 与 Core 的集成约束

设计必须基于当前 Core 的真实能力，不能假设不存在的扫描或扩展 API。

| Core 事实 | 对 Schedule 的影响 |
|---|---|
| Core 编译静态依赖图，不提供“枚举全部 Provider 实例”的公共 API | 必须显式传入 `schedules: [{ provider, module }]`，不能自动扫描 |
| `ModuleRegistry.module(def)` / `ModuleRef.resolve(token)` 可以访问模块私有 Provider | 调度 Provider 不必导出，但仍要求所属模块在应用图中 |
| Core 生命周期只作用于容器创建的 Singleton | 调度 Provider 只支持 Singleton；Scoped 需要请求/任务上下文，第一版不自动支持 |
| 没有容器热更新 | 动态注册只能注册任务函数，不能向容器新增 Provider |
| `onApplicationBootstrap` 按创建顺序执行 | 调度器在该阶段发现、校验、装载任务，不启动触发 |
| `onApplicationReady` 在所有 bootstrap 钩子成功后执行 | `autoStart` 在该阶段启动，失败会使应用启动失败；严格手动门控用 `autoStart: false` |
| Core 提供 `APPLICATION_LIFECYCLE.onReady`，但回调是同步通知 | 不再承担异步启动门控；Scheduler 使用 `onApplicationReady` 完成异步启动并与启动回滚对齐 |
| `onApplicationShutdown` 逆序执行 | 推荐在根模块靠后导入 ScheduleModule，使调度器先于业务 Provider 关闭 |
| `Disposable.dispose()` 用于销毁释放 | Scheduler 必须实现，覆盖启动中途失败后的清理 |
| 内建 `LOGGER`、`EVENT_BUS`、`MODULES` 对所有模块可见 | 直接复用，不新增第二套日志/事件/服务定位 |
| `closeTimeout` 限制整个关闭流程 | Scheduler 的 `shutdown.timeout` 应小于应用 `closeTimeout` |
| 没有全局模块 | 需要共享 Scheduler 的模块必须导入同一个 `ScheduleModule.forRoot()` 返回对象 |

---

## 4. 包结构与依赖

```text
packages/
└── schedule/
    ├── index.ts
    ├── package.json
    ├── tsconfig.json
    ├── src/
    │   ├── scheduler.ts        # Scheduler 公共类、注册表、生命周期编排
    │   ├── module.ts           # ScheduleModule.forRoot()
    │   ├── options.ts          # 配置类型、默认值、规范化、校验
    │   ├── types.ts            # 公共类型：Definition、Context、Snapshot、Result
    │   ├── errors.ts           # Schedule 错误类型
    │   ├── decorators.ts       # @Cron / @Interval / @Once + CronExpression
    │   ├── metadata.ts         # 方法元数据 WeakMap、标记与读取
    │   ├── discovery.ts        # 从 Provider 原型链发现调度方法
    │   ├── execution.ts        # 单次执行控制：并发、超时、Abort、统计
    │   └── engine.ts           # Engine 内部接口 + Bun.cron/Timer 实现
    └── test/
        ├── options.test.ts
        ├── decorators.test.ts
        ├── discovery.test.ts
        ├── scheduler.test.ts
        ├── execution.test.ts
        ├── lifecycle.test.ts
        ├── engine.test.ts
        └── public-api.test.ts
```

依赖关系：

```text
@sunxjs/schedule
  ├── @sunxjs/core
  └── Bun Runtime

业务模块
  └── @sunxjs/schedule

未来可选（文档示例，不是核心依赖）
  └── @sunxjs/queue
```

约束：

- 核心包只依赖 `@sunxjs/core`，不依赖 HTTP、Cache、Queue、Redis、数据库。
- 不引入第三方 Cron 库或时区库；Cron 使用 Bun 原生能力，时区校验使用 `Intl` 与 `Bun.cron.parse`。
- `@sunxjs/core` 不反向依赖 Schedule。
- `package.json` 建议声明 `engines.bun >= "1.4.4"`，与已验证的 `Bun.cron` 时区行为一致。
- 实施时需把 `packages/schedule` 加入根 `workspaces`、`typecheck`、`test`、`test:coverage` 和 `build` 脚本。

---

## 5. 公共 API

### 5.1 快速使用

```ts
import { createApp, defineModule } from "@sunxjs/core";
import {
  Cron,
  ScheduleModule,
  Scheduler,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

export class ReportService {
  @Cron("0 3 * * *", {
    id: "reports.daily",
    timezone: "Asia/Shanghai",
    description: "生成每日业务报表",
  })
  async generateDailyReport(context: ScheduleTaskContext): Promise<void> {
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
  schedules: [
    { provider: ReportService, module: reportModule },
  ],
});

const app = createApp(defineModule({
  name: "Root",
  // 推荐：调度模块放在被调度模块之后导入
  imports: [reportModule, scheduleModule],
}));

await app.init();
await app.start();

const scheduler = app.get(Scheduler);
const result = await scheduler.trigger("reports.daily");
// result.status: "succeeded" | "failed" | "timed-out" | "skipped"
```

### 5.2 装饰器

```ts
export interface CommonScheduleOptions {
  /** 显式稳定 ID；默认 `${ProviderName}.${methodName}`。 */
  readonly id?: string;
  /** 是否在调度器启动时自动装载，默认 true。false 等价于初始暂停。 */
  readonly enabled?: boolean;
  /** 重叠策略，默认继承模块配置；模块默认 "skip"。 */
  readonly overlap?: OverlapPolicy;
  /** allow 模式下的最大并发数，默认继承模块配置。 */
  readonly maxConcurrent?: number;
  /** 单次执行超时，毫秒；不设置表示不限制。 */
  readonly timeout?: number;
  /** 诊断用描述，不参与调度。 */
  readonly description?: string;
}

export interface CronOptions extends CommonScheduleOptions {
  /** IANA 时区；默认继承模块配置，模块默认 "UTC"。 */
  readonly timezone?: string;
}

export type IntervalOptions = CommonScheduleOptions;
export type OnceOptions = CommonScheduleOptions;

export function Cron(
  expression: string,
  options?: CronOptions,
): <T extends (...args: never[]) => unknown>(
  value: T,
  context: ClassMethodDecoratorContext,
) => T;

export function Interval(
  milliseconds: number,
  options?: IntervalOptions,
): <T extends (...args: never[]) => unknown>(
  value: T,
  context: ClassMethodDecoratorContext,
) => T;

export function Once(
  delay: number,
  options?: OnceOptions,
): <T extends (...args: never[]) => unknown>(
  value: T,
  context: ClassMethodDecoratorContext,
) => T;
```

`CronExpression` 导出 7 个命名表达式，便于配置对象使用：

```ts
export const CronExpression = Object.freeze({
  YEARLY: "@yearly",
  ANNUALLY: "@annually",
  MONTHLY: "@monthly",
  WEEKLY: "@weekly",
  DAILY: "@daily",
  MIDNIGHT: "@midnight",
  HOURLY: "@hourly",
} as const);

export type CronExpression =
  (typeof CronExpression)[keyof typeof CronExpression];
```

规则：

- 使用标准 TC39 方法装饰器，与 `@sunxjs/http` 的写法一致；不依赖 `reflect-metadata`。
- 只允许字符串方法名；拒绝 Symbol、私有方法和静态方法。
- 一个方法只能声明一个调度；重复使用 `@Cron` / `@Interval` / `@Once` 时在装饰阶段报错。
- 装饰器只写入元数据，不创建 Timer，不执行任务。
- 装饰阶段只做不依赖运行时能力的结构校验（方法名、有限数字、非空表达式）；Cron 解析、时区解析和默认配置合并统一在调度器注册阶段完成，保证应用启动期失败。
- 方法可以接收 `ScheduleTaskContext`；无参方法也可以正常工作（多传参数不会影响 JS 调用）。不通过反射猜测参数类型。

### 5.3 调度定义

```ts
export type ScheduleKind = "cron" | "interval" | "once";
export type OverlapPolicy = "skip" | "allow";

export interface ScheduleSource {
  readonly type: "decorator" | "dynamic";
  readonly module?: string;
  readonly provider?: string;
  readonly method?: string;
}

export interface BaseScheduleDefinition {
  readonly id: string;
  readonly enabled?: boolean;
  readonly overlap?: OverlapPolicy;
  readonly maxConcurrent?: number;
  readonly timeout?: number;
  readonly description?: string;
}

export interface CronScheduleDefinition extends BaseScheduleDefinition {
  readonly kind: "cron";
  readonly expression: string;
  readonly timezone?: string;
}

export interface IntervalScheduleDefinition extends BaseScheduleDefinition {
  readonly kind: "interval";
  readonly milliseconds: number;
}

export interface OnceScheduleDefinition extends BaseScheduleDefinition {
  readonly kind: "once";
  readonly delay: number;
}

export type ScheduleDefinition =
  | CronScheduleDefinition
  | IntervalScheduleDefinition
  | OnceScheduleDefinition;

export interface NormalizedScheduleBase {
  readonly id: string;
  readonly enabled: boolean;
  readonly overlap: OverlapPolicy;
  readonly maxConcurrent: number;
  readonly timeout?: number;
  readonly description?: string;
  readonly source: ScheduleSource;
}

export type NormalizedScheduleDefinition =
  | (NormalizedScheduleBase & {
      readonly kind: "cron";
      readonly expression: string;
      readonly timezone: string;
    })
  | (NormalizedScheduleBase & {
      readonly kind: "interval";
      readonly milliseconds: number;
    })
  | (NormalizedScheduleBase & {
      readonly kind: "once";
      readonly delay: number;
    });
```

对外的 `ScheduleSnapshot.definition` 使用规范化后的只读形式：所有默认值已经合并，`timezone` 已解析，`source` 已填充。

约束：

- `id` 必须非空、无控制字符、长度不超过 256。
- 显式 ID 不做大小写转换、不自动加前缀。
- 动态任务必须显式提供 `id`；装饰器任务可以省略，默认由 Provider Token 名与方法名生成。
- `description` 只用于诊断，不参与唯一性判断。
- `maxConcurrent` 必须是正整数；`overlap: "skip"` 时有效并发固定为 1。模块级 `maxConcurrent` 只作为 `allow` 条目的默认值被继承；若某条 `skip` 任务显式配置大于 1，则报配置错误。
- `timeout` 必须是正整数毫秒，且不超过 `2_147_483_647`；不设置表示不限制。
- `enabled: false` 的条目仍注册、仍校验、可被 `resume()` 或手动 `trigger()`，但不会自动装载。

### 5.4 执行上下文

```ts
export interface ScheduleTaskContext {
  /** 任务定义 ID。 */
  readonly id: string;
  /** 本次执行的唯一 ID，用于日志、事件和幂等键。 */
  readonly runId: string;
  /** 调度类型。 */
  readonly kind: ScheduleKind;
  /** 来源诊断信息。 */
  readonly source: ScheduleSource;
  /** 本次触发计划时间（epoch ms）。 */
  readonly scheduledAt: number;
  /** 实际开始执行时间（epoch ms）。 */
  readonly startedAt: number;
  /** 协作式取消信号。 */
  readonly signal: AbortSignal;
}

export type ScheduleTask = (
  context: ScheduleTaskContext,
) => void | Promise<void>;
```

语义：

- 每次执行创建独立的 `AbortController`。
- `timeout` 触发时 `abort(new ScheduleTimeoutError(...))`。
- 应用关闭、暂停或移除且要求 `abortRunning` 时也会 abort，reason 使用标准 `DOMException("AbortError")`。
- 任务必须主动监听 `signal` 才能及时停止；忽略 signal 的 Promise/CPU 工作无法被 JavaScript 强制终止。
- `scheduledAt` 对 Cron 是计划触发时间，对 Interval 是实际 tick 时间，对 Once 是计划触发时间，对手动触发是调用时间。
- `startedAt` 是实际调用任务函数前的墙上时间；耗时用单调时钟计算。

### 5.5 Scheduler

```ts
export type SchedulerState = "idle" | "running" | "stopping" | "stopped";

export interface RemoveScheduleOptions {
  /** 是否中止正在执行的实例，默认 false。 */
  readonly abortRunning?: boolean;
}

export interface PauseScheduleOptions {
  /** 是否中止正在执行的实例，默认 false。 */
  readonly abortRunning?: boolean;
}

export interface StopOptions {
  /** 等待活动执行落定的上限，毫秒；默认取模块配置。 */
  readonly timeout?: number;
  /** 是否向活动执行发出 abort，默认取模块配置。 */
  readonly abortRunning?: boolean;
}

export class Scheduler {
  /** 调度器状态。 */
  get state(): SchedulerState;

  /**
   * 注册动态任务。
   * 调度器未启动时只登记；已启动时立即校验并装载。
   * 停止中/已停止时抛 ScheduleStoppedError。
   */
  add(definition: ScheduleDefinition, task: ScheduleTask): ScheduleSnapshot;

  /** 移除任务并取消未来触发；未知 ID 返回 false。 */
  remove(id: string, options?: RemoveScheduleOptions): boolean;

  /** 返回只读快照。 */
  get(id: string): ScheduleSnapshot | undefined;

  /** 按 ID 排序的只读快照。 */
  list(): readonly ScheduleSnapshot[];

  /** 立即执行一次，不改变后续计划；返回结构化结果。 */
  trigger(id: string): Promise<ScheduleRunResult>;

  /** 暂停未来触发，默认不中止运行中的实例。 */
  pause(id: string, options?: PauseScheduleOptions): boolean;

  /** 恢复未来触发；已完成/失败的 Once 返回 false。 */
  resume(id: string): boolean;

  /** 发现/校验（如尚未完成）并装载任务；幂等。 */
  start(): Promise<void>;

  /** 停止调度、取消未来触发、按配置中止并排空；幂等。 */
  stop(options?: StopOptions): Promise<void>;

  // Core 生命周期
  onApplicationBootstrap(): Promise<void>;   // 发现/校验/注册
  onApplicationReady(): Promise<void>;       // autoStart 时启动
  onApplicationShutdown(): Promise<void>;
  dispose(): Promise<void>;
}
```

实现要求：

- `Scheduler` 由 `ScheduleModule` 注册为 Singleton，不直接 `new`。
- `add` 在校验或装载失败时回滚，不允许留下半注册条目或 Timer。
- 所有集合、Timer、AbortController 都是实现细节，不对外暴露。
- `start`、`stop`、`dispose` 必须幂等。
- `stop()` 之后拒绝 `add` / `trigger` / `start` / `resume`；`get` / `list` 仍可读取只读快照，直到 `dispose()` 清理。
- `remove()` 删除条目；正在执行的实例默认继续，除非 `abortRunning: true`。
- `trigger()` 对未知 ID 抛 `ScheduleNotFoundError`；对已完成或已失败的 Once 抛 `ScheduleFinishedError`；调度器 stopping/stopped 时抛 `ScheduleStoppedError`。
- `trigger()` 对暂停或 `enabled: false` 的条目仍然有效，这是显式的运维/测试覆盖能力；对周期任务它不会改变自动触发计划。对尚未执行的 Once，`trigger()` 会消耗这次一次性执行并取消未触发的自动 Timer。
- `trigger()` 的任务失败不 reject，而是返回 `status: "failed"` 的结果；避免调用方遗漏捕获。
- `trigger()` 因重叠或并发上限被跳过时返回 `status: "skipped"` 与 `skipReason`，并计入 `skipped` 统计。

### 5.6 快照、统计与运行结果

```ts
export interface ScheduleErrorInfo {
  readonly name: string;
  readonly message: string;
  /** 发生时间（epoch ms）。 */
  readonly occurredAt: number;
}

export interface ScheduleStats {
  /** 实际开始执行的次数（不含 skipped）。 */
  readonly runs: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly skipped: number;
  readonly timedOut: number;
  /** 尚未落定的执行数，包含已超时但底层 Promise 仍未结束的执行。 */
  readonly activeRuns: number;
  readonly lastStartedAt?: number;
  readonly lastFinishedAt?: number;
  readonly lastDurationMs?: number;
  readonly lastError?: ScheduleErrorInfo;
  /** 下一次自动触发时间；已暂停/完成/停止时为 undefined。 */
  readonly nextRunAt?: number;
}

export type ScheduleStatus =
  | "registered"
  | "scheduled"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

export interface ScheduleSnapshot {
  readonly definition: Readonly<NormalizedScheduleDefinition>;
  readonly status: ScheduleStatus;
  readonly stats: Readonly<ScheduleStats>;
}

export interface ScheduleRunResult {
  readonly id: string;
  readonly runId: string;
  readonly trigger: "scheduled" | "manual";
  readonly status: "succeeded" | "failed" | "timed-out" | "skipped";
  readonly scheduledAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly durationMs?: number;
  readonly error?: ScheduleErrorInfo;
  readonly skipReason?: "overlap" | "max-concurrency";
}
```

状态定义：

| 状态 | 含义 | 何时进入 | 何时离开 |
|---|---|---|---|
| `registered` | 已登记但 Scheduler 尚未启动 | `add` / 发现完成且调度器 idle | `start` 后转为 `scheduled` / `paused`，或 `remove` / `stop` |
| `scheduled` | 已装载，等待下一次触发 | Scheduler running 且期望装载 | `pause`、`stop`、Once 完成 |
| `paused` | 已登记但不自动触发 | Scheduler running 且初始 `enabled: false` 或执行过 `pause` | `resume`，或 `stop` |
| `completed` | Once 成功结束（终态） | Once 成功 | `remove` |
| `failed` | Once 失败或超时结束（终态） | Once 失败/超时 | `remove` |
| `stopped` | Scheduler 已停止（Once completed/failed 仍保留其终态） | `stop` | `dispose` 清理快照 |

说明：

- 不设置 `running` 状态。判断是否正在执行使用 `stats.activeRuns > 0`；这样在 `allow` 并发模式下不会出现布尔值失真。
- Scheduler 为 `idle` 时，所有条目一律显示 `registered`；在 `start()` 之前调用 `pause()` / `resume()` 只会修改“期望装载”状态，待 `start()` 后才体现为 `paused` / `scheduled`。
- 周期任务（Cron/Interval）执行失败后仍保持 `scheduled`，失败信息放在 `stats.lastError`；只有 Once 会进入终态 `failed`。
- Once 超时也会进入 `failed` 状态，但统计归入 `timedOut`，不计入 `failed`；`failed` 只统计非超时异常。
- Once 的 `completed` / `failed` 终态优先于 `stopped`，停止后仍可查看一次性任务是否成功。
- 统计是进程内观测数据，不持久化，不构成审计记录。
- `snapshot`、`definition`、`stats` 必须深冻结；不得把内部 `Date`、Map、Set、Promise、AbortController 暴露给调用方。

### 5.7 模块配置

```ts
import type { InjectionToken, Logger, ModuleDefinition } from "@sunxjs/core";

export interface ScheduledProvider {
  /** 包含调度方法的 Provider Token。 */
  readonly provider: InjectionToken<object>;
  /** 该 Token 声明所在的模块；可以是动态模块对象。 */
  readonly module: ModuleDefinition;
}

export interface ScheduleShutdownOptions {
  /** 等待活动执行落定的上限，默认 10_000ms。 */
  readonly timeout?: number;
  /** 是否向活动执行发出 abort，默认 true。 */
  readonly abortRunning?: boolean;
}

export interface ScheduleFailureContext {
  readonly id: string;
  readonly runId: string;
  readonly kind: ScheduleKind;
  readonly source: ScheduleSource;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly error: unknown;
}

export interface ScheduleModuleOptions {
  /** 是否在 onApplicationReady 后自动启动，默认 true。 */
  readonly autoStart?: boolean;
  /** Cron 默认时区，IANA 名称，默认 "UTC"。 */
  readonly timezone?: string;
  /** 默认重叠策略，默认 "skip"。 */
  readonly overlap?: OverlapPolicy;
  /** allow 模式默认并发上限，默认 1。 */
  readonly maxConcurrent?: number;
  /** 默认单次执行超时，毫秒；默认不限制。 */
  readonly timeout?: number;
  /** Timer/Cron 句柄是否 ref，默认 true；false 时 unref，允许进程自然退出。 */
  readonly keepAlive?: boolean;
  /** 最大注册条目数，默认 10_000。 */
  readonly maxSchedules?: number;
  /** 包含调度方法的 Provider；未列出的 Provider 不会被调度。 */
  readonly schedules?: readonly ScheduledProvider[];
  /** 仅用于未被应用其他位置导入的模块，避免模块不在依赖图中。 */
  readonly imports?: readonly ModuleDefinition[];
  /** 覆盖 Core 注入的 Logger。 */
  readonly logger?: Logger;
  /** 失败/超时的可选钩子；不改变执行结果，不阻塞并发槽位释放。 */
  readonly onError?: (context: ScheduleFailureContext) => void | Promise<void>;
  readonly shutdown?: ScheduleShutdownOptions;
}

export class ScheduleModule {
  static forRoot(options?: ScheduleModuleOptions): DynamicModule;
}
```

默认值：

| 配置 | 默认值 | 说明 |
|---|---:|---|
| `autoStart` | `true` | 在调度器 bootstrap 阶段装载 |
| `timezone` | `"UTC"` | 显式传给 `Bun.cron`，不跟随部署环境 `TZ` |
| `overlap` | `"skip"` | 同一任务不重叠 |
| `maxConcurrent` | `1` | `allow` 下也只有显式调大才并发 |
| `timeout` | 不限制 | 只在配置时创建超时 Timer |
| `keepAlive` | `true` | 生产常驻进程默认保持事件循环 |
| `maxSchedules` | `10_000` | 防止动态注册无界增长 |
| `shutdown.timeout` | `10_000` | 应小于 Core `closeTimeout` |
| `shutdown.abortRunning` | `true` | 通过 AbortSignal 协作式取消 |

### 5.8 错误类型

```ts
export class ScheduleError extends Error {}
export class ScheduleConfigurationError extends ScheduleError {}
export class ScheduleDefinitionError extends ScheduleError {}
export class DuplicateScheduleError extends ScheduleError {}
export class ScheduleLimitError extends ScheduleError {}
export class ScheduleNotFoundError extends ScheduleError {}
export class ScheduleFinishedError extends ScheduleError {}
export class ScheduleStoppedError extends ScheduleError {}
export class ScheduleTimeoutError extends ScheduleError {}
```

使用场景：

- 配置类型/范围错误：`ScheduleConfigurationError`。
- Cron 语法、时区、延迟、ID、Provider 无调度方法：`ScheduleDefinitionError`。
- 注册 ID 冲突：`DuplicateScheduleError`。
- 超过 `maxSchedules`：`ScheduleLimitError`。
- 无此 ID 的 trigger：`ScheduleNotFoundError`。
- 对已完成/失败的 Once 再 trigger：`ScheduleFinishedError`。
- 调度器停止后 add/trigger/start：`ScheduleStoppedError`。
- 超时：作为 AbortSignal 的 reason 与统计错误出现；不作为 run() 的 reject。

错误消息必须包含 ID、类型和可操作的处理建议；不要在日志中记录任务参数、令牌或完整业务对象。

---

## 6. 调度语义

### 6.1 Cron

- 使用 `Bun.cron`，支持 5 字段：`minute hour day-of-month month day-of-week`。
- 支持 7 个命名表达式：`@yearly`、`@annually`、`@monthly`、`@weekly`、`@daily`、`@midnight`、`@hourly`。
- 拒绝 6 字段（秒级）；秒级/亚分钟任务使用 `@Interval`。
- 注册阶段使用 `Bun.cron.parse(expression, now, { tz })` 校验：
  - 解析抛错 → `ScheduleDefinitionError`；
  - 返回 `null`（例如 2 月 30 日，8 年内无匹配）→ `ScheduleDefinitionError`。
- 默认时区为 `"UTC"`。模块级 `timezone` 可覆盖，单条 `@Cron` 的 `timezone` 优先。
- 每次调用 `Bun.cron` 和 `Bun.cron.parse` 都显式传入 `tz`，不依赖 Bun 的本地时区默认值。
- 时区必须是有效 IANA 名称；Bun 版本不支持 `tz` 或解析异常时在启动期失败，不静默按 UTC 执行。
- 引擎回调不返回执行 Promise：重叠、并发、超时、错误全部由 Scheduler 自己控制，避免依赖 `Bun.cron` 对回调 Promise 的排程语义。
- 长任务不会让 Bun 内部暂停排程；后续 tick 仍会在计划时间到来，由 Scheduler 按 overlap 策略跳过。
- `nextRunAt` 通过 `Bun.cron.parse` 计算，属于 best-effort 观测值；事件循环繁忙或系统休眠时实际触发可能延后。
- DST（夏令时）边界遵循 Bun.cron 的语义（Bun 1.4.4 文档约定：春季跳过的时间向前平移；秋季重复的小时，固定时刻通常只触发一次，通配符时间可能触发两次），必须有真实运行时测试覆盖。
- 不补偿错过的 Cron 触发。

### 6.2 Interval

- `milliseconds` 必须是正整数，`1 ≤ ms ≤ 2_147_483_647`。
- 使用固定周期语义：从装载时刻开始，每 `ms` 触发一次；不是在任务完成后再等待 `ms`。
- 使用 `setInterval`，实际触发受事件循环、CPU、系统休眠影响；不保证精确毫秒。
- 事件循环延迟或休眠期间错过的 tick 不补发，不排队。
- 任务执行时间超过 interval 时，由 overlap 策略决定跳过或并发。
- `scheduledAt` 使用实际 tick 回调时间；`nextRunAt` 为本次 tick 时间加 interval，反映真实漂移。
- 暂停后恢复会重新开始一个完整周期，不补偿暂停期间的时间。
- 上限校验必须避免超长延迟被 Bun/JS 钳制为 1ms 造成热循环。

### 6.3 Once

- `delay` 必须是整数，`0 ≤ delay ≤ 2_147_483_647`。
- 延迟从“装载时刻”开始计算，而不是 Provider 构造时：
  - 自动启动：调度器 bootstrap 时装载；
  - `autoStart: false`：用户调用 `scheduler.start()` 时装载；
  - 运行期 `add`：`add` 时装载；
  - 暂停后恢复：从 `resume()` 时重新计算完整 delay。
- `Once(0)` 使用异步 Timer，不在模块扫描/注册过程中同步执行。
- Once 只自动执行一次：
  - 成功 → `completed`，释放任务引用；
  - 失败或超时 → `failed`，不自动重试；
  - 超时后底层 Promise 可能仍未落定：状态立即进入终态 `failed`，任务引用在底层落定后释放，期间仍计入 `stats.activeRuns`；
  - 终态条目保留用于查看统计，需 `remove()` 回收；不能 `resume()`。
- 手动 `trigger()` 对已完成/失败的 Once 抛 `ScheduleFinishedError`；如需再次执行，应重新 `add()`。
- 对尚未执行的 Once 手动 `trigger()` 会消耗这次一次性执行并取消自动 Timer；它不会额外执行两次。
- 应用关闭前未触发的 Once 被取消，重启后不补偿。

### 6.4 ID、默认名与来源

- 装饰器任务默认 ID：`${ProviderName}.${methodName}`。
  - `ProviderName` 取 Provider Token 的可读名称：类名、字符串 Token 本身或 Symbol 的 description。
  - 生产环境如果类名可能被压缩/minify 改变，建议显式 `id`。
- 动态任务必须显式 `id`。
- 同一 ID 只能注册一次；冲突抛 `DuplicateScheduleError`，不静默覆盖。
- 第一版不提供 `replace()`；先 `remove()` 再 `add()`，并明确这是两个步骤。
- `ScheduleSource` 记录来源：
  - 装饰器：`{ type: "decorator", module, provider, method }`；
  - 动态：`{ type: "dynamic" }`。

### 6.5 时区与 DST

- 默认使用 UTC，避免服务器/容器 `TZ` 改变任务时间。
- `timezone` 只对 Cron 有意义；Interval/Once 是相对延迟，不使用日历时区。
- 必须同时通过 `Intl.DateTimeFormat` 的 IANA 名称校验与 `Bun.cron.parse` 的解析；任一失败都在注册阶段报错。
- 运行时不支持 `tz` 的能力探测：
  - 使用固定日期分别按 `UTC` 和 `Asia/Kolkata` 解析同一表达式，比较结果；
  - 若结果相同或抛错，视为不支持非 UTC 时区；
  - 探测结果缓存；非 UTC 时区被请求时直接启动失败。
- 依赖 Bun 的 DST 规则；文档和测试必须明确覆盖，不自行实现第二套日历算法。
- `nextRunAt` 是墙上时间戳，耗时统计使用单调时钟，避免系统时间回拨产生负耗时。

### 6.6 状态机

```text
add / 自动发现
      │
      ▼
 registered ──start──▶ scheduled ──pause──▶ paused
      │                  │  ▲                 │
      │                  │  └──────resume─────┘
      │                  │
      │                  ├─ once success ─▶ completed
      │                  ├─ once failure ─▶ failed
      │                  └─ stop ─────────▶ stopped
      │
      └─ stop ─────────────────────────────▶ stopped
```

补充：

- `paused` 条目仍可手动 `trigger()`，但不会自动触发。
- `scheduled` 的周期任务在运行中仍保持 `scheduled`，用 `stats.activeRuns` 表示实际执行数。
- `stop` 后条目变为 `stopped`（Once 的 `completed` / `failed` 终态保留）；`start` 不会从 `stopped` 恢复（需要新应用实例）。
- `remove` 直接删除条目；执行中的实例默认继续，其完成事件仍可观测，但不再更新已删除快照。

---

## 7. 执行控制

### 7.1 单次执行流程

```text
Engine tick / manual trigger
        │
        ▼
检查 Scheduler 状态
        │
        ▼
检查条目状态 / generation
        │
        ▼
检查 overlap / maxConcurrent
        │
        ├─ 达上限 → skipped + 统计 + 事件
        │
        ▼
创建 runId、AbortController、超时计时器
        │
        ▼
调用任务（同步 throw 与 Promise reject 都捕获）
        │
        ├─ 超时 → abort + timed-out 结果 + 保留槽位
        │
        ▼
底层 Promise 落定 → 释放槽位 → 更新统计/事件
```

要求：

- 每次执行必须创建独立 `AbortController`。
- 同步 throw、异步 reject、非 Error 值都要被归一化处理。
- 任务错误不得逃逸为未处理的 Promise rejection，也不得终止后续调度。
- 每个 Timer、timeout、AbortController、事件负载都在完成、取消、关闭时清理。
- 先计算本次执行是否被跳过，再创建任何 Timer/Promise 包装；跳过不创建执行实例。
- 每次装载/暂停/删除递增内部 `generation`；旧引擎回调即使晚到，也必须因 generation 不匹配而被忽略。

### 7.2 Overlap: skip（默认）

- 当 `stats.activeRuns > 0` 时跳过本次触发。
- 不排队、不补执行被跳过的 tick。
- `skipped` 计数加一，`stats.nextRunAt` 继续按计划推进。
- 产生 `schedule.skipped` 事件和 warn 日志（包含 ID、原因、当前运行时长）。
- 一次执行真正落定后，后续 tick 可以再次执行。
- 重要：超时的执行在底层 Promise 落定前仍占用并发槽位，防止“超时后任务还在跑，却又启动第二份”。

### 7.3 Overlap: allow 与 maxConcurrent

- `overlap: "allow"` 允许同一任务并发，但必须受 `maxConcurrent` 限制。
- `maxConcurrent` 必须是正整数：
  - `skip` 模式下有效值固定为 1；模块级默认值不会让 skip 条目变成并发，显式给该条目配置大于 1 才报配置错误。
  - `allow` 模式下默认取模块配置（模块默认 1）；要真正并发必须显式设为大于 1（建议在文档中提示）。
- 当活动执行数达到上限时，本次触发按 skip 处理，`skipReason: "max-concurrency"`，不排队。
- 不得无界创建 Promise；不得为了一次触发建立无界积压队列。
- 活动执行必须用 `Map<runId, ActiveRun>` 或等价集合记录，而不是布尔值；`activeRuns` 是计数，允许同一任务同时存在多个实例。

### 7.4 Timeout 与 AbortSignal

`timeout` 只限制 Scheduler 的逻辑等待时间，不承诺底层工作已被终止。

执行规则：

1. 创建 `AbortController` 和超时 Timer。
2. 正常落定：清理 Timer，记录成功/失败。
3. 超时：
   - 调用 `abort(new ScheduleTimeoutError(...))`；
   - 立即计入 `timedOut`，写入 `lastError`，发出 `schedule.timedOut` 事件；
   - 手动触发的调用方立即得到 `status: "timed-out"` 的结构化结果；
   - **不立即释放并发槽位**：`stats.activeRuns` 保持，直到底层 Promise 真正落定。
4. 底层 Promise 在超时后落定：
   - 只释放槽位、清理引用，记录 debug 日志；
   - 不再改变已确定的 timed-out 结果，不重复计入成功/失败。

这意味着：

- 对于 `skip`，超时后不会启动第二份仍在执行的工作。
- 对于 `allow`，超时的僵尸执行仍占用一个并发名额。
- 如果任务永久忽略 AbortSignal，活动槽位会永久占用；关闭时只能等待到上限并记录未完成，不能假装它被终止。
- 任务必须监听 `signal` 并在安全点退出；文档不得声称可以强制终止 Promise 或 CPU 计算。

关闭/暂停/移除导致的 abort 使用标准 `DOMException("AbortError")` 作为 `signal.reason`；任务可用 `signal.reason instanceof ScheduleTimeoutError` 区分超时与生命周期取消。

Once 超时后在逻辑上立即进入 `failed` 终态；其底层 Promise 若仍未落定，继续占用 `activeRuns`，落定后才释放任务引用。周期任务超时后仍保持 `scheduled`，等待后续 tick。

### 7.5 错误处理与隔离

- 调度器内部统一捕获任务异常：
  - 成功：`succeeded++`，清理 `lastError`；
  - 失败：`failed++`，记录 `lastError`，记录 error 日志；
  - 超时：`timedOut++`，按 7.4 处理。
- 失败不自动重试；重试交给 Queue 或业务自身。
- 单个任务失败不影响其他任务，也不终止调度器。
- `onError` 钩子在失败/超时时调用：
  - 不等待其 Promise，不阻塞槽位释放和手动触发结果；
  - 抛错或 reject 只记录日志，不影响调度器；
  - 适用于把失败上报到外部告警系统，但不应当把重逻辑放在这里。
- 事件监听器抛错必须被捕获，不能改变任务结果；异步事件监听器应自行捕获 rejection（Core EventBus 的 `emit` 不等待异步监听器）。
- Logger 抛错由 Core 隔离；Schedule 仍应在调用点使用 try/catch 兜底，避免自定义 Logger 破坏调度。

### 7.6 手动触发

- `trigger(id)` 立即请求执行一次，不修改 Cron/Interval/Once 的下次计划。
- 与自动触发使用完全相同的 overlap、maxConcurrent、timeout 和错误处理。
- 被跳过时返回 `skipped` 结果，不抛错。
- 任务失败时返回 `failed` 结果，不 reject；确保调用方不会漏掉错误。
- 已完成/失败的 Once 抛 `ScheduleFinishedError`。
- Scheduler stopping/stopped 时抛 `ScheduleStoppedError`。
- 暂停/禁用的条目允许手动触发，作为显式的运维覆盖；不会因此自动恢复。

### 7.7 暂停、恢复与移除

暂停：

- 取消未来触发，保留定义与统计。
- 默认不中止已经开始的实例；`{ abortRunning: true }` 时 abort。
- 状态变为 `paused`，即使仍有活动实例，`stats.activeRuns` 会如实显示。

恢复：

- Cron：按当前时间重新计算下一次触发，不补暂停期间的触发。
- Interval：从恢复时刻重新开始完整周期。
- Once：未触发的任务重新等待完整 delay；已完成/失败返回 `false`。
- 对 Scheduler 未启动的条目，`resume()` 只设置“期望装载”状态，`start()` 时生效。
- 对 Scheduler stopped 状态返回 `false`。

移除：

- 取消未来触发，删除条目并释放任务引用。
- 默认不中止运行中的实例；`{ abortRunning: true }` 时 abort。
- 未知 ID 返回 `false`；重复移除幂等。
- 活动实例在移除后仍会完成并触发完成事件，但不会再更新条目快照。

---

## 8. 发现与注册

### 8.1 为什么必须显式注册

dunx 依赖框架层扫描应用依赖图，发现所有被标记的 Provider/Controller。Sunx Core 当前没有“枚举全部 Provider 实例”的公共 API，也不计划为调度器增加这种全局扫描：

- 扫描所有 Provider 会破坏模块可见性，迫使 lazy Provider 提前创建；
- 第三方库或被导入模块中的装饰方法可能被误执行；
- 需要扩展 Core 的元数据/扫描协议，形成第二套发现机制；
- 启动顺序和解析作用域会变得不可预测。

因此采用与 HTTP 模块一致的方式：

```ts
ScheduleModule.forRoot({
  schedules: [
    { provider: ReportService, module: ReportModule },
    { provider: CleanupService, module: CleanupModule },
  ],
});
```

每个条目声明：

- `provider`：Provider Token（类、字符串或 Symbol）；
- `module`：该 Provider 所属的模块定义对象（动态模块必须传应用中实际使用的对象，而不是基础定义）。

规则：

- Provider 可以是模块私有 Provider；`ModuleRef.resolve` 能访问私有声明，不需要导出。
- 列出的模块必须已经或通过 `ScheduleModuleOptions.imports` 进入应用依赖图；否则 `ModuleRegistry.module()` 会报 `ModuleDefinitionError`，应包装成可操作的 `ScheduleConfigurationError`。
- 只支持 Singleton Provider。Scoped Provider 在计时器回调中没有请求作用域，第一版不伪造作用域；解析失败时给出明确错误。
- Transient Provider 无法从公共 API 可靠检测；文档明确要求使用 Singleton。若用户传入 Transient，可能只会解析出首次实例并长期复用，属于配置错误。
- 列出的 Provider 会在启动时被强制解析（即使标记为 lazy），因为调度方法必须在启动时发现并校验。显式列出即代表接受这一行为。

### 8.2 元数据与原型链发现

- 装饰器把元数据写入 `WeakMap<Function, ScheduleMetadata>`，与 `@sunxjs/http` 保持相同的轻量方式。
- 发现过程从 Provider 实例的原型链开始，逐层读取自有方法：
  - 子类覆盖的同名方法优先；
  - 如果子类覆盖了父类方法但没有声明调度，父类标记不生效；
  - 未被覆盖的父类调度方法可以被子类继承；
  - 不处理 Symbol 方法、私有方法和静态方法。
- 每个方法只允许一个调度声明；重复装饰立即报错。
- 默认 ID 使用 Provider Token 名 + 方法名；同一类被两个模块以不同 Token 注册时，默认 ID 可能不同，建议显式 ID。
- Provider 解析结果必须是对象，且至少有一个可调用的调度方法；否则启动失败。
- 任务调用形式为 `instance[method](context)`，保留 `this` 绑定。
- 方法可以是同步或异步；返回值忽略。

### 8.3 注册校验顺序

启动期按以下顺序执行，全部通过后才创建任何 Timer：

1. 校验模块配置与默认值。
2. 解析所有 `schedules` 条目对应的 Provider。
3. 从原型链发现调度方法，生成规范化定义。
4. 合并默认时区、overlap、maxConcurrent、timeout、enabled。
5. 校验 Cron 表达式、时区、Interval/Once 延迟、ID、并发配置。
6. 检查 ID 冲突、`maxSchedules` 上限。
7. 根据 `autoStart` 与每条 `enabled` 决定是否装载。
8. 装载失败时取消本次已创建的所有 Timer，再抛出错误。

任何一步失败都应让应用启动失败，避免“任务静默缺失”。

### 8.4 动态任务

```ts
const scheduler = app.get(Scheduler);

const snapshot = scheduler.add(
  {
    id: "tenant-7.cleanup",
    kind: "interval",
    milliseconds: 60_000,
    overlap: "skip",
    timeout: 30_000,
    description: "清理租户临时数据",
  },
  async ({ signal }) => {
    await tenantService.cleanup({ signal });
  },
);
```

- `add` 需要显式 ID，校验规则与装饰器任务一致。
- Scheduler 尚未启动时只登记；启动后按 `enabled` 装载。
- Scheduler 已启动时立即校验并装载；失败回滚。
- Scheduler stopping/stopped 时抛 `ScheduleStoppedError`。
- 动态任务函数由调用方提供。需要 DI 时，在闭包中引用已注入的 Service；Scheduler 不会为动态任务解析 Provider。
- Once 动态任务完成后释放任务引用，条目保留，需 `remove` 回收。
- 受 `maxSchedules` 限制，防止无界增长。

---

## 9. 生命周期集成

### 9.1 Core 生命周期顺序

当前 Core：

```text
init()
  ├─ 编译依赖图
  ├─ 创建 eager Singleton
  └─ onModuleInit（依赖优先）

start()
  ├─ onApplicationBootstrap（依赖/创建顺序）
  └─ onApplicationReady（全部 bootstrap 成功后）

stop() / close()
  ├─ onApplicationShutdown（逆创建顺序）
  ├─ 释放 Scope
  ├─ onModuleDestroy（逆序）
  └─ dispose（逆创建顺序）
```

### 9.2 启动顺序

```text
Application start
  │
  ├─ Scheduler.onApplicationBootstrap()
  │    ├─ 发现/校验所有显式列出的 Provider（幂等）
  │    └─ 注册条目（不执行任务）
  │
  ├─ Scheduler.onApplicationReady()
  │    └─ autoStart ? start() : 等待手动 start()
  │
  └─ Application 进入 running
```

要求：

- 发现与校验发生在 `onApplicationBootstrap`，自动启动发生在 `onApplicationReady`；不在装饰器调用时、不在类构造时。
- 装载后任务只能通过异步 Timer 触发；Once(0) 也不得同步执行。
- `start()` 幂等；重复调用不重复创建 Timer。
- 应用启动失败时，Scheduler 已创建的资源必须由 `dispose()` 清理。
- 不建议在 Provider 构造函数中调用 `Scheduler.start()`。

**启动顺序重要说明：**

- Core 先执行所有 `onApplicationBootstrap`，再按创建顺序执行 `onApplicationReady`，因此调度触发不会早于任何业务 bootstrap 钩子。
- 推荐在根模块中把 `scheduleModule` 放在被调度模块之后导入，使发现/校验顺序更直观；自动启动本身不再依赖该顺序。
- 需要完全手动控制启动时机时使用 `autoStart: false`，在 `await app.start()` 之后调用 `scheduler.start()`。
- 需要注入 `Scheduler` 的业务模块必须导入同一个 `ScheduleModule.forRoot()` 返回对象；避免把这类业务模块放进 `ScheduleModuleOptions.imports`，否则可能形成模块循环。
- `ScheduleModule.forRoot()` 每个应用只应调用一次；多次调用会创建多个 Scheduler 和多个注册表。

### 9.3 关闭顺序

```text
Application stop/close
  │
  ├─ Scheduler.onApplicationShutdown()
  │    ├─ state = stopping，拒绝新的 add/trigger/resume/start
  │    ├─ 取消所有未来触发（Cron/Interval/Once）
  │    ├─ abortRunning ? 向活动执行发出 abort : 仅等待
  │    ├─ 等待活动执行落定，直到 shutdown.timeout
  │    ├─ 超时仍有未落定执行 → warn 日志（记录 ID/runId）
  │    └─ 释放 Timer、AbortController；已完成执行的 handler 引用立即释放，
  │       未落定执行在底层 Promise settle 后释放
  │
  └─ Scheduler.dispose()
       └─ 幂等清理剩余资源；不等待
```

要求：

- `onApplicationShutdown` 只负责优雅停止，最多等待配置的 `shutdown.timeout`，不得让忽略 AbortSignal 的任务无限阻塞关闭。
- 超时后只记录未完成的任务，不宣称它们已终止。
- `dispose()` 必须可重复调用；覆盖启动中途失败、`app.stop()` 后 `app.close()`、直接 `close()` 等路径。
- 关闭顺序依赖 Core 的逆创建顺序。把 ScheduleModule 放在根模块靠后导入，可让 Scheduler 在业务 Provider 关闭前先停止触发并排空。
- Scheduler 不关闭用户注入的数据库连接或其他共享资源。

### 9.4 模块接线

```ts
const SCHEDULE_OPTIONS = createToken<ScheduleModuleOptions>("sunx:schedule:options");
const SCHEDULE_BASE_MODULE = defineModule({ name: "ScheduleModule" });

export class ScheduleModule {
  static forRoot(options: ScheduleModuleOptions = {}): DynamicModule {
    return {
      module: SCHEDULE_BASE_MODULE,
      imports: [...(options.imports ?? [])],
      providers: [
        { provide: SCHEDULE_OPTIONS, useValue: options },
        {
          provide: Scheduler,
          inject: [SCHEDULE_OPTIONS, MODULES, LOGGER, EVENT_BUS],
          useFactory: (
            config: ScheduleModuleOptions,
            modules: ModuleRegistry,
            logger: Logger,
            events: EventBus,
          ) => new Scheduler(
            { ...config, logger: config.logger ?? logger },
            modules,
            events,
          ),
        },
      ],
      exports: [Scheduler],
    };
  }
}
```

- Scheduler 通过 `MODULES` 获取目标模块的 `ModuleRef`。
- 通过内建 `LOGGER` 记录日志；通过内建 `EVENT_BUS` 发布事件；不新增日志/事件基础设施。
- `Scheduler` 构造函数视为内部 API；用户通过 `ScheduleModule` 获取。
- `ScheduleModuleOptions` 不导出为可注入 Token；用户只通过 `forRoot` 配置。

---

## 10. 配置校验

| 配置 | 校验规则 | 失败时机 |
|---|---|---|
| `autoStart` | boolean | `forRoot` |
| `timezone` | 有效 IANA；非 UTC 需运行时支持 `tz` | `forRoot` / 启动 |
| `overlap` | `"skip"` / `"allow"` | `forRoot` |
| `maxConcurrent` | 正整数；skip 条目有效值为 1，仅显式大于 1 时报错 | `forRoot` / 注册 |
| `timeout` | 正整数，≤ 2^31-1 | `forRoot` / 注册 |
| `keepAlive` | boolean | `forRoot` |
| `maxSchedules` | 正整数 | `forRoot` |
| `shutdown.timeout` | 正整数，≤ 2^31-1 | `forRoot` |
| `shutdown.abortRunning` | boolean | `forRoot` |
| `schedules` | 数组；每项有有效 token 和 module | `forRoot` / 启动 |
| `imports` | 模块定义数组 | `forRoot` |
| `onError` | 函数 | `forRoot` |
| Cron 表达式 | Bun 可解析且存在下一次触发 | 启动注册 |
| Interval 毫秒 | 1 ≤ n ≤ 2^31-1 的整数 | 装饰阶段/注册 |
| Once 延迟 | 0 ≤ n ≤ 2^31-1 的整数 | 装饰阶段/注册 |
| ID | 非空、≤ 256、无控制字符、无重复 | 装饰/注册/动态 add |

其他约定：

- 某条 `skip` 任务显式配置 `maxConcurrent > 1` 时不要静默忽略，直接报 `ScheduleConfigurationError`；模块级默认值不参与 skip 的有效并发计算。
- `shutdown.timeout` 应小于 `ApplicationOptions.closeTimeout`；文档给出建议值，不做跨模块强制校验。
- 配置校验失败必须回滚已经创建的 Timer，不允许半启动状态。
- 模块 `enabled` 开关不单独提供；用 `autoStart: false` 控制装载时机，用单条 `enabled: false` 控制单任务初始状态，避免两个含义重叠的开关。

---

## 11. 可观测性

### 11.1 日志

使用注入的 `Logger`，建议 `logger.child({ module: "schedule" })`。

至少记录：

- 调度器启动/停止/停止排空超时。
- 任务注册成功/失败（含来源）。
- 任务开始、成功、失败、超时、跳过。
- 暂停、恢复、移除。
- 配置校验和发现失败。
- 关闭时仍未落定的执行。

字段建议：

```text
schedule.id
schedule.kind
schedule.source.type
schedule.source.module
schedule.source.provider
schedule.source.method
schedule.run_id
schedule.scheduled_at
schedule.started_at
schedule.duration_ms
schedule.status
schedule.skip_reason
schedule.timeout_ms
```

不要记录任务参数、用户隐私、访问令牌、完整业务对象或数据库 SQL。

### 11.2 事件

通过 Core `EVENT_BUS` 发布以下进程内事件（负载冻结）：

| 事件 | 负载 |
|---|---|
| `schedule.registered` | `{ id, kind, source }` |
| `schedule.started` | `{ id, runId, kind, scheduledAt, startedAt }` |
| `schedule.succeeded` | `{ id, runId, durationMs }` |
| `schedule.failed` | `{ id, runId, durationMs, error }` |
| `schedule.timedOut` | `{ id, runId, timeout }` |
| `schedule.skipped` | `{ id, runId, reason }` |
| `schedule.paused` | `{ id }` |
| `schedule.resumed` | `{ id }` |
| `schedule.removed` | `{ id }` |
| `scheduler.started` | `{}` |
| `scheduler.stopping` | `{}` |
| `scheduler.stopped` | `{ unfinished: readonly string[] }` |

约束：

- 事件发布使用同步 `emit`，必须用 try/catch 隔离监听器抛错。
- 异步监听器的 rejection 由监听器自己处理；EventBus 不会等待或捕获。
- 监听器不能改变任务执行结果。
- 事件不持久化、不跨进程、不重试。
- 负载不得包含任务参数、运行结果值、访问令牌或完整业务数据。

### 11.3 统计与诊断

- `Scheduler.get()` / `list()` 提供每个任务的只读快照。
- `stats.activeRuns` 是准确的物理活动数，包含已经超时但仍未落定的执行。
- `stats.nextRunAt` 是观测值，不保证精确。
- 后续可提供 Metrics Adapter（P2），建议指标：
  - `schedule_runs_total{kind,status}`
  - `schedule_run_duration_ms{kind}`
  - `schedule_skipped_total{reason}`
  - `schedule_active_runs`
  - `schedule_registered_total{kind}`
- 任务 ID 可能高基数，不应直接把租户 ID/用户 ID 作为 Metrics label；按 kind/status 汇总，详情放日志/快照。
- 第一版不内置 Prometheus/OTel 依赖。

---

## 12. 可靠性与时间边界

必须明确写入 README：

1. **不保证准点。** Cron/Interval 受事件循环、CPU、系统休眠、容器调度影响，是 best-effort 调度。
2. **不补偿错过的执行。** 进程停止、重启、系统休眠期间错过的触发不会补发。
3. **不保证 exactly-once。** 人工触发、多副本、进程崩溃、业务重试都可能导致重复执行；任务必须自行幂等。
4. **多副本重复执行。** 每个实例都有自己的 Scheduler，都会执行所有任务。Schedule 不做跨实例互斥。
5. **不持久化。** 任务定义、统计、错误、下一次运行时间都在内存中，重启即丢失。
6. **不自动重试。** 失败只记录并通知，不重试、不指数退避、不进死信。
7. **AbortSignal 是协作式的。** 无法强制终止忽略 signal 的 Promise 或同步 CPU 工作。
8. **Once 可能丢失。** 关闭前未触发、重启、部署都会使一次性任务消失；关键启动任务应由业务提供幂等补偿或交给 Queue。
9. **关闭排空有上限。** 超过上限后进程可能带着未完成执行退出，任务代码可能被运行时直接终止。
10. **系统时钟变化。** Cron 依赖墙上时钟和时区；Interval/耗时统计尽量使用单调时钟。系统时间调整可能使下一次 Cron 提前或延后。

若需要可靠触发、持久化、重试、跨实例单次执行：

- 将触发转换为 `@sunxjs/queue` 的 Job；
- 由 Queue 提供持久化、重试、去重和 Worker；
- 不要让 Schedule 逐渐演变成内存任务平台。

---

## 13. 测试策略

测试不能只验证“等待几秒后执行了”。必须注入 Clock / Engine，保证快速、确定、无随机性。

### 13.1 单元测试

**配置与定义**

- 合法/非法 Cron；6 字段拒绝；命名表达式；时区非法；无未来触发。
- Interval 为 0、负数、小数、NaN、Infinity、超过 2^31-1。
- Once 为负数、小数、NaN、超过上限；Once(0) 异步。
- timeout 非法；maxConcurrent 非法；skip + maxConcurrent > 1 报错。
- ID 为空/超长/控制字符/重复；maxSchedules 超限。

**装饰器与发现**

- 三个装饰器写入正确元数据，不创建 Timer。
- 默认 ID、显式 ID、来源信息。
- 方法名 Symbol/私有方法/静态方法被拒绝。
- 同一方法重复装饰报错。
- 原型链继承、子类覆盖、未覆盖继承。
- Provider 无调度方法、非对象、Scoped、模块不在图中。
- 同一 Provider 被多个条目列出导致重复 ID。

**触发行为**

- Cron/Interval/Once 按预期触发（Fake Engine）。
- disabled 不自动触发；resume 后触发。
- pause 后不再触发；resume 恢复。
- remove 后不再触发；幂等 cancel。
- trigger 不改变后续计划。
- Once 完成后不能再次自动触发或 trigger；失败进入 failed、不重试。
- 旧 generation 的晚到回调被忽略。

**并发**

- skip 跳过重叠触发，`skipped` 增加。
- allow 在 maxConcurrent 内并发，超过则跳过。
- 活动执行集合正确记录多个并发实例。
- 第一个实例结束不会让 `activeRuns` 归零（若仍有其他实例）。
- 任务完成后释放槽位。
- 超时后不释放槽位，直到底层 Promise 落定。
- 无界 Promise 不产生。

**错误与取消**

- 同步 throw / 异步 reject / 非 Error 值都被捕获，无未处理 rejection。
- timeout 发出 AbortSignal，任务可响应。
- 忽略 abort 的任务不会被错误地宣称已终止。
- onError 抛错不影响调度器。
- EventBus 监听器同步抛错被隔离。
- Logger 抛错被隔离。

**生命周期**

- start 幂等。
- stop 幂等，停止后拒绝 add/trigger/start。
- stop 先取消未来触发，再 abort/排空。
- shutdown.timeout 生效；未完成任务被记录。
- dispose 在启动失败和重复调用下清理资源。
- 应用关闭后没有 Timer 继续触发。
- Once(0) 不在扫描阶段同步执行。

### 13.2 Core 集成测试

- 显式 `schedules` 条目能从模块私有 Provider 解析。
- 动态模块对象、根模块导入顺序正确。
- 无 `schedules` 时模块可正常启动。
- 非法配置导致应用启动失败，且没有遗留 Timer。
- Provider 在 bootstrap 之前不可触发；推荐导入顺序生效。
- `autoStart: false` 时 bootstrap 只校验/注册，手动 `start()` 后触发。
- 应用 `stop()` / `close()` 时任务停止并排空。
- `Application.start()` 中途失败时 `dispose()` 清理已装载任务。

### 13.3 真实 Bun 运行时测试

- `Bun.cron` 的 5 字段、命名表达式、取消、重复取消。
- `tz` 对 UTC / Asia/Shanghai / America/New_York 的解析。
- DST 春季/秋季边界（使用 `Bun.cron.parse` 断言，不依赖等待）。
- Timer 上限校验。
- `unref()` 下进程退出行为（独立子进程测试，避免影响测试进程）。
- 不等待真实分钟边界；使用 Fake Engine 验证 orchestrator，运行时只验证 Bun 能力契约。

### 13.4 覆盖率与规范

- 行/函数覆盖率 ≥ 90%，与仓库现有包保持一致。
- `test/public-api.test.ts` 固定公共导出快照。
- 每个失败用例必须有明确断言：错误类型、是否产生 Timer、是否产生未处理 rejection。
- 不使用真实长时间 sleep；最长运行时测试应控制在可接受范围。
- 格式化、typecheck、test、build 全部通过后再算完成。

---

## 14. 实施阶段

### P0：核心调度能力

1. 建立 `types.ts`、`options.ts`、`errors.ts`。
2. 实现 `@Cron`、`@Interval`、`@Once`、`CronExpression` 和元数据。
3. 实现 `discovery.ts`：显式 Provider、原型链、默认 ID、校验。
4. 实现内部 `Engine` 接口与 Bun 实现：`Bun.cron`、`setInterval`、`setTimeout`、`unref`、幂等 cancel、generation。
5. 实现 `Scheduler`：add/remove/get/list、发现注册、start、默认 skip、错误隔离。
6. 实现 `execution.ts`：runId、AbortController、同步/异步错误捕获、统计。
7. 实现 `ScheduleModule.forRoot()` 和 Core 生命周期接线。
8. 编写配置、发现、触发、错误隔离、生命周期测试。

### P1：生产运行控制

1. `trigger()` 结构化结果与 skipped 原因。
2. `pause()` / `resume()` 及 Once 边界。
3. `allow` + `maxConcurrent`，活动执行集合/计数。
4. `timeout` + AbortSignal + 超时槽位保留。
5. 可配置 `shutdown.timeout` / `abortRunning`，未完成执行记录。
6. 不可变快照、统计、来源信息。
7. EventBus 事件、onError 钩子。
8. 启动顺序、autoStart: false 严格门控文档与集成测试。
9. DST、时区、Timer 上限、Once 边界测试。

### P2：增强能力（按实际需求）

- `ScheduleModule.forRootAsync()`（若项目需要从 ConfigService 异步构造配置）。
- 可选的自定义 Engine / 指标适配器。
- 可选 per-run Scoped Provider 支持（需要明确的任务作用域 API，第一版不做）。
- 任务定义 `replace()` 或热更新（必须保证先校验新定义再替换）。
- Queue Scheduler 桥接示例。
- 更细的诊断工具。

P2 之前不得引入分布式锁、持久化执行表或重试引擎。

---

## 15. 第一版验收标准

- [ ] `@Cron`、`@Interval`、`@Once` 可用；装饰器只写元数据，不启动 Timer。
- [ ] 任务通过 Core 容器管理的 Singleton Provider 执行；不直接 `new` Provider。
- [ ] 支持显式稳定 ID，默认 `Provider.method`，重复 ID 启动失败。
- [ ] Cron 5 字段/命名表达式、时区、Interval/Once 延迟、timeout 在注册阶段校验。
- [ ] 默认 UTC、默认 skip、skip 下 maxConcurrent 必须为 1。
- [ ] allow 模式有明确 `maxConcurrent` 上限，不无界创建 Promise。
- [ ] `trigger()` 返回结构化结果，失败不 reject、不吞掉；skipped 有原因。
- [ ] timeout 发出 AbortSignal；超时不释放并发槽位，直到底层 Promise 落定；不宣称强制终止。
- [ ] 支持 pause/resume，Once 完成/失败边界明确。
- [ ] `get`/`list` 返回冻结快照，不暴露内部任务/句柄。
- [ ] 统计中的 `activeRuns` 在并发模式下准确，不使用布尔值。
- [ ] `add`/`remove`/`start`/`stop`/`dispose` 幂等；停止后拒绝新触发。
- [ ] 应用启动失败和关闭时清理所有 Timer、AbortController、handler 引用。
- [ ] shutdown 等待时间可配置，超时记录未完成执行，不无限阻塞。
- [ ] 任务异常不会产生未处理 Promise rejection，不影响其他任务。
- [ ] 事件监听器/onError/Logger 抛错不影响调度器。
- [ ] 测试使用 Fake Engine/Clock；覆盖重叠、并发、超时、关闭和 DST 边界。
- [ ] 文档明确单进程、非持久化、不补偿、不保证 exactly-once、多副本重复执行。
- [ ] 不引入 Redis、数据库、Queue 或第三方调度库作为核心依赖。

---

## 16. 关键决策与 dunx 对比

| 决策 | dunx | Sunx 设计 |
|---|---|---|
| 发现方式 | 扫描应用图中所有标记 Provider | 显式 `schedules: [{ provider, module }]` |
| Cron 精度 | 5 字段，分钟级 | 相同 |
| 默认时区 | UTC | 相同 |
| 命名表达式 | 7 个 | 相同 |
| 默认 overlap | skip | 相同 |
| 并发模式 | concurrent，无上限 | allow + `maxConcurrent`，默认 1 |
| 运行状态 | 布尔 `running` | `activeRuns` 计数/集合 |
| 对外状态 | 可变活 `ScheduleEntry` | 冻结 `ScheduleSnapshot` |
| trigger 失败 | resolve undefined，仅 lastError | 结构化 `ScheduleRunResult` |
| timeout/abort | 无 | timeout + AbortSignal + 槽位保留 |
| pause/resume | 无 | 支持 |
| 动态任务上限 | 无 | `maxSchedules` |
| Once 完成 | 条目保留，释放 handler | 相同，但状态明确为 completed/failed |
| 关闭 | 固定 5s + 25ms 轮询，仅日志 | 可配置超时 + abort + 未完成记录 + dispose |
| 运行上下文 | 无 | runId、scheduledAt、startedAt、signal、source |
| 可观测性 | 日志 + 基本字段 | 日志 + EventBus + 快照统计 + onError |
| Cron 引擎语义 | 依赖 Bun 回调 Promise 的排程行为 | 回调不返回执行 Promise，overlap 全部由 Scheduler 控制 |
| 测试时钟/引擎 | 无 | 内部可注入 Clock/Engine |
| 持久化/分布式 | 不做，交给 Queue | 相同 |
| 多副本 | 各自执行 | 相同 |

命名说明：

- 本设计使用 `Scheduler` 作为公共运行时类，而不是 dunx 的 `ScheduleRegistry`。原因是它同时承担发现、装载、执行控制、暂停恢复和生命周期，不只是“注册表”。
- 如果后续需要只读注册表视图，可基于 `Scheduler` 增加类型别名或只读接口，不需要复制状态。

---

## 17. AI Agent 实施约束

实现时必须遵守：

1. 先阅读 `@sunxjs/core` 的现有 Module、DI、Lifecycle、Logger、EventBus、ModuleRegistry API；不要凭空假设。
2. 不引入第二套 DI、元数据扫描或生命周期系统。
3. 不使用全局 Provider 自动扫描；按显式 `schedules` 条目注册。
4. 装饰器只写元数据，不启动 Timer、不执行任务。
5. 不得在任务执行路径中直接 `new` Provider；Provider 必须通过 `ModuleRef.resolve` 获得。
6. 不得让任务异常成为未处理的 Promise rejection。
7. 不得使用 `eval`、`Function` 或任意字符串代码执行。
8. 不得引入分布式锁、持久化任务表、Redis 或 Queue 作为核心依赖。
9. 所有 Timer、AbortController、事件订阅、handler 引用必须有清理路径。
10. 超时不得被描述为“已强制终止”；必须准确说明协作式取消边界。
11. 不对外暴露内部 Map、Set、Timer、AbortController、任务函数。
12. 所有公共 API、配置、错误语义必须有 TypeScript 类型、使用示例和测试。
13. 每个实施阶段先补测试，再实现功能；完成后运行 typecheck、test、test:coverage、build。
14. 新增依赖前说明必要性；优先使用 Bun 原生能力。
15. 不宣称 Schedule 具备分布式、持久化、可靠重试或 exactly-once 能力。
16. 若 Core 实际 API 与本文档不一致，先列出差异并提出最小调整，不得擅自大规模改造 Core。
17. 验证 Bun 版本能力：本设计以 Bun 1.4.4 为基线；装饰/注册前后不得依赖尚未验证的 API。

---

## 18. 参考资料

- dunx 调度指南：<https://dunx.win/guide/scheduling>
- dunx infra API 概览：<https://dunx.win/api/infra>
- `@dunx/infra@3.10.6` 包元数据：<https://unpkg.com/@dunx/infra@3.10.6/package.json>
- `@dunx/infra@3.10.6` 调度实现 bundle（分析源码）：<https://unpkg.com/@dunx/infra@3.10.6/dist/chunk-cfv0zxrd.js>
- Sunx Core 设计：`design/core.md`
- Sunx Cache 设计：`design/design-cache.md`
- Sunx Core README：`packages/core/README.md`
- Bun 1.4.4 本地 API 验证：`Bun.cron`、`Bun.cron.parse`、`CronJob.stop()`、`CronJob.unref()`、IANA `tz`
