# 错误、事件与日志契约

Sunx 在全部 15 个包之间共享一套最小、稳定的跨包可观测性契约，目标是让业务代码、监控告警与第三方适配器**按强类型异常与结构化字段编程**，而不是解析易变的英文错误消息；同时保持每个包高度独立，绝不把具体集成逻辑塞进 `@sunxjs/core`。

## 1. 错误契约

### 核心规则

1. **强类型异常类（`instanceof`）**：每个包都导出清晰的领域异常基类与细粒度子类（`name` 保持精确类名），不维护跨包编号错误码登记表。`message` 仅用于人类排障诊断，可能随版本改进而调整文案。
2. **领域结构化字段**：需要比类名更细分语义的异常，直接通过类型安全的领域字段表达（例如 `AuthUnauthenticatedError.reason`、`AuthForbiddenError.reason`、`RpcError.rpcCode`、`HttpError.status`、`StorageDriverError.operation` 等）。
3. **禁止匹配 `message`**：业务代码与错误处理中间件必须通过 `instanceof` 和领域结构化字段做分支判断。
4. **保留根因与聚合**：底层异常必须通过标准 `{ cause }` 挂接在 `error.cause`；多阶段并发/清理失败统一抛出标准 `AggregateError`。
5. **标准协议码与业务自定义码独立保留**：
   - `@sunxjs/rpc` 保留与 Connect / gRPC 规范 1:1 对齐的标准协议状态码常量 `RPC_CODES`（如 `"invalid_argument"`、`"unauthenticated"`、`"not_found"`），通过 `RpcError.rpcCode` 暴露。
   - `@sunxjs/http` 的 `HttpError` 保留可选的 `code?: string`，专供业务代码按需附加自定义错误码（例如 `"ORD_1001"`）。

### 各包异常体系一览

以下 13 个包含运行时错误的包各自导出领域错误基类与细粒度子类（`@sunxjs/transform` 与 `@sunxjs/observability` 不定义独立错误类）：

| 包 | 错误基类 | 主要子类与关键结构化字段 |
|---|---|---|
| `@sunxjs/core` | `AppError` | `ProviderNotFoundError`、`ProviderCreationError`（`providerPath`）、`ProviderRegistrationError`、`ModuleDefinitionError`、`ModuleCircularDependencyError`、`CircularDependencyError`、`DependencyMetadataError`、`ProviderNotExportedError`、`ApplicationStateError`、`LifecycleError`（`hook`/`provider`）、`ScopeViolationError`、`ShutdownTimeoutError`（`phase`/`timeout`）、`ProviderNotReadyError`（`provider`）、`InjectionContextError`、`ConfigError` |
| `@sunxjs/logger` | `LoggerError` | `LoggerConfigurationError`、`LoggerTransportError`、`LoggerClosedError` |
| `@sunxjs/cache` | `CacheError` | `CacheConfigurationError`、`CacheKeyError`、`CacheStoreError`、`CacheSerializationError`、`CacheNotifierError` |
| `@sunxjs/schedule` | `ScheduleError` | `ScheduleConfigurationError`、`ScheduleDefinitionError`、`DuplicateScheduleError`、`ScheduleLimitError`、`ScheduleNotFoundError`、`ScheduleFinishedError`、`ScheduleStoppedError`、`ScheduleTimeoutError` |
| `@sunxjs/http` | `HttpError` / `HttpDefinitionError` / `HttpShutdownTimeoutError` | `HttpError`（`status`、`expose`、`details`、可选业务 `code?: string`）、`BadRequestError` 等状态码子类、`HttpValidationError`（`issues`）、`HttpDefinitionError`、`HttpShutdownTimeoutError`（`phase`/`timeout`） |
| `@sunxjs/openapi` | `OpenApiError` | `OpenApiDefinitionError` |
| `@sunxjs/storage` | `StorageError` | `StorageConfigurationError`、`StorageKeyError`、`StorageNotFoundError`、`StorageDriverError`（`operation`）、`StorageCapabilityError`、`StorageSizeLimitError`、`StorageClosedError` |
| `@sunxjs/queue` | `QueueError` | `QueueConfigurationError`、`QueueDefinitionError`、`QueueDriverError`、`QueueSerializationError`、`QueueCapabilityError`、`QueueTimeoutError`、`QueueNotFoundError`、`QueueStoppedError`、`DuplicateProcessorError`、`UnrecoverableJobError` |
| `@sunxjs/email` | `EmailError` | `EmailConfigurationError`、`EmailValidationError`、`EmailTransportError`、`EmailTemplateError`、`EmailClosedError`、`EmailCapabilityError` |
| `@sunxjs/idempotency` | `IdempotencyError` | `IdempotencyConfigurationError`、`IdempotencyKeyMissingError`、`IdempotencyKeyError`、`IdempotencyConflictError`（`key`/`reason`）、`IdempotencyPayloadMismatchError`、`IdempotencyStoreError`、`IdempotencyClosedError`、`IdempotencyResponseTooLargeError` |
| `@sunxjs/resilience` | `ResilienceError` | `ResilienceConfigurationError`、`ResilienceTimeoutError`、`BulkheadRejectedError`、`CircuitOpenError`、`RateLimitExceededError`、`ResiliencePolicyNotFoundError`、`ResilienceClosedError`、`ResilienceStoreError` |
| `@sunxjs/rpc` | `RpcError` | `RpcError`（标准 `rpcCode: RpcStatusCode` + `httpStatus`）、`RpcConfigurationError`、`RpcProcedureNotFoundError`、`RpcMethodNotAllowedError`、`RpcValidationError`（`direction`/`issues`）、`RpcCodecError`、`RpcPayloadTooLargeError`、`RpcTimeoutError`、`RpcUnsupportedProtocolError`、`RpcClosedError`、`RpcClientError` |
| `@sunxjs/auth` | `AuthError` | `AuthConfigurationError`、`AuthUnauthenticatedError`（`reason`: `"not_logged_in" \| "invalid_token" \| "expired" \| "inactive" \| "kicked" \| "replaced"`）、`AuthForbiddenError`（`reason`: `"missing_role" \| "missing_permission" \| "policy_denied"`）、`AuthCryptoError`、`AuthStoreError`（`store`/`operation`）、`AuthClosedError` |

### 错误处理最佳实践

始终使用 `instanceof` 与领域结构化字段做分支，绝不对英文 `error.message` 做字符串匹配或正则提取：

```ts
import {
  IdempotencyConflictError,
  IdempotencyPayloadMismatchError,
} from "@sunxjs/idempotency";
import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceTimeoutError,
} from "@sunxjs/resilience";
import { HttpError } from "@sunxjs/http";

function mapDomainErrorToHttp(error: unknown): HttpError {
  // 推荐：使用 instanceof 与领域结构化字段；必要时附加业务自定义 code
  if (error instanceof IdempotencyConflictError) {
    return new HttpError(409, "Request is already being processed.", {
      code: "IDEMPOTENCY_CONFLICT",
      details: { key: error.key, reason: error.reason },
      cause: error,
    });
  }

  if (error instanceof IdempotencyPayloadMismatchError) {
    return new HttpError(422, "Idempotency key reused with a different payload.", {
      code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
      cause: error,
    });
  }

  if (error instanceof CircuitOpenError || error instanceof BulkheadRejectedError) {
    return new HttpError(503, "Upstream temporarily unavailable.", { cause: error });
  }
  if (error instanceof RateLimitExceededError) {
    return new HttpError(429, "Too many requests.", { cause: error });
  }
  if (error instanceof ResilienceTimeoutError) {
    return new HttpError(504, "Upstream timed out.", { cause: error });
  }

  // 反例（禁止）：if (err.message.includes("currently in progress")) { ... }
  return new HttpError(500, "Internal Server Error", { expose: false, cause: error });
}
```

## 2. 事件名契约

Sunx 的进程内事件通过 `@sunxjs/core` 的 `EventBus`（内建 Token `EVENT_BUS` 或 `app.events`）发布，定位为**进程内轻量事实通知**，不替代跨进程消息队列。

### 命名与载荷规则

- **格式**：点分隔的稳定标识 `` `<domain>.<subject>.<action>` ``（或简短两段式领域事件如 `schedule.started`），每段严格使用 `lowerCamelCase`，动作采用**过去时**（如 `timedOut`、`deadLettered`、`halfOpened`）。
- **禁用字符**：不使用 `kebab-case`、`snake_case`、空格或本地化文本。
- **常量优先**：每个发布事件的包都导出冻结常量对象（如 `QUEUE_EVENTS`、`RESILIENCE_EVENTS`），订阅方应始终引用常量而非手写字面量。
- **不可变载荷与异常隔离**：所有事件载荷均为 `Object.freeze()` 冻结的普通对象，字段统一 `camelCase`。监听器抛出的任何异常都由发布方隔离，绝不影响主流程。
- **兼容性**：破坏性重命名等价于移除旧事件并新增新事件；迁移期如需兼容，须双发两个事件并在文档中注明弃用版本。

### 完整事件目录

#### `@sunxjs/core` 诊断事件（`ApplicationOptions.diagnostics`）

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

#### `@sunxjs/schedule`（`SCHEDULE_EVENTS`）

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

#### `@sunxjs/queue`（`QUEUE_EVENTS`）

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

#### `@sunxjs/idempotency`（`IDEMPOTENCY_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | 首次请求成功获取幂等执行锁 |
| `RecordReplayed` | `idempotency.record.replayed` | 命中已完成记录并重放响应（含 `waited` 标志） |
| `RecordCompleted` | `idempotency.record.completed` | 执行成功并提交终态记录 |
| `RecordReleased` | `idempotency.record.released` | 执行失败或取消后释放处理锁 |
| `RecordConflict` | `idempotency.record.conflict` | 命中在途锁或 `lock-only` 终态导致冲突 |
| `RecordMismatch` | `idempotency.record.mismatch` | 相同幂等键提交了不同请求指纹 |
| `StoreFailed` | `idempotency.store.failed` | 底层幂等存储操作失败（含 `failureMode`） |

#### `@sunxjs/resilience`（`RESILIENCE_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | 执行触发超时保护 |
| `RetryAttempted` | `resilience.retry.attempted` | 发起一次重试（含 `delay` 与 `reason`） |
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

#### `@sunxjs/rpc`（`RPC_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `CallStarted` | `rpc.call.started` | Unary RPC 调用开始（含 `procedure`、`kind`、`protocol`） |
| `CallCompleted` | `rpc.call.completed` | Unary RPC 调用成功完成（含 `duration`） |
| `CallFailed` | `rpc.call.failed` | Unary RPC 调用失败（含 `rpcCode`、`duration`） |
| `StreamStarted` | `rpc.stream.started` | Server Streaming 推送流建立 |
| `StreamCompleted` | `rpc.stream.completed` | Server Streaming 正常结束（含 `chunks`、`duration`） |
| `StreamFailed` | `rpc.stream.failed` | Server Streaming 异常中止（含 `chunks`、`rpcCode`） |

#### `@sunxjs/auth`（`AUTH_EVENTS`）

| 常量键 | 事件名 | 含义 |
|---|---|---|
| `SessionLoggedIn` | `auth.session.loggedIn` | 主体成功登录并创建会话（含 `realm`、`sessionId`、`subjectId`、`replacedSessionIds`） |
| `SessionLoggedOut` | `auth.session.loggedOut` | 会话被主动注销 |
| `SessionKicked` | `auth.session.kicked` | 会话被管理员或风控强制踢出下线 |
| `SessionReplaced` | `auth.session.replaced` | 会话因同端互斥或超出 `maxSessions` 被新登录顶出下线 |
| `SessionRenewed` | `auth.session.renewed` | 活跃会话触发空闲超时滑动续期 |
| `TokenRejected` | `auth.token.rejected` | 令牌校验失败被拒绝（含精确 `reason`） |
| `AuthzDenied` | `auth.authz.denied` | 角色、权限或资源 Policy 鉴权拒绝 |
| `StoreFailed` | `auth.store.failed` | 底层会话存储操作失败 |

### 类型安全订阅示例

```ts
import { EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { QUEUE_EVENTS, type QueueJobDeadLetteredEvent } from "@sunxjs/queue";
import { RESILIENCE_EVENTS, type ResilienceCircuitStateEvent } from "@sunxjs/resilience";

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

`@sunxjs/core` 定义的 `Logger` 接口是全框架唯一的日志出口；**任何框架包绝不直接调用全局 `console`**。

### 强制规则

1. **包级子 Logger**：每个集成包统一通过 `packageLogger(logger, "<package>")` 派生携带稳定 `package` 字段的子 Logger（例如 `"http"`、`"cache"`、`"queue"`、`"schedule"`）。当用户自定义 Logger 的 `child()` 抛错时，`packageLogger` 会静默退回原实例。
2. **必填稳定 `event` 字段**：每条结构化日志都必须显式传入点分隔的 `event` 字段（通常与对应事件名或失败操作一致）。人类可读的 `message` 文案可以优化，但 `event` 属于稳定契约，不得随意更改。
3. **错误对象走第二参数**：记录异常必须调用 `logger.error(message, error, context)`，把原始错误对象放在第二个参数以完整保留堆栈与 `cause` 链，禁止把错误手工序列化后塞进 `context`。
4. **稳定 `camelCase` 字段名**：上下文字段统一使用简洁稳定的 `camelCase` 命名，如 `schedule`、`runId`、`store`、`method`、`path`、`gateway`、`duration`、`status`、`queue`、`jobId`。
5. **旁路异常隔离**：日志属于纯旁路能力。无论底层传输器是否抛错、磁盘是否写满，日志失败都不得改变任何业务返回值或中断优雅关机流程。
6. **级别与全局控制权**：高频正常路径默认 `debug`；可恢复降级用 `warn`；需要人工介入的故障用 `error`。库代码禁止自行修改全局日志级别，级别完全由应用通过 `ApplicationOptions.logger` 或 `createStructuredLogger()` 决定。

### 标准记录形状

```ts
import { packageLogger, type Logger } from "@sunxjs/core";

const log = packageLogger(rootLogger, "schedule");

// `package` 已由 packageLogger 自动附加，调用处只需显式提供稳定 `event` 与 camelCase 上下文
log.error('Schedule "nightly" failed.', error, {
  event: "schedule.runFailed",
  schedule: "nightly",
  runId: "01J9X4K8R2W7Y5M3N6P8Q0V1T2",
  duration: 42,
});
```

在接入 `@sunxjs/logger` 的扁平 JSON 输出时，保留字段（`timestamp`、`level`、`message`、`event`、`package`、`traceId`、`spanId`、`requestId`、`error`）会固定提升至 JSON 顶层并受冲突保护，详见 [结构化日志](/ops/logger)。

## 4. 兼容性与公共 API 治理

当前全仓库处于 **pre-1.0** 演进阶段，公共契约通过各包根目录的 `COMPATIBILITY.md` 与自动化公共 API 测试协同守护：

- **公共入口锁定**：仅各包 `package.json` `exports` 声明的根入口与子路径受兼容性保护；导入 `src/` 内部路径不受支持。
- **运行时导出快照**：每个包都维护 `test/public-api.test.ts`，固化全部运行时导出符号与异常类；新增、删除或重命名公开导出必须同步更新快照测试与文档。
- **稳定内建 Token Key**：`Symbol.for("sunx:deps")`（Transform 元数据协议 v1）、`Symbol.for("sunx:module")`（`@Module` 类模块识别协议）、类 Token `Config` 以及 `sunx:logger`、`sunx:events`、`sunx:modules`、`sunx:application-lifecycle` 的运行时 key 属于跨包强契约，变更视作破坏性变更。
- **字段演进原则**：为事件载荷、错误对象或日志上下文新增字段属于向后兼容变更；重命名或删除已有字段需要主版本变更或明确的弃用迁移期。

## 5. 跨包模块可见性（`global`）与高频选项速查

### `global` 默认策略

| 默认值 | 所属模块 | 适用说明 |
| --- | --- | --- |
| `global: true` | `DrizzleModule`、`PrismaModule`、`TypeOrmModule`、`ObservabilityModule`、`LoggerModule`、`DevToolsModule` | 全应用横切基础设施，默认对所有兄弟模块可见，可传 `global: false` 收紧。 |
| `global: false` | `AuthModule`、`SqlModule`、`StorageModule`、`EmailModule`、`CacheModule`、`IdempotencyModule`、`RpcModule`、`GraphQLModule`、`HttpModule`、`QueueModule`、`ScheduleModule`、`ResilienceModule` | 遵循显式模块边界；需要跨模块共享时可显式 `imports` 或配置 `global: true`。当依赖位于其他模块但不可见时，`ProviderNotFoundError` 会自动给出模块名与 `{ global: true }` 提示。 |

### 高频跨包易混点速查（含 NestJS / tRPC 迁移对照）

- **配置加载（`@sunxjs/core`）**：`loadEnvConfig({ source, prefix, coerce })` 的环境变量源对象叫 `source`（非 `env`），Schema 校验请传给 `loadConfig({ env, schema })`；未知键会立即抛出 `ConfigError`。
- **HTTP 单参数路由装饰器（`@sunxjs/http`）**：`@Post(opts)` / `@Get(opts)` 传单对象时必须包含 `path` 字段（推荐 `as const`）。
- **GraphQL 装饰器与发现（`@sunxjs/graphql`）**：基于 TC39 Stage 3 装饰器（不支持参数装饰器），`@Args("id", () => ID)` 写在方法上方按顺序对应参数；`@Resolver()` 类由 `providers` 自动发现（或传 `resolverClasses`），`resolvers` 仅用于 Schema-First 映射对象。
- **RPC 挂载路径（`@sunxjs/rpc`）**：`RpcModule.forRoot({ router, prefix: "/rpc" })` 主选项为 `prefix`（同时兼容别名 `path`）；客户端按 tRPC 风格调用 `client.proc.query(...)` / `client.proc.mutate(...)` / `client.proc.stream(...)`。
- **Drizzle 数据源（`@sunxjs/drizzle`）**：原始 `Bun.SQL` / `bun:sqlite` 传 `client`，已构造的 Drizzle 数据库实例（如 `drizzleInMemory()`、`withReplicas()`）请传 `db`。
- **Storage 多磁盘（`@sunxjs/storage`）**：默认磁盘名字段为 `default`（非 `defaultDisk`）；`disks` 的每项既支持 `{ driver, ... }` 配置对象，也支持直接传入 `Storage` 或 `StorageDriver` 实例。
- **测试事件录制（`@sunxjs/testing`）**：`createEventRecorder(app.events)` 会直接拦截目标 `EventBus` 的 `emit()` / `emitAsync()`，调用 `dispose()` 自动还原原方法而不清空应用监听器。
