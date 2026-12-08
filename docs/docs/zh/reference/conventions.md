# 错误码、事件与日志契约

Sunx 在全部 14 个包之间共享一套最小、稳定的跨包可观测性契约，目标是让业务代码、监控告警与第三方适配器**按机器可读字段编程**，而不是解析易变的英文错误消息；同时保持每个包高度独立，绝不把具体集成逻辑塞进 `@sunx/core`。

## 1. 错误码契约

### 核心规则

1. **稳定只读 `code`**：所有框架错误类都暴露只读 `code: string` 字段；`name` 保持精确类名，而 `message` 仅用于人类排障诊断，可能随版本改进而调整文案。
2. **永不重命名、永不复用**：错误码一经发布即永久锁定。新增错误语义只能申请新编号；已删除错误的编号永久保留不再分配。
3. **禁止匹配 `message`**：业务代码与错误处理中间件必须通过 `instanceof` 或 `error.code` 做分支判断。
4. **保留根因与聚合**：底层异常必须通过标准 `{ cause }` 挂接在 `error.cause`；多阶段并发/清理失败统一抛出标准 `AggregateError`。
5. **业务自定义错误自由扩展**：业务自身错误不受框架编号段限制，建议使用团队专属前缀（如 `ORD_1001`）；`HttpError` 允许通过 `options.code` 覆盖默认的 `SXH5000`。

### 全仓库错误码段登记表

以下 12 个包含运行时错误的包各自拥有互不重叠的千位编号段（`@sunx/transform` 与 `@sunx/observability` 不定义独立错误码段）：

| 包 | 前缀 | 预留范围 | 导出常量 | 错误基类 |
|---|---|---|---|---|
| `@sunx/logger` | `SXL` | `SXL1000`–`SXL1999` | `LOGGER_ERROR_CODES` | `LoggerError` |
| `@sunx/core` | `SWC` | `SWC2001`–`SWC2999` | `ERROR_CODES` | `AppError` |
| `@sunx/cache` | `SXC` | `SXC3000`–`SXC3999` | `CACHE_ERROR_CODES` | `CacheError` |
| `@sunx/schedule` | `SXS` | `SXS4000`–`SXS4999` | `SCHEDULE_ERROR_CODES` | `ScheduleError` |
| `@sunx/http` | `SXH` | `SXH5000`–`SXH5999` | `HTTP_ERROR_CODES` | `HttpError` / `HttpDefinitionError` |
| `@sunx/openapi` | `SXO` | `SXO6000`–`SXO6999` | `OPENAPI_ERROR_CODES` | `OpenApiError` |
| `@sunx/storage` | `SXT` | `SXT7000`–`SXT7999` | `STORAGE_ERROR_CODES` | `StorageError` |
| `@sunx/queue` | `SXQ` | `SXQ8000`–`SXQ8999` | `QUEUE_ERROR_CODES` | `QueueError` |
| `@sunx/email` | `SXE` | `SXE9000`–`SXE9999` | `EMAIL_ERROR_CODES` | `EmailError` |
| `@sunx/idempotency` | `SXI` | `SXI10000`–`SXI10999` | `IDEMPOTENCY_ERROR_CODES` | `IdempotencyError` |
| `@sunx/resilience` | `SXR` | `SXR11000`–`SXR11999` | `RESILIENCE_ERROR_CODES` | `ResilienceError` |
| `@sunx/rpc` | `SXP` | `SXP12000`–`SXP12999` | `RPC_ERROR_CODES` | `RpcError` |

### 各包已分配错误码一览

#### `@sunx/logger` (`LOGGER_ERROR_CODES`)

| 错误码 | 常量键 | 含义 |
|---|---|---|
| `SXL1000` | `Configuration` | 日志级别、路径、轮转或脱敏配置非法 |
| `SXL1001` | `Transport` | 传输器写入、刷盘、轮转或关闭故障 |
| `SXL1002` | `Closed` | 对已关闭传输器执行受限操作 |

#### `@sunx/core` (`ERROR_CODES`)

| 错误码 | 常量键 | 含义 |
|---|---|---|
| `SWC2001` | `ProviderNotFound` | 当前模块可见范围内找不到目标 Provider |
| `SWC2002` | `ProviderRegistration` | Provider 定义非法或重复注册 |
| `SWC2003` | `ModuleDefinition` | 模块定义或导出声明非法 |
| `SWC2004` | `ModuleCircularDependency` | 模块 `imports` 存在循环依赖 |
| `SWC2005` | `CircularDependency` | Provider 依赖图存在循环依赖 |
| `SWC2006` | `DependencyMetadata` | Transform 构造元数据缺失、版本不兼容或包含 `unresolved` 参数 |
| `SWC2007` | `ProviderNotExported` | Provider 存在但未被所属模块导出 |
| `SWC2008` | `ApplicationState` | 非法的应用状态机转换 |
| `SWC2009` | `Lifecycle` | 生命周期钩子或 `onReady` 回调执行失败 |
| `SWC2010` | `ApplicationStartup` | 应用 `init` / `start` 阶段的未分类失败包装 |
| `SWC2011` | `ProviderCreation` | Provider 构造或工厂执行失败 |
| `SWC2012` | `ScopeViolation` | 作用域违规（如 Singleton 捕获 Scoped，或在无作用域上下文读取 Scoped） |
| `SWC2014` | `ShutdownTimeout` | `closeTimeout` 超时，报告未完成的关闭阶段 |
| `SWC2015` | `ProviderNotReady` | 同步 `get()` 遇到未落定或异步创建中的 Provider |
| `SWC2016` | `InjectionContext` | 在类同步构造上下文之外调用 `inject()` |
| `SWC2017` | `Config` | 配置目录、文件读取、格式、环境变量或 Schema 校验错误 |

#### `@sunx/cache` (`CACHE_ERROR_CODES`)

| 错误码 | 常量键 | 含义 |
|---|---|---|
| `SXC3000` | `Cache` | 通用缓存运行时错误（已关闭实例操作、Singleflight 重入死锁等） |
| `SXC3001` | `Configuration` | 配置非法、Store 能力缺失或写入顶层 `undefined` |
| `SXC3002` | `Key` | 逻辑 Key、Glob Pattern 或 `namespace` 格式/长度非法 |
| `SXC3003` | `Store` | 底层 L1/L2 Store 读/写/删/枚举操作失败 |
| `SXC3004` | `Serialization` | 序列化或反序列化失败 |
| `SXC3005` | `Notifier` | 跨实例失效通知器订阅、发布或重连失败 |

#### `@sunx/schedule` (`SCHEDULE_ERROR_CODES`)

| 错误码 | 常量键 | 含义 |
|---|---|---|
| `SXS4000` | `Schedule` | 通用调度错误 |
| `SXS4001` | `Configuration` | 模块配置或操作选项非法 |
| `SXS4002` | `Definition` | Cron 表达式、时区或调度装饰器方法定义非法 |
| `SXS4003` | `Duplicate` | 重复注册相同 ID 的调度任务 |
| `SXS4004` | `Limit` | 已注册调度数达到 `maxSchedules` 上限 |
| `SXS4005` | `NotFound` | 目标调度 ID 不存在 |
| `SXS4006` | `Finished` | 对已进入终态的一次性调度执行非法操作 |
| `SXS4007` | `Stopped` | 对已停止的调度器执行受限操作 |
| `SXS4008` | `Timeout` | 调度执行超出配置的 `timeout` |

#### `@sunx/http` (`HTTP_ERROR_CODES`) & `@sunx/openapi` (`OPENAPI_ERROR_CODES`)

| 错误码 | 所属常量 | 常量键 | 含义 |
|---|---|---|---|
| `SXH5000` | `HTTP_ERROR_CODES` | `Http` | 面向 HTTP 响应的可预期 `HttpError`（业务可自定义覆盖） |
| `SXH5001` | `HTTP_ERROR_CODES` | `Validation` | 路由 `params` / `query` / `headers` / `body` 输入校验失败 |
| `SXH5002` | `HTTP_ERROR_CODES` | `Definition` | Controller、路由、中间件、Cookie 安全前缀或模块装配定义非法 |
| `SXH5003` | `HTTP_ERROR_CODES` | `ShutdownTimeout` | HTTP 排空等待在途请求/连接超时 |
| `SXO6000` | `OPENAPI_ERROR_CODES` | `OpenApi` | 通用 OpenAPI 错误 |
| `SXO6001` | `OPENAPI_ERROR_CODES` | `Definition` | OpenAPI 文档配置、路由元数据或 Schema 转换定义非法 |

#### `@sunx/storage` (`STORAGE_ERROR_CODES`) & `@sunx/queue` (`QUEUE_ERROR_CODES`)

| 错误码 | 所属常量 | 常量键 | 含义 |
|---|---|---|---|
| `SXT7000`–`SXT7007` | `STORAGE_ERROR_CODES` | `Storage` (`7000`), `Configuration` (`7001`), `Key` (`7002`), `NotFound` (`7003`), `Driver` (`7004`), `Capability` (`7005`), `SizeLimit` (`7006`), `Closed` (`7007`) | 对象存储通用、配置、非法键/路径穿越、对象缺失、驱动 I/O、能力缺失、体积超限与已关闭错误 |
| `SXQ8000`–`SXQ8009` | `QUEUE_ERROR_CODES` | `Queue` (`8000`), `Configuration` (`8001`), `Definition` (`8002`), `Driver` (`8003`), `Serialization` (`8004`), `Capability` (`8005`), `Timeout` (`8006`), `NotFound` (`8007`), `Stopped` (`8008`), `DuplicateProcessor` (`8009`) | 任务队列通用、配置、定义、驱动、序列化、能力缺失、超时、任务缺失、已停止与重复处理器错误 |

#### `@sunx/email` (`EMAIL_ERROR_CODES`)、`@sunx/idempotency` (`IDEMPOTENCY_ERROR_CODES`)、`@sunx/resilience` (`RESILIENCE_ERROR_CODES`) & `@sunx/rpc` (`RPC_ERROR_CODES`)

| 错误码 | 所属常量 | 常量键 | 含义 |
|---|---|---|---|
| `SXE9000`–`SXE9006` | `EMAIL_ERROR_CODES` | `Email` (`9000`), `Configuration` (`9001`), `Validation` (`9002`), `Transport` (`9003`), `Template` (`9004`), `Closed` (`9005`), `Capability` (`9006`) | 邮件通用、配置、地址/CRLF 校验、传输故障、模板渲染、已关闭与能力缺失错误 |
| `SXI10000`–`SXI10008` | `IDEMPOTENCY_ERROR_CODES` | `Idempotency` (`10000`), `Configuration` (`10001`), `KeyMissing` (`10002`), `InvalidKey` (`10003`), `Conflict` (`10004`), `PayloadMismatch` (`10005`), `Store` (`10006`), `Closed` (`10007`), `ResponseTooLarge` (`10008`) | 幂等通用、配置、缺键、非法键、并发冲突、指纹不匹配、存储故障、已关闭与响应体超限错误 |
| `SXR11000`–`SXR11008` | `RESILIENCE_ERROR_CODES` | `Resilience` (`11000`), `Configuration` (`11001`), `Timeout` (`11002`), `BulkheadRejected` (`11003`), `CircuitOpen` (`11004`), `RateLimitExceeded` (`11005`), `PolicyNotFound` (`11006`), `Closed` (`11007`), `Store` (`11008`) | 弹性通用、配置、超时、舱壁拒绝、熔断开启、限流超额、策略缺失、已关闭与限流存储故障 |
| `SXP12000`–`SXP12010` | `RPC_ERROR_CODES` | `Rpc` (`12000`), `Configuration` (`12001`), `ProcedureNotFound` (`12002`), `MethodNotAllowed` (`12003`), `Validation` (`12004`), `Codec` (`12005`), `PayloadTooLarge` (`12006`), `Timeout` (`12007`), `UnsupportedProtocol` (`12008`), `Closed` (`12009`), `ClientTransport` (`12010`) | RPC 通用、配置、过程未找到、HTTP 方法不允许、输入/输出校验、编解码、请求体超限、超时、协议不支持（如原生 gRPC 415）、服务端已关闭与客户端传输错误 |

### 错误处理最佳实践

始终使用 `instanceof` 与常量 `code` 做分支，绝不对英文 `error.message` 做字符串匹配或正则提取：

```ts
import {
  IDEMPOTENCY_ERROR_CODES,
  IdempotencyConflictError,
  IdempotencyError,
} from "@sunx/idempotency";
import { RESILIENCE_ERROR_CODES, ResilienceError } from "@sunx/resilience";
import { HttpError } from "@sunx/http";

function mapDomainErrorToHttp(error: unknown): HttpError {
  // 推荐：使用 instanceof + 稳定错误码常量
  if (error instanceof IdempotencyConflictError) {
    return new HttpError(409, "Request is already being processed.", {
      code: error.code, // "SXI10004"
      details: { key: error.key, reason: error.reason },
      cause: error,
    });
  }

  if (error instanceof IdempotencyError && error.code === IDEMPOTENCY_ERROR_CODES.PayloadMismatch) {
    return new HttpError(422, "Idempotency key reused with a different payload.", {
      code: error.code, // "SXI10005"
      cause: error,
    });
  }

  if (error instanceof ResilienceError) {
    switch (error.code) {
      case RESILIENCE_ERROR_CODES.CircuitOpen:
      case RESILIENCE_ERROR_CODES.BulkheadRejected:
        return new HttpError(503, "Upstream temporarily unavailable.", { code: error.code, cause: error });
      case RESILIENCE_ERROR_CODES.RateLimitExceeded:
        return new HttpError(429, "Too many requests.", { code: error.code, cause: error });
      case RESILIENCE_ERROR_CODES.Timeout:
        return new HttpError(504, "Upstream timed out.", { code: error.code, cause: error });
    }
  }

  // 反例（禁止）：if (err.message.includes("currently in progress")) { ... }
  return new HttpError(500, "Internal Server Error", { expose: false, cause: error });
}
```

## 2. 事件名契约

Sunx 的进程内事件通过 `@sunx/core` 的 `EventBus`（内建 Token `EVENT_BUS` 或 `app.events`）发布，定位为**进程内轻量事实通知**，不替代跨进程消息队列。

### 命名与载荷规则

- **格式**：点分隔的稳定标识 `` `<domain>.<subject>.<action>` ``（或简短两段式领域事件如 `schedule.started`），每段严格使用 `lowerCamelCase`，动作采用**过去时**（如 `timedOut`、`deadLettered`、`halfOpened`）。
- **禁用字符**：不使用 `kebab-case`、`snake_case`、空格或本地化文本。
- **常量优先**：每个发布事件的包都导出冻结常量对象（如 `QUEUE_EVENTS`、`RESILIENCE_EVENTS`），订阅方应始终引用常量而非手写字面量。
- **不可变载荷与异常隔离**：所有事件载荷均为 `Object.freeze()` 冻结的普通对象，字段统一 `camelCase`。监听器抛出的任何异常都由发布方隔离，绝不影响主流程。
- **兼容性**：破坏性重命名等价于移除旧事件并新增新事件；迁移期如需兼容，须双发两个事件并在文档中注明弃用版本。

### 完整事件目录

#### `@sunx/core` 诊断事件（`ApplicationOptions.diagnostics`）

:::info 诊断通道说明

Core 诊断事件通过 `createApp(root, { diagnostics })` 回调发送，**不属于 `EventBus` 事件**，但遵循相同的点分隔 `lowerCamelCase` 命名约定。

:::

| 诊断 `type` | 触发时机 | 关键字段 |
|---|---|---|
| `application.state.changed` | 应用状态机发生合法迁移 | `from`、`to` |
| `module.compiled` | 单个模块完成依赖图编译 | `module` |
| `provider.instance.created` | 容器创建 Provider 实例 | `provider` |
| `provider.instance.disposed` | 容器释放受管实例 | `provider` |
| `lifecycle.hook.failed` | 生命周期钩子执行抛出异常 | `hook`、`provider`、`error` |

#### `@sunx/schedule`（`SCHEDULE_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `ScheduleRegistered` | `schedule.registered` | 调度条目注册完成 |
| `ScheduleRemoved` | `schedule.removed` | 调度条目被移除或自动回收 |
| `SchedulePaused` | `schedule.paused` | 调度条目已暂停 |
| `ScheduleResumed` | `schedule.resumed` | 调度条目已恢复 |
| `ScheduleSkipped` | `schedule.skipped` | 因并发保护跳过本次触发 |
| `ScheduleStarted` | `schedule.started` | 单次执行开始 |
| `ScheduleSucceeded` | `schedule.succeeded` | 单次执行成功 |
| `ScheduleFailed` | `schedule.failed` | 单次执行失败 |
| `ScheduleTimedOut` | `schedule.timedOut` | 单次执行超时 |
| `SchedulerStarted` | `scheduler.started` | 调度器启动完成 |
| `SchedulerStopping` | `scheduler.stopping` | 调度器进入排空停机阶段 |
| `SchedulerStopped` | `scheduler.stopped` | 调度器停止完成 |

#### `@sunx/queue`（`QUEUE_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `JobEnqueued` | `queue.job.enqueued` | 任务成功入队（含 `deduplicated` 标志） |
| `JobStarted` | `queue.job.started` | Worker 开始执行任务 |
| `JobCompleted` | `queue.job.completed` | 任务执行成功并确认 |
| `JobRetrying` | `queue.job.retrying` | 任务失败并安排重试 |
| `JobFailed` | `queue.job.failed` | 任务执行失败（含 `unrecoverable` 标志） |
| `JobDeadLettered` | `queue.job.deadLettered` | 任务耗尽重试或不可恢复，转入死信队列 |
| `JobTimedOut` | `queue.job.timedOut` | 任务执行超出 `timeout` |
| `WorkerStarted` | `queue.worker.started` | 队列 Worker 开始消费 |
| `WorkerStopped` | `queue.worker.stopped` | 队列 Worker 优雅停止 |

#### `@sunx/idempotency`（`IDEMPOTENCY_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | 首次请求成功获取幂等执行锁 |
| `RecordReplayed` | `idempotency.record.replayed` | 命中已完成记录并重放响应（含 `waited` 标志） |
| `RecordCompleted` | `idempotency.record.completed` | 执行成功并提交终态记录 |
| `RecordReleased` | `idempotency.record.released` | 执行失败或取消后释放处理锁 |
| `RecordConflict` | `idempotency.record.conflict` | 命中在途锁或 `lock-only` 终态导致冲突 |
| `RecordMismatch` | `idempotency.record.mismatch` | 相同幂等键提交了不同请求指纹 |
| `StoreFailed` | `idempotency.store.failed` | 底层幂等存储操作失败（含 `failureMode`） |

#### `@sunx/resilience`（`RESILIENCE_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | 执行触发超时保护 |
| `RetryAttempted` | `resilience.retry.attempted` | 发起一次重试（含 `delayMs` 与 `reason`） |
| `RetryExhausted` | `resilience.retry.exhausted` | 重试次数耗尽或被 `RetryBudget` 拒绝 |
| `CircuitOpened` | `resilience.circuit.opened` | 熔断器打开 |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | 熔断器进入半开试探状态 |
| `CircuitClosed` | `resilience.circuit.closed` | 熔断器恢复关闭 |
| `CircuitIsolated` | `resilience.circuit.isolated` | 熔断器被人工隔离 |
| `CircuitRejected` | `resilience.circuit.rejected` | 熔断器快速拒绝调用 |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | 舱壁并发或队列满额/超时拒绝 |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | 限流策略拒绝请求 |
| `FallbackTriggered` | `resilience.fallback.triggered` | 触发降级回退逻辑 |
| `HedgeSpawned` | `resilience.hedge.spawned` | 派生对冲请求 |

#### `@sunx/rpc`（`RPC_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `CallStarted` | `rpc.call.started` | Unary RPC 调用开始（含 `procedure`、`kind`、`protocol`） |
| `CallCompleted` | `rpc.call.completed` | Unary RPC 调用成功完成（含 `durationMs`） |
| `CallFailed` | `rpc.call.failed` | Unary RPC 调用失败（含 `code`、`rpcCode`、`durationMs`） |
| `StreamStarted` | `rpc.stream.started` | Server Streaming 推送流建立 |
| `StreamCompleted` | `rpc.stream.completed` | Server Streaming 正常结束（含 `chunks`、`durationMs`） |
| `StreamFailed` | `rpc.stream.failed` | Server Streaming 异常中止（含 `chunks`、`code`、`rpcCode`） |

### 类型安全订阅示例

```ts
import { EVENT_BUS, Injectable, type EventBus } from "@sunx/core";
import { QUEUE_EVENTS, type QueueJobDeadLetteredEvent } from "@sunx/queue";
import { RESILIENCE_EVENTS, type ResilienceCircuitStateEvent } from "@sunx/resilience";

@Injectable(EVENT_BUS)
export class AlertSubscriber {
  constructor(private readonly events: EventBus) {
    this.events.on<QueueJobDeadLetteredEvent>(QUEUE_EVENTS.JobDeadLettered, (payload) => {
      // payload 是只读冻结对象，直接读取 camelCase 字段
      notifyOps(`DLQ job=${payload.jobName} queue=${payload.queue} reason=${payload.reason}`);
    });

    this.events.on<ResilienceCircuitStateEvent>(RESILIENCE_EVENTS.CircuitOpened, (payload) => {
      notifyOps(`Circuit "${payload.policy}" opened (failureRate=${payload.failureRate})`);
    });
  }
}
```

## 3. 结构化日志契约

`@sunx/core` 定义的 `Logger` 接口是全框架唯一的日志出口；**任何框架包绝不直接调用全局 `console`**。

### 强制规则

1. **包级子 Logger**：每个集成包统一通过 `packageLogger(logger, "<package>")` 派生携带稳定 `package` 字段的子 Logger（例如 `"http"`、`"cache"`、`"queue"`、`"schedule"`）。当用户自定义 Logger 的 `child()` 抛错时，`packageLogger` 会静默退回原实例。
2. **必填稳定 `event` 字段**：每条结构化日志都必须显式传入点分隔的 `event` 字段（通常与对应事件名或失败操作一致）。人类可读的 `message` 文案可以优化，但 `event` 属于稳定契约，不得随意更改。
3. **错误对象走第二参数**：记录异常必须调用 `logger.error(message, error, context)`，把原始错误对象放在第二个参数以完整保留堆栈与 `cause` 链，禁止把错误手工序列化后塞进 `context`。
4. **稳定 `camelCase` 字段名**：上下文字段统一使用简洁稳定的 `camelCase` 命名，如 `schedule`、`runId`、`store`、`method`、`path`、`gateway`、`durationMs`、`status`、`queue`、`jobId`。
5. **旁路异常隔离**：日志属于纯旁路能力。无论底层传输器是否抛错、磁盘是否写满，日志失败都不得改变任何业务返回值或中断优雅关机流程。
6. **级别与全局控制权**：高频正常路径默认 `debug`；可恢复降级用 `warn`；需要人工介入的故障用 `error`。库代码禁止自行修改全局日志级别，级别完全由应用通过 `ApplicationOptions.logger` 或 `createStructuredLogger()` 决定。

### 标准记录形状

```ts
import { packageLogger, type Logger } from "@sunx/core";

const log = packageLogger(rootLogger, "schedule");

// `package` 已由 packageLogger 自动附加，调用处只需显式提供稳定 `event` 与 camelCase 上下文
log.error('Schedule "nightly" failed.', error, {
  event: "schedule.runFailed",
  schedule: "nightly",
  runId: "01J9X4K8R2W7Y5M3N6P8Q0V1T2",
  durationMs: 42,
});
```

在接入 `@sunx/logger` 的扁平 JSON 输出时，保留字段（`timestamp`、`level`、`message`、`event`、`package`、`traceId`、`spanId`、`requestId`、`error`）会固定提升至 JSON 顶层并受冲突保护，详见 [结构化日志](/ops/logger)。

## 4. 兼容性与公共 API 治理

当前全仓库处于 **pre-1.0** 演进阶段，公共契约通过各包根目录的 `COMPATIBILITY.md` 与自动化公共 API 测试协同守护：

- **公共入口锁定**：仅各包 `package.json` `exports` 声明的根入口与子路径受兼容性保护；导入 `src/` 内部路径不受支持。
- **运行时导出快照**：每个包都维护 `test/public-api.test.ts`，固化全部运行时导出符号与错误码常量；新增、删除或重命名公开导出必须同步更新快照测试与文档。
- **稳定内建 Token Key**：`Symbol.for("sunx:deps")`（Transform 元数据协议 v1）、`Symbol.for("sunx:module")`（`@Module` 类模块识别协议）、类 Token `Config` 以及 `sunx:logger`、`sunx:events`、`sunx:modules`、`sunx:application-lifecycle` 的运行时 key 属于跨包强契约，变更视作破坏性变更。
- **字段演进原则**：为事件载荷、错误对象或日志上下文新增字段属于向后兼容变更；重命名或删除已有字段需要主版本变更或明确的弃用迁移期。
