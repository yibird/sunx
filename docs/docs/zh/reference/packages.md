# 包矩阵与导出清单

Sunx 采用**微内核 + 正交基础设施包**架构，共包含 **15 个独立包**。除可选构建期插件 `@sunx/transform` 依赖 `oxc-parser` 外，其余 **14 个运行时包均实现零第三方运行时依赖**；任何可选外部生态集成（TypeBox、ConnectRPC / Protobuf、Scalar、Swagger UI、BullMQ、RabbitMQ、Nodemailer）均隔离在独立的子路径导出与可选 `peerDependencies` 中，未引入时不会进入依赖树或构建产物。

## 15 包全景矩阵

| 包 | 核心职责与文档 | 子路径导出 | 运行时依赖 | 可选 Peer 依赖 / CLI |
|---|---|---|---|---|
| `@sunx/core` | 模块边界、编译期 DI、多环境配置、`EventBus`、生命周期、作用域与基础 `Logger`（[核心概念](/guide/core/concepts)） | `.` | **无（零依赖）** | — |
| `@sunx/transform` | 可选 Bun 构建/预加载插件：静态分析构造函数与 `Injected<typeof TOKEN>`（[Transform](/guide/core/transform)） | `.`、`./preload` | `oxc-parser`（仅构建/预加载期，建议安装为 `devDependencies`） | `@types/bun >= 1.4.3`、`typescript >= 5.0.0` |
| `@sunx/http` | 原生 `Bun.serve` 路由、Controller、中间件、校验、SSE、WebSocket、`app.inject()`（[HTTP 总览](/web/overview)） | `.`、`./typebox` | `@sunx/core` | `@sinclair/typebox >= 0.34.0`（可选） |
| `@sunx/rpc` | 双模式 RPC：零依赖端到端类型安全 TS RPC（Unary + SSE 流式）与 Connect / gRPC-Web 协议支持（[RPC](/rpc)） | `.`、`./connect`、`./testing` | `@sunx/core` | `@sunx/http`（可选）、`@connectrpc/connect >= 2.0.0`（可选）、`@bufbuild/protobuf >= 2.0.0`（可选） |
| `@sunx/openapi` | 全应用路由自动发现、OpenAPI 3.1/3.2 文档生成、Scalar / Swagger UI 渲染（[OpenAPI](/openapi)） | `.`、`./scalar`、`./swagger`、`./testing` | `@sunx/core`、`@sunx/http` | `@scalar/api-reference ^1.68.0`（可选）、`swagger-ui-dist ^5.32.14`（可选）；CLI：`sunx-openapi` |
| `@sunx/auth` | 多账号体系隔离、Stateful/JWT/Hybrid-JWT、双超时滑动续期、多端顶人/踢人、通配符 RBAC 与资源 Policy、Bun 密码学原语（[认证与鉴权](/auth)） | `.`、`./http`、`./rpc`、`./redis`、`./testing` | `@sunx/core` | `@sunx/http`（可选）、`@sunx/rpc`（可选）、`@sunx/cache`（可选） |
| `@sunx/logger` | 扁平 JSON / Pretty 结构化日志、脱敏、轮转文件传输、`AsyncLocalStorage` 与 W3C 链路透传（[结构化日志](/ops/logger)） | `.`、`./http`、`./queue`、`./testing` | `@sunx/core` | `@sunx/http`（可选）、`@sunx/queue`（可选） |
| `@sunx/observability` | 7 大子系统 Metrics/Tracing 桥接、鸭子类型 OTel 适配与 Prometheus 0.0.4 导出（[指标与追踪](/ops/observability)） | `.`、`./http`、`./rpc`、`./cache`、`./schedule`、`./storage`、`./queue`、`./email`、`./otel`、`./prometheus` | `@sunx/core`、`@sunx/http`、`@sunx/rpc`、`@sunx/cache`、`@sunx/schedule`、`@sunx/storage`、`@sunx/queue`、`@sunx/email` | 无第三方依赖（OTel 适配器按接口鸭子类型对接 `@opentelemetry/api`） |
| `@sunx/cache` | L1/L2 多级缓存、O(1) LRU `MemoryStore`、Singleflight、代际失效与批量读写（[多级缓存](/infra/cache)） | `.`、`./testing` | `@sunx/core` | — |
| `@sunx/storage` | 统一对象/文件存储：Memory、LocalFs（原子写/软链防护）、Bun 原生 S3、多磁盘管理（[对象存储](/infra/storage)） | `.`、`./testing` | `@sunx/core` | — |
| `@sunx/queue` | 后台任务队列：Memory、Bun 原生 Redis Streams（Lua/EVALSHA）、BullMQ、RabbitMQ、DLQ（[任务队列](/infra/queue)） | `.`、`./redis`、`./bullmq`、`./rabbitmq`、`./testing` | `@sunx/core` | `bullmq >= 5.0.0`（可选）、`amqplib >= 0.10.0`（可选） |
| `@sunx/schedule` | 进程内 Cron / Interval / Once 调度器、自动发现、超时协作取消与 `wrapExecution`（[定时调度](/infra/schedule)） | `.` | `@sunx/core` | — |
| `@sunx/email` | 邮件发送：Memory、Log、Resend、Webhook、可选 SMTP、模板注册与 CRLF 防护（[邮件发送](/infra/email)） | `.`、`./resend`、`./webhook`、`./smtp`、`./testing` | `@sunx/core` | `nodemailer >= 6.9.0`（可选） |
| `@sunx/idempotency` | `@Idempotent` 装饰器、可复用 Bun Redis 连接（Lua + 栅栏令牌）、负载指纹与响应重放（[接口与任务幂等](/ops/idempotency)） | `.`、`./redis`、`./testing` | `@sunx/core`、`@sunx/http` | — |
| `@sunx/resilience` | Timeout、Retry（含 RetryBudget）、CircuitBreaker、Bulkhead、RateLimiter（Memory/Redis）、Fallback、Hedge（[弹性保护](/ops/resilience)） | `.`、`./http`、`./redis`、`./testing` | `@sunx/core` | `@sunx/http`（可选） |

:::tip 运行时基线

全部包面向 **Bun 运行时**，基础能力依赖 `Bun.serve`、`Bun.YAML`、`Bun.file`、`Bun.S3Client`、`Bun.RedisClient` 与 `Bun.cron`；生产环境推荐使用 **Bun `>= 1.4.4`**（`@sunx/schedule`、`@sunx/queue`、`@sunx/idempotency`、`@sunx/resilience` 在 `engines` 中显式声明 `bun >= 1.4.4`），TypeScript peer 基线为 `^7`（`@sunx/transform` 兼容 `>= 5.0.0`）。

:::

## 模块依赖拓扑图

所有包围绕 `@sunx/core` 严格分层，**无循环依赖**；核心包不知道任何上层 HTTP、队列或观测实现的存在：

```text
                        [ 构建 / 预加载期可选开发依赖 ]
                             @sunx/transform
                         (生成 Symbol.for("sunx:deps"))
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         Layer 0 · 微内核（零依赖）                        │
│                               @sunx/core                                │
│    Module / DI · Config · EventBus · Lifecycle · Scope · Logger 契约     │
└────┬────────────┬────────────┬────────────┬────────────┬────────────┬───┘
     │            │            │            │            │            │
     ▼            ▼            ▼            ▼            ▼            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                 Layer 1 · 正交基础设施与协议层（仅依赖 core）              │
│  @sunx/http  @sunx/rpc*  @sunx/cache  @sunx/storage  @sunx/queue        │
│  @sunx/schedule  @sunx/email  @sunx/logger*  @sunx/resilience*          │
│  (* 可选 peer 桥接 @sunx/http / @sunx/queue / @connectrpc/connect)       │
└─────────┬───────────────────────────────────────────────┬───────────────┘
          │                                               │
          ▼                                               ▼
┌─────────────────────────────────────┐   ┌───────────────────────────────┐
│      Layer 2 · HTTP 增强扩展         │   │     Layer 2 · 横切可观测性     │
│  @sunx/openapi   @sunx/idempotency  │   │      @sunx/observability      │
│    (core + http)    (core + http)   │   │ (桥接 http/rpc/cache/schedule/ │
│                                     │   │  storage/queue/email +        │
│                                     │   │  OTel / Prometheus 子路径)     │
└─────────────────────────────────────┘   └───────────────────────────────┘
```

## 子路径导出详单

Sunx 通过严格的 `package.json` `exports` 映射控制公共 API 边界。**切勿深路径导入各包 `src/` 下的内部文件**；所有稳定契约均通过以下根入口或具名子路径导出。

### 核心与编译插件

| 导入路径 | 主要用途 |
|---|---|
| `@sunx/core` | `createApp`、`defineModule`、`@Module`、`@Injectable`、`createToken`、`inject`、`Config`、`loadConfig`、`loadEnvConfig`、`createLogger`、`packageLogger`、`createEventBus`、内建 Token（`LOGGER`/`EVENT_BUS`/`MODULES`/`APPLICATION_LIFECYCLE`）与全部错误类 |
| `@sunx/transform` | `createTransformPlugin()`（供 `Bun.build({ plugins: [...] })` 与 `Bun.plugin(...)` 使用） |
| `@sunx/transform/preload` | `bun --preload @sunx/transform/preload` 及 `bunfig.toml` 零配置预加载入口 |

### Web、RPC 与 API 文档

| 导入路径 | 主要用途 |
|---|---|
| `@sunx/http` | `HttpFactory`、`HttpModule`、`HttpServer`、`serve`、路由装饰器（`@Controller`/`@Get`/`@Post` 等）、`@Middleware`、`@WebSocket`、内置中间件（`cors`/`securityHeaders`/`rateLimit`/`healthCheck`）、`ErrorFilter`、`HttpError` 系列 |
| `@sunx/http/typebox` | TypeBox Schema 适配器（可选依赖 `@sinclair/typebox`；Zod / Valibot / ArkType 直接通过 Standard Schema v1 接入，无需子路径） |
| `@sunx/rpc` | `defineProcedure`、`defineRpcRouter`、`mergeRpcRouters`、`RpcServer`、`createRpcServer`、`RpcModule`、`RpcMiddleware`、`rpcMiddleware`、`createRpcClient`、`createRpcStateKey`、`JsonRpcCodec`、`RPC_CODES`、`RPC_EVENTS` 与 `RpcError` 系列 |
| `@sunx/rpc/connect` | `defineConnectService`、`ConnectServer`、`createConnectServer`、`ConnectModule`、`ConnectMiddleware`、`connectMiddleware`、`isNativeGrpcContentType`、`detectConnectProtocol`（内置零依赖 Connect / gRPC-Web 引擎，支持可选 peer `@connectrpc/connect` 与 `@bufbuild/protobuf`） |
| `@sunx/rpc/testing` | `createTestRpcClient()`、`verifyRpcCodecContract()` |
| `@sunx/openapi` | `OpenApiModule`、文档构建器、OpenAPI 装饰器（`@ApiOperation`/`@ApiResponse`/`@ApiTags` 等）、`OpenApiError` 系列 |
| `@sunx/openapi/scalar` | Scalar 交互式文档渲染器（可选依赖 `@scalar/api-reference`） |
| `@sunx/openapi/swagger` | Swagger UI 渲染器（可选依赖 `swagger-ui-dist`） |
| `@sunx/openapi/testing` | `DOCS_CONTRACT_DOCUMENT`、`verifyDocsRendererContract()` |
| `@sunx/auth` | `defineAuth`、`AuthModule`、`AuthService`、`createAuthService`、`definePolicy`、`matchPermission`、`MemoryAuthStore`、`CacheAuthStore`、`hashPassword`/`verifyPassword`/`needsPasswordRehash`、`signJwt`/`verifyJwt`、ALS 上下文、`AUTH_EVENTS`、`AuthError` 系列 |
| `@sunx/auth/http` | `createHttpAuth`、`httpAuth`、`HttpAuthMiddleware`、`HttpAuthModule`、`@Public`/`@RequireAuth`/`@RequireRoles`/`@RequirePermissions`/`@UsePolicy`、签名 Cookie 与 WebSocket 握手鉴权（可选 peer `@sunx/http`） |
| `@sunx/auth/rpc` | `createRpcAuth`、`rpcAuth`、`rpcAuthMeta`、`getRpcSession`、`requireRpcSession`、`authErrorToRpc`（可选 peer `@sunx/rpc`） |
| `@sunx/auth/redis` | `RedisAuthStore`（基于可复用 Bun `RedisClient` + 原子 Lua 脚本） |
| `@sunx/auth/testing` | `createTestAuth()`、`verifyAuthStoreContract()`、`createFakeRedisAuthClient()` |

:::info CLI 工具

`@sunx/openapi` 提供可执行命令 `sunx-openapi`（映射至 `./src/cli.ts`），可在 CI 流水线中离线导出静态 `openapi.json` / `openapi.yaml` 规范文件，供客户端 SDK 生成或契约 diff 审查使用。

:::

### 可观测性与日志

| 导入路径 | 主要用途 |
|---|---|
| `@sunx/logger` | `createStructuredLogger`、`LoggerModule`、`STRUCTURED_LOGGER`、`ConsoleTransport`、`FileTransport`、`StreamTransport`、`MemoryTransport`、`jsonFormat`、`prettyFormat`、ALS 上下文助手、W3C `traceparent` 编解码、`scheduleTraceWrapper`、`emailTraceHook`、`LoggerError` 系列 |
| `@sunx/logger/http` | `httpLogging()` HTTP 请求结构化日志与链路透传中间件（可选 peer `@sunx/http`） |
| `@sunx/logger/queue` | `queueTraceInterceptor()` 与 `queueLoggingObserver()`（可选 peer `@sunx/queue`） |
| `@sunx/logger/testing` | `createTestLogger()`、`verifyLogTransportContract()` |
| `@sunx/observability` | 聚合导出 `Telemetry` 契约、`safeTelemetry()` 及全部 7 个子系统桥接函数 |
| `@sunx/observability/http` | `httpTelemetry()` HTTP 指标与服务端 Span 桥接 |
| `@sunx/observability/rpc` | `rpcTelemetry()` RPC Unary / Streaming 指标与服务端 Span 桥接 |
| `@sunx/observability/cache` | `cacheTelemetry()` 缓存命中率、耗时与错误桥接 |
| `@sunx/observability/schedule` | `scheduleTelemetry()` 定时任务执行指标与 Span 桥接 |
| `@sunx/observability/storage` | `storageTelemetry()` 对象存储操作耗时、字节数与 Span 桥接 |
| `@sunx/observability/queue` | `queueTelemetry()` 与 `queueEventsTelemetry()` 队列生产/消费链路桥接 |
| `@sunx/observability/email` | `emailTelemetry()` 邮件发送与批量投递观测桥接 |
| `@sunx/observability/otel` | `createOtelTelemetry()`、`createOtelLogContextProvider()`（鸭子类型对接 `@opentelemetry/api`） |
| `@sunx/observability/prometheus` | `createPrometheusTelemetry()`、`PROMETHEUS_CONTENT_TYPE`、`DEFAULT_PROMETHEUS_BUCKETS` |

### 基础设施与高可用

| 导入路径 | 主要用途 |
|---|---|
| `@sunx/cache` | `CacheModule`、`Cache`、`MemoryStore`、`CacheError` 系列、多级缓存与失效契约 |
| `@sunx/cache/testing` | `verifyCacheStoreContract()`、`verifyCacheNotifierContract()` |
| `@sunx/storage` | `StorageModule`、`Storage`、`StorageManager`、`MemoryStorageDriver`、`LocalStorageDriver`、`S3StorageDriver`、`StorageError` 系列 |
| `@sunx/storage/testing` | `verifyStorageDriverContract()` |
| `@sunx/queue` | `QueueModule`、`QueueManager`、`@Processor`、`MemoryQueueDriver`、`QUEUE_EVENTS`、`QueueError` 系列 |
| `@sunx/queue/redis` | `RedisQueueDriver`（基于 Bun 原生 `Bun.RedisClient` + Streams + Lua/EVALSHA） |
| `@sunx/queue/bullmq` | `BullMQQueueDriver`（可选 peer `bullmq >= 5.0.0`） |
| `@sunx/queue/rabbitmq` | `RabbitMQQueueDriver`（可选 peer `amqplib >= 0.10.0`） |
| `@sunx/queue/testing` | `verifyQueueDriverContract()` |
| `@sunx/schedule` | `ScheduleModule`、`Scheduler`、`createScheduler`、`@Cron`/`@Interval`/`@Once`、`CronExpression`、`SCHEDULE_EVENTS`、`ScheduleError` 系列 |
| `@sunx/email` | `EmailModule`、`Mailer`、`MemoryEmailTransport`、`LogEmailTransport`、`EmailError` 系列 |
| `@sunx/email/resend` | `ResendEmailTransport`（基于原生 `fetch`，零第三方依赖） |
| `@sunx/email/webhook` | `WebhookEmailTransport`（基于原生 `fetch`，支持自定义签名与重试） |
| `@sunx/email/smtp` | `SmtpEmailTransport`（可选 peer `nodemailer >= 6.9.0`） |
| `@sunx/email/testing` | `verifyEmailTransportContract()` |
| `@sunx/idempotency` | `IdempotencyModule`、`IdempotencyService`、`@Idempotent`、`MemoryIdempotencyStore`、`IDEMPOTENCY_EVENTS`、`IdempotencyError` 系列 |
| `@sunx/idempotency/redis` | `RedisIdempotencyStore`（基于可复用 Bun `RedisClient` + 4 个原子 Lua 脚本） |
| `@sunx/idempotency/testing` | `createFakeRedisClient()`、`verifyIdempotencyStoreContract()` |
| `@sunx/resilience` | `ResilienceModule`、`ResilienceRegistry`、`Policy` 管线与七大弹性策略、`MemoryRateLimitStore`、`RESILIENCE_EVENTS`、`ResilienceError` 系列 |
| `@sunx/resilience/http` | HTTP 路由弹性保护装饰器与中间件（可选 peer `@sunx/http`） |
| `@sunx/resilience/redis` | `RedisRateLimitStore`（基于可复用 Bun `RedisClient` + 原子 Lua 滑动窗口/令牌桶） |
| `@sunx/resilience/testing` | `verifyRateLimitStoreContract()` |

## 下一步

- 查阅跨包异常层次、事件名与日志字段规范：[错误、事件与日志契约](/reference/conventions)
- 学习如何使用各包 `/testing` 套件与内存替身编写高速确定性测试：[测试与契约验证指南](/reference/testing)
- 深入了解各包底层热路径设计与基准数据：[架构性能与基准数据](/reference/performance)
