# 包矩阵与导出清单

Sunx 采用**微内核 + 正交基础设施包 + 按需中间件包**架构，共包含 **36 个独立包**（`packages/*` 下 22 个核心与基础设施模块 + `middlewares/*` 下 14 个按需安装的 HTTP 中间件包）。除可选构建期插件 `@sunxjs/transform` 依赖 `oxc-parser` 外，其余核心与基础设施包均尽量保持零第三方运行时依赖；任何可选外部生态集成（TypeBox、ConnectRPC / Protobuf、GraphQL、Drizzle、Prisma、TypeORM、Scalar、Swagger UI、BullMQ、RabbitMQ、Nodemailer）均隔离在独立的子路径导出与可选 `peerDependencies` 中，未引入时不会进入依赖树或构建产物。

## 36 包全景矩阵

| 包 | 核心职责与文档 | 子路径导出 | 运行时依赖 | 可选 Peer 依赖 / CLI |
|---|---|---|---|---|
| `@sunxjs/cli` | 零依赖脚手架与开发 CLI：`new`、`generate`、`start`、`dev`、`build`、`info`（[CLI 脚手架](/guide/start/cli)） | `.` | **无（零依赖）** | CLI：`sunx`（`bunx @sunxjs/cli new <name>`） |
| `@sunxjs/core` | 模块边界、编译期 DI、多环境配置、`EventBus`、生命周期、作用域与基础 `Logger`（[核心概念](/guide/core/concepts)） | `.` | **无（零依赖）** | — |
| `@sunxjs/transform` | 可选 Bun 构建/预加载插件：静态分析构造函数与 `Injected<typeof TOKEN>`（[Transform](/guide/core/transform)） | `.`、`./preload` | `oxc-parser`（仅构建/预加载期，建议安装为 `devDependencies`） | `@types/bun >= 1.5.0`、`typescript >= 5.0.0` |
| `@sunxjs/http` | 原生 `Bun.serve` 路由、Controller、内置 Cookie 与 Session、中间件管线、校验、SSE、WebSocket、`app.inject()`（[HTTP 总览](/web/overview)） | `.`、`./typebox` | `@sunxjs/core` | `@sinclair/typebox >= 0.34.0`（可选） |
| `@sunxjs/http-cors` | 按需安装的 CORS 与 `OPTIONS` 预检中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-csrf` | 按需安装的 Fetch Metadata、`Origin`/`Referer` 与双提交 Cookie CSRF 防护（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-helmet` | 按需安装的 HTTP 安全响应头中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-rate-limit` | 按需安装的固定窗口限流中间件，内置有界 LRU 内存存储（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-body-limit` | 按需安装的请求体大小限制中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-etag` | 按需安装的 RFC 9110 SHA-256 ETag 与 `304` 条件协商中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-health` | 按需安装的 K8s `/livez` 与 `/readyz` 探针中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-timing` | 按需安装的亚微秒级 `Bun.nanoseconds()` 标准 `Server-Timing` 中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-static` | 按需安装的 `Bun.file()` 零拷贝静态文件与 SPA 托管中间件（[静态文件](/web/static-files)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-msgpack` | 按需安装的 `application/msgpack` 负载解码与响应协商中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-compress` | 按需安装的 Bun 1.5 原生 `zstd` / `br` / `gzip` / `deflate` 响应压缩中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-ip-filter` | 按需安装的纳秒级 IPv4/IPv6 CIDR 掩码黑白名单过滤中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-webhook` | 按需安装的 `timingSafeEqual` 原始字节 Webhook 验签、密钥轮换与防重放中间件（[HTTP 中间件](/web/middleware-and-errors)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-proxy` | 按需安装的 Bun 原生 `fetch()` 零缓冲流式反向代理与 API 网关中间件（[反向代理](/middlewares/proxy)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-cache` | 按需安装的 `stale-while-revalidate` 响应缓存、弱 ETag/`304`、Single-Flight 防击穿与 `bun:sqlite` 持久化中间件（[SWR 响应缓存](/middlewares/cache)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/http-basic-auth` | 按需安装的启动期 SHA-256 预哈希与防用户枚举 `timingSafeEqual` HTTP 基本身份验证中间件（[Basic Auth](/middlewares/basic-auth)） | `.` | **无（零依赖）** | `@sunxjs/http` |
| `@sunxjs/rpc` | 双模式 RPC：零依赖端到端类型安全 TS RPC（Unary + SSE 流式）与 Connect / gRPC-Web 协议支持（[RPC](/rpc)） | `.`、`./connect`、`./testing` | `@sunxjs/core` | `@sunxjs/http`（可选）、`@connectrpc/connect >= 2.0.0`（可选）、`@bufbuild/protobuf >= 2.0.0`（可选） |
| `@sunxjs/graphql` | 生产级 GraphQL：Code-First & Schema-First、TC39 Stage 3 装饰器、DataLoader、LRU 文档缓存、深度/复杂度限制、SSE & `graphql-ws`（[GraphQL](/graphql)） | `.` | `@sunxjs/core` | `graphql ^16.8.1 || ^17.0.0`、`graphql-ws`（可选）、`@sunxjs/http`（可选） |
| `@sunxjs/openapi` | 全应用路由自动发现、OpenAPI 3.1/3.2 文档生成、Scalar / Swagger UI 渲染（[OpenAPI](/openapi)） | `.`、`./scalar`、`./swagger`、`./testing` | `@sunxjs/core`、`@sunxjs/http` | `@scalar/api-reference ^1.68.0`（可选）、`swagger-ui-dist ^5.32.14`（可选）；CLI：`sunx-openapi` |
| `@sunxjs/auth` | 多账号体系隔离、Stateful/JWT/Hybrid-JWT、双超时滑动续期、多端顶人/踢人、通配符 RBAC 与资源 Policy、Bun 密码学原语（[认证与鉴权](/auth)） | `.`、`./http`、`./rpc`、`./graphql`、`./redis`、`./testing` | `@sunxjs/core` | `@sunxjs/http`（可选）、`@sunxjs/rpc`（可选）、`@sunxjs/graphql`（可选）、`@sunxjs/cache`（可选） |
| `@sunxjs/logger` | 扁平 JSON / Pretty 结构化日志、脱敏、轮转文件传输、`AsyncLocalStorage` 与 W3C 链路透传（[结构化日志](/ops/logger)） | `.`、`./http`、`./queue`、`./testing` | `@sunxjs/core` | `@sunxjs/http`（可选）、`@sunxjs/queue`（可选） |
| `@sunxjs/observability` | 11 大子系统 Metrics/Tracing 桥接（含自动装配）、鸭子类型 OTel 适配与 Prometheus 0.0.4 导出（[指标与追踪](/ops/observability)） | `.`、`./http`、`./rpc`、`./sql`、`./auth`、`./cache`、`./schedule`、`./storage`、`./queue`、`./email`、`./idempotency`、`./resilience`、`./otel`、`./prometheus` | `@sunxjs/core` | `@sunxjs/http`、`@sunxjs/rpc`、`@sunxjs/sql`、`@sunxjs/auth`、`@sunxjs/cache`、`@sunxjs/schedule`、`@sunxjs/storage`、`@sunxjs/queue`、`@sunxjs/email`、`@sunxjs/idempotency`、`@sunxjs/resilience`（均为可选 peer；OTel 按鸭子类型对接 `@opentelemetry/api`） |
| `@sunxjs/sql` | 原生 `Bun.SQL`、连接校验、健康检查、命名多连接、单遍脱敏追踪与跨 ORM 共享事务/错误分类原语（[SQL](/data/sql)） | `.` | `@sunxjs/core` | — |
| `@sunxjs/drizzle` | Drizzle ORM 1.0 集成、Bun 原生驱动、复用 `@sunxjs/sql` 连接池与事务原语、SQLite 串行队列、`@Transactional()` 与 `drizzleInMemory()`（[Drizzle](/data/drizzle)） | `.` | `@sunxjs/core`、`@sunxjs/sql` | `drizzle-orm`（`1.0.0-rc.6` / `^1.0.0`） |
| `@sunxjs/prisma` | Prisma 8（contract-based）集成、`@prisma/orm-postgres` / `@prisma/orm-sqlite` 惰性加载、`@Transactional()`、错误分类与健康检查（[Prisma](/data/prisma)） | `.` | `@sunxjs/core` | `@prisma/orm-postgres >= 8.0.0-rc.1`（可选）、`@prisma/orm-sqlite >= 8.0.0-rc.1`（可选）、`@sunxjs/sql`（可选） |
| `@sunxjs/typeorm` | TypeORM 1.x 集成、TC39 Stage 3 装饰器、`BunSqliteDriver`、SQLite 串行队列与 `@Transactional()`（[TypeORM](/data/typeorm)） | `.` | `@sunxjs/core` | `typeorm` |
| `@sunxjs/cache` | L1/L2 多级缓存、O(1) LRU `MemoryStore`、Singleflight、代际失效与批量读写（[多级缓存](/data/cache)） | `.`、`./testing` | `@sunxjs/core` | — |
| `@sunxjs/storage` | 统一对象/文件存储：Memory、LocalFs（原子写/软链防护）、Bun 原生 S3、多磁盘管理（[对象存储](/infra/storage)） | `.`、`./testing` | `@sunxjs/core` | — |
| `@sunxjs/queue` | 后台任务队列：Memory、Bun 原生 Redis Streams（Lua/EVALSHA）、BullMQ、RabbitMQ、DLQ（[任务队列](/infra/queue)） | `.`、`./redis`、`./bullmq`、`./rabbitmq`、`./testing` | `@sunxjs/core` | `bullmq >= 5.0.0`（可选）、`amqplib >= 0.10.0`（可选） |
| `@sunxjs/schedule` | 进程内 Cron / Interval / Once 调度器、自动发现、超时协作取消与 `wrapExecution`（[定时调度](/infra/schedule)） | `.` | `@sunxjs/core` | — |
| `@sunxjs/email` | 邮件发送：Memory、Log、Resend、Webhook、可选 SMTP、模板注册与 CRLF 防护（[邮件发送](/infra/email)） | `.`、`./resend`、`./webhook`、`./smtp`、`./testing` | `@sunxjs/core` | `nodemailer >= 6.9.0`（可选） |
| `@sunxjs/idempotency` | `@Idempotent` 装饰器、可复用 Bun Redis 连接（Lua + 栅栏令牌）、负载指纹与响应重放（[接口与任务幂等](/ops/idempotency)） | `.`、`./redis`、`./testing` | `@sunxjs/core`、`@sunxjs/http` | — |
| `@sunxjs/resilience` | Timeout、Retry（含 RetryBudget）、CircuitBreaker、Bulkhead、RateLimiter（Memory/Redis）、Fallback、Hedge（[弹性保护](/ops/resilience)） | `.`、`./http`、`./redis`、`./testing` | `@sunxjs/core` | `@sunxjs/http`（可选） |
| `@sunxjs/testing` | 零依赖测试底座：`Test.createTestingModule()`、`overrideModule()`、自动 Mock、零端口 `request()`/`agent()`、随机端口 `TestServer`、事件录制与虚拟时钟（[测试与契约验证](/reference/testing)） | `.` | `@sunxjs/core` | `@sunxjs/http`（可选） |

:::tip 运行时基线

全部包面向 **Bun 运行时**，基础能力依赖 `Bun.serve`、`Bun.YAML`、`Bun.file`、`Bun.S3Client`、`Bun.RedisClient` 与 `Bun.cron`；生产环境要求 **Bun `>= 1.5.0`**（全部 22 个 `@sunxjs/*` 包均在 `engines` 中显式声明 `bun >= 1.5.0`）。

:::

## 模块依赖拓扑图

所有包围绕 `@sunxjs/core` 严格分层，**无循环依赖**；核心包不知道任何上层 HTTP、队列或观测实现的存在：

```text
                        [ 构建 / 预加载期可选开发依赖 ]
                             @sunxjs/transform
                         (生成 Symbol.for("sunx:deps"))
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         Layer 0 · 微内核（零依赖）                        │
│                               @sunxjs/core                                │
│    Module / DI · Config · EventBus · Lifecycle · Scope · Logger 契约     │
└────┬────────────┬────────────┬────────────┬────────────┬────────────┬───┘
     │            │            │            │            │            │
     ▼            ▼            ▼            ▼            ▼            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                 Layer 1 · 正交基础设施与协议层（仅依赖 core）              │
│  @sunxjs/http  @sunxjs/rpc*  @sunxjs/cache  @sunxjs/storage  @sunxjs/queue        │
│  @sunxjs/schedule  @sunxjs/email  @sunxjs/logger*  @sunxjs/resilience*          │
│  (* 可选 peer 桥接 @sunxjs/http / @sunxjs/queue / @connectrpc/connect)       │
└─────────┬───────────────────────────────────────────────┬───────────────┘
          │                                               │
          ▼                                               ▼
┌─────────────────────────────────────┐   ┌───────────────────────────────┐
│      Layer 2 · HTTP 增强扩展         │   │     Layer 2 · 横切可观测性     │
│  @sunxjs/openapi   @sunxjs/idempotency  │   │      @sunxjs/observability      │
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
| `@sunxjs/core` | `createApp`、`defineModule`、`@Module`、`@Injectable`、`createToken`、`inject`、`Config`、`loadConfig`、`loadEnvConfig`、`createLogger`、`packageLogger`、`createEventBus`、内建 Token（`LOGGER`/`EVENT_BUS`/`MODULES`/`APPLICATION_LIFECYCLE`）与全部错误类 |
| `@sunxjs/transform` | `createTransformPlugin()`（供 `Bun.build({ plugins: [...] })` 与 `Bun.plugin(...)` 使用） |
| `@sunxjs/transform/preload` | `bun --preload @sunxjs/transform/preload` 及 `bunfig.toml` 零配置预加载入口 |

### Web、RPC 与 API 文档

| 导入路径 | 主要用途 |
|---|---|
| `@sunxjs/http` | `HttpFactory`、`HttpModule`、`HttpServer`、路由装饰器（`@Controller`/`@Get`/`@Post` 等）、`@Middleware`、`@WebSocket`、`CookieJar`、`HttpSession`、`MemorySessionStore`、`getSession`、`ErrorFilter`、`HttpError` 系列 |
| `@sunxjs/http/typebox` | TypeBox Schema 适配器（可选依赖 `@sinclair/typebox`；Zod / Valibot / ArkType 直接通过 Standard Schema v1 接入，无需子路径） |
| `@sunxjs/http-cors` / `-csrf` / `-helmet` / `-rate-limit` / `-body-limit` / `-etag` / `-cache` / `-basic-auth` / `-health` / `-timing` / `-static` / `-msgpack` / `-compress` / `-ip-filter` / `-webhook` / `-proxy` | 16 个按需安装的零依赖官方 HTTP 中间件包：`cors()`、`csrf()`、`helmet()`、`rateLimit()`、`bodyLimit()`、`etag()`、`cache()`、`basicAuth()`、`health()`、`timing()`、`serveStatic()`、`msgpack()`、`compress()`、`ipFilter()`、`webhook()`、`proxy()` |
| `@sunxjs/rpc` | `defineProcedure`、`defineRpcRouter`、`mergeRpcRouters`、`RpcServer`、`createRpcServer`、`RpcModule`、`RpcMiddleware`、`rpcMiddleware`、`createRpcClient`、`createRpcStateKey`、`JsonRpcCodec`、`RPC_CODES`、`RPC_EVENTS` 与 `RpcError` 系列 |
| `@sunxjs/rpc/connect` | `defineConnectService`、`ConnectServer`、`createConnectServer`、`ConnectModule`、`ConnectMiddleware`、`connectMiddleware`、`isNativeGrpcContentType`、`detectConnectProtocol`（内置零依赖 Connect / gRPC-Web 引擎，支持可选 peer `@connectrpc/connect` 与 `@bufbuild/protobuf`） |
| `@sunxjs/rpc/testing` | `createTestRpcClient()`、`verifyRpcCodecContract()` |
| `@sunxjs/graphql` | `GraphQLModule`、`GraphQLServer`、`GraphQLSchemaHost`、`GraphQLMiddleware`、`@ObjectType`/`@InputType`/`@InterfaceType`/`@Field`/`@Resolver`/`@Query`/`@Mutation`/`@Subscription`/`@ResolveField`/`@Args`、`PartialType`/`PickType`/`OmitType`/`IntersectionType`、`PubSub`、`defineLoader`、`Loader`、`depthLimit`、`complexityLimit`、`DocumentCache`、`createGraphQLWsHandler`、`GRAPHQL_EVENTS` |
| `@sunxjs/openapi` | `OpenApiModule`、文档构建器、OpenAPI 装饰器（`@ApiOperation`/`@ApiResponse`/`@ApiTags` 等）、`OpenApiError` 系列 |
| `@sunxjs/openapi/scalar` | Scalar 交互式文档渲染器（可选依赖 `@scalar/api-reference`） |
| `@sunxjs/openapi/swagger` | Swagger UI 渲染器（可选依赖 `swagger-ui-dist`） |
| `@sunxjs/openapi/testing` | `DOCS_CONTRACT_DOCUMENT`、`verifyDocsRendererContract()` |
| `@sunxjs/auth` | `defineAuth`、`AuthModule`、`AuthService`、`createAuthService`、`definePolicy`、`matchPermission`、`MemoryAuthStore`、`CacheAuthStore`、`hashPassword`/`verifyPassword`/`needsPasswordRehash`、`signJwt`/`verifyJwt`、ALS 上下文、`AUTH_EVENTS`、`AuthError` 系列 |
| `@sunxjs/auth/http` | `createHttpAuth`、`httpAuth`、`HttpAuthMiddleware`、`HttpAuthModule`、`@Public`/`@RequireAuth`/`@RequireRoles`/`@RequirePermissions`/`@UsePolicy`、签名 Cookie 与 WebSocket 握手鉴权（可选 peer `@sunxjs/http`） |
| `@sunxjs/auth/rpc` | `createRpcAuth`、`rpcAuth`、`rpcAuthMeta`、`getRpcSession`、`requireRpcSession`、`authErrorToRpc`（可选 peer `@sunxjs/rpc`） |
| `@sunxjs/auth/graphql` | `createGraphQLAuth`、`authErrorToGraphQL`、`getGraphQLSession`、`requireGraphQLSession`（可选 peer `@sunxjs/graphql`） |
| `@sunxjs/auth/redis` | `RedisAuthStore`（基于可复用 Bun `RedisClient` + 原子 Lua 脚本） |
| `@sunxjs/auth/testing` | `createTestAuth()`、`verifyAuthStoreContract()`、`createFakeRedisAuthClient()` |

:::info CLI 工具

`@sunxjs/openapi` 提供可执行命令 `sunx-openapi`（映射至 `./src/cli.ts`），可在 CI 流水线中离线导出静态 `openapi.json` / `openapi.yaml` 规范文件，供客户端 SDK 生成或契约 diff 审查使用。

:::

### 可观测性与日志

| 导入路径 | 主要用途 |
|---|---|
| `@sunxjs/logger` | `createStructuredLogger`、`LoggerModule`、`STRUCTURED_LOGGER`、`ConsoleTransport`、`FileTransport`、`StreamTransport`、`MemoryTransport`、`jsonFormat`、`prettyFormat`、ALS 上下文助手、W3C `traceparent` 编解码、`scheduleTraceWrapper`、`emailTraceHook`、`LoggerError` 系列 |
| `@sunxjs/logger/http` | `httpLogging()` HTTP 请求结构化日志与链路透传中间件（可选 peer `@sunxjs/http`） |
| `@sunxjs/logger/queue` | `queueTraceInterceptor()` 与 `queueLoggingObserver()`（可选 peer `@sunxjs/queue`） |
| `@sunxjs/logger/testing` | `createTestLogger()`、`verifyLogTransportContract()` |
| `@sunxjs/observability` | 聚合导出 `Telemetry` 契约、`safeTelemetry()`、`ObservabilityModule`（默认 `global: true`、`autoInstrument: true`）及全部 11 个子系统桥接函数 |
| `@sunxjs/observability/http` | `httpTelemetry()` HTTP 指标与服务端 Span 桥接 |
| `@sunxjs/observability/rpc` | `rpcTelemetry()` RPC Unary / Streaming 指标与服务端 Span 桥接 |
| `@sunxjs/observability/sql` | `sqlTelemetry()` SQL 低基数指标与脱敏 `db.statement` Span 桥接 |
| `@sunxjs/observability/auth` | `authTelemetry()` 认证/鉴权事件指标与 Span 桥接 |
| `@sunxjs/observability/cache` | `cacheTelemetry()` 缓存命中率、耗时与错误桥接 |
| `@sunxjs/observability/schedule` | `scheduleTelemetry()` 定时任务执行指标与 Span 桥接 |
| `@sunxjs/observability/storage` | `storageTelemetry()` 对象存储操作耗时、字节数与 Span 桥接 |
| `@sunxjs/observability/queue` | `queueTelemetry()` 与 `queueEventsTelemetry()` 队列生产/消费链路桥接 |
| `@sunxjs/observability/email` | `emailTelemetry()` 邮件发送与批量投递观测桥接 |
| `@sunxjs/observability/idempotency` | `idempotencyTelemetry()` 幂等命中/重放/冲突指标与 Span 桥接 |
| `@sunxjs/observability/resilience` | `resilienceTelemetry()` 熔断/重试/限流/舱壁弹性策略指标桥接 |
| `@sunxjs/observability/otel` | `createOtelTelemetry()`、`createOtelLogContextProvider()`（鸭子类型对接 `@opentelemetry/api`） |
| `@sunxjs/observability/prometheus` | `createPrometheusTelemetry()`、`PROMETHEUS_CONTENT_TYPE`、`DEFAULT_PROMETHEUS_BUCKETS` |

### 基础设施与高可用

| 导入路径 | 主要用途 |
|---|---|
| `@sunxjs/cache` | `CacheModule`、`Cache`、`MemoryStore`、`CacheError` 系列、多级缓存与失效契约 |
| `@sunxjs/drizzle` | `DrizzleModule`、`@InjectDrizzle`、`@InjectTransactionHost`、`@Transactional`、`DrizzleTransactionHost`、`bunSqlOf`、`classifySqlError`、`drizzleCheck`、`drizzleInMemory`、`DRIZZLE_EVENTS` |
| `@sunxjs/prisma` | `PrismaModule`、`@InjectPrisma`、`@InjectTransactionHost`、`@Transactional`、`PrismaTransactionHost`、`classifyPrismaError`、`prismaErrors`、`prismaCheck`、`PRISMA_EVENTS` |
| `@sunxjs/cache/testing` | `verifyCacheStoreContract()`、`verifyCacheNotifierContract()` |
| `@sunxjs/storage` | `StorageModule`、`Storage`、`StorageManager`、`MemoryStorageDriver`、`LocalStorageDriver`、`S3StorageDriver`、`StorageError` 系列 |
| `@sunxjs/storage/testing` | `verifyStorageDriverContract()` |
| `@sunxjs/queue` | `QueueModule`、`QueueManager`、`@Processor`、`MemoryQueueDriver`、`QUEUE_EVENTS`、`QueueError` 系列 |
| `@sunxjs/queue/redis` | `RedisQueueDriver`（基于 Bun 原生 `Bun.RedisClient` + Streams + Lua/EVALSHA） |
| `@sunxjs/queue/bullmq` | `BullMQQueueDriver`（可选 peer `bullmq >= 5.0.0`） |
| `@sunxjs/queue/rabbitmq` | `RabbitMQQueueDriver`（可选 peer `amqplib >= 0.10.0`） |
| `@sunxjs/queue/testing` | `verifyQueueDriverContract()` |
| `@sunxjs/schedule` | `ScheduleModule`、`Scheduler`、`createScheduler`、`@Cron`/`@Interval`/`@Once`、`CronExpression`、`SCHEDULE_EVENTS`、`ScheduleError` 系列 |
| `@sunxjs/email` | `EmailModule`、`Mailer`、`MemoryEmailTransport`、`LogEmailTransport`、`EmailError` 系列 |
| `@sunxjs/email/resend` | `ResendEmailTransport`（基于原生 `fetch`，零第三方依赖） |
| `@sunxjs/email/webhook` | `WebhookEmailTransport`（基于原生 `fetch`，支持自定义签名与重试） |
| `@sunxjs/email/smtp` | `SmtpEmailTransport`（可选 peer `nodemailer >= 6.9.0`） |
| `@sunxjs/email/testing` | `verifyEmailTransportContract()` |
| `@sunxjs/idempotency` | `IdempotencyModule`、`IdempotencyService`、`@Idempotent`、`MemoryIdempotencyStore`、`IDEMPOTENCY_EVENTS`、`IdempotencyError` 系列 |
| `@sunxjs/idempotency/redis` | `RedisIdempotencyStore`（基于可复用 Bun `RedisClient` + 4 个原子 Lua 脚本） |
| `@sunxjs/idempotency/testing` | `createFakeRedisClient()`、`verifyIdempotencyStoreContract()` |
| `@sunxjs/resilience` | `ResilienceModule`、`ResilienceRegistry`、`Policy` 管线与七大弹性策略、`MemoryRateLimitStore`、`RESILIENCE_EVENTS`、`ResilienceError` 系列 |
| `@sunxjs/resilience/http` | HTTP 路由弹性保护装饰器与中间件（可选 peer `@sunxjs/http`） |
| `@sunxjs/resilience/redis` | `RedisRateLimitStore`（基于可复用 Bun `RedisClient` + 原子 Lua 滑动窗口/令牌桶） |
| `@sunxjs/resilience/testing` | `verifyRateLimitStoreContract()` |

### 测试工具

| 导入路径 | 主要用途 |
|---|---|
| `@sunxjs/testing` | `Test`、`TestingModuleBuilder`、`createTestingModule`、`createTestApp`、`request`、`createTestAgent`、`TestRequest`、`createTestServer`、`createEventRecorder`、`TEST_CLOCK`、`createTestClock`、`createSpy`、`createAutoMock`、`createAutoMocker`、`TestingError` / `TestingConfigurationError` / `TestingAssertionError` |

## 下一步

- 查阅跨包异常层次、事件名与日志字段规范：[错误、事件与日志契约](/reference/conventions)
- 学习如何使用各包 `/testing` 套件与内存替身编写高速确定性测试：[测试与契约验证指南](/reference/testing)
- 深入了解各包底层热路径设计与基准数据：[架构性能与基准数据](/reference/performance)
