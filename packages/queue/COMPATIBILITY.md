# `@sunx/queue` 兼容性说明

**状态：pre-1.0。当前不承诺 semver，公开契约按人工评审演进。**

## 公共入口

以下子路径构成 `@sunx/queue` 的公开 API；`src/` 内部深路径不属于稳定契约：

- `@sunx/queue`：核心运行时（`Queue`、`QueueManager`、`QueueModule`、`createQueueManager`、`@Processor`、`@Process`、`MemoryQueueDriver`、`JsonQueueSerializer`、`calculateBackoffDelay`、`SystemQueueClock`、`QUEUE_EVENTS`、`QUEUE_ERROR_CODES` 与全部错误类，以及 `QueueInterceptor` / `QueueEnqueueInterceptorContext` 等契约类型）。零第三方依赖，且绝不从根入口导入 `redis` / `bullmq` / `rabbitmq`。
- `@sunx/queue/redis`：`RedisQueueDriver`、`PROMOTE_DELAYED_LUA`、`START_JOB_LUA`、`ACK_JOB_LUA` 及 `RedisQueueClient` 契约（基于 Bun 1.4+ 原生 `Bun.RedisClient`，零第三方依赖；支持 `EVALSHA` 缓存与 `NOSCRIPT` 回退，及 `removeOnComplete` / `maxCompletedJobs` / `completedJobTtlMs` / `maxDeadLetters` 有界内存保护）。
- `@sunx/queue/bullmq`：`BullMQQueueDriver`（可选 peer `bullmq >=5.0.0`，支持注入实例/构造函数）。
- `@sunx/queue/rabbitmq`：`RabbitMQQueueDriver`（可选 peer `rabbitmq-client >=4.0.0`，内置断线重连、Publisher Confirms 与每消费者独立 Channel，支持注入共享 `Connection` / 模块）。
- `@sunx/queue/testing`：`verifyQueueDriverContract()` 通用驱动契约测试套件。

## 能力矩阵与诚实校验

每个 `QueueDriver` 必须暴露冻结的只读 `capabilities` 对象：

- `delay`：为 `false` 时，传 `delayMs > 0` 立即抛出 `QueueCapabilityError`（`SXQ8005`）。
- `priority`：为 `false` 时，传 `priority` 立即抛出 `QueueCapabilityError`（`SXQ8005`）。
- `deduplication`：为 `false` 时，入队传自定义 `jobId` 立即抛出 `QueueCapabilityError`（`SXQ8005`）。
- `jobLookup`：为 `false` 时，调用 `getJob()` / `removeJob()` 立即抛出 `QueueCapabilityError`（`SXQ8005`）。
- `deadLetter`：为 `false` 时，调用 `listDeadLetters()` / `replayDeadLetter()` / `purgeDeadLetters()` 立即抛出 `QueueCapabilityError`（`SXQ8005`）。
- `stats`：为 `false` 时，调用 `getStats()` 立即抛出 `QueueCapabilityError`（`SXQ8005`）。
- `nativeRetry`：可选布尔值；为 `true`（如 `BullMQQueueDriver`）时由底层引擎执行原子重试调度，避免双重重试。

## 资源所有权与生命周期

- 未传 `options.driver` 时，`QueueManager` 自动创建并拥有一个 `MemoryQueueDriver`，并在 `stop()` / `close()` / `dispose()` / `[Symbol.asyncDispose]()` 时至多关闭它一次。
- 外部传入 `options.driver` 时，默认不归 `QueueManager` 关闭（可显式传 `ownsDriver: true` 或兼容别名 `closeDriver: true` 托管关闭；同时传入时 `ownsDriver` 优先）。
- 同样地，`RedisQueueDriver` 不关闭外部传入的 `options.client`，`RabbitMQQueueDriver` 不关闭外部传入的 `options.connection`。
- `QueueManager` 实现 `close(options?)` 与 `[Symbol.asyncDispose]()`（支持 `await using`），内部确保 `onApplicationShutdown` → `onModuleDestroy` 链路不会重复关闭底层驱动。
- `job.scope`（`ScopeContext("job")`）默认按需延迟创建：函数式 Worker 与未访问 `job.scope` 的 Singleton `@Processor` 不付出作用域分配与释放开销；Scoped/Transient `@Processor` 或访问了 `job.scope` 的处理器在任务结束后自动安全 `dispose()`。
- 全局 `interceptors`（`QueueInterceptor`：`onEnqueue` / `wrapExecution`）统一覆盖函数式 Worker 与 `@Processor`/`@Process`，并自动隔离拦截器异常且绝不吞没处理器业务错误。
- Core 生命周期集成：
  - `onApplicationBootstrap`：执行 `@Processor` / `@Process` 发现与重复校验；
  - `onApplicationReady`：`autoStart !== false` 且 `mode === "all"` 时启动消费者；启动中途失败自动回滚已启动订阅；
  - `onApplicationShutdown`：触发优雅排空（按 `shutdown.abortRunning` 取消协作信号，最多等待 `shutdown.timeout` 毫秒）；
  - `onModuleDestroy` / `dispose`：兜底释放所有资源，确保启动失败回滚也无定时器或连接泄漏。

## 错误码与事件契约

- 错误码段 `SXQ8000`–`SXQ8009`（`QUEUE_ERROR_CODES`）发布后不重命名、不复用；`UnrecoverableJobError` 继承 `QueueError` 并暴露 `readonly unrecoverable = true`。
- 事件名由 `QUEUE_EVENTS` 导出，负载均为冻结普通对象；监听器及 `QueueObserver` 抛出的同步/异步异常均由发布方完全隔离，不影响任务执行与确认语义。
- 结构化日志通过 `packageLogger(logger, "queue")` 写入，每条记录均包含稳定 `event` 字段，日志异常完全隔离。
