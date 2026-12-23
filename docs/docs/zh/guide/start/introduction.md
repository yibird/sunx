# 认识 Sunx

Sunx 是一套专为 **Bun + TypeScript** 打造的模块化后端基础设施框架。它在设计上汲取了 **NestJS 严谨的模块架构** 与 **Dunx 零反射、贴近原生运行时的工程哲学**，并围绕生产级高并发服务补齐了从依赖注入、原生 HTTP/SSE/WebSocket，到结构化日志、可观测性、多级缓存、可靠队列、接口幂等与弹性保护的完整能力。

核心包保持 **零第三方运行时依赖**，让你在享受清晰大型工程边界的同时，不牺牲 Bun 原生性能与代码透明度。

## 设计目标与背景

在 Bun 与现代 TypeScript 生态中，后端团队常常面临两难选择：

- **极简路由框架**（如轻量 HTTP Router）上手快、基准测试亮眼，但一旦项目超过十几个接口、跨越多名开发者，团队就不得不反复手写依赖装配、配置校验、请求级作用域、优雅停机、重试熔断与全链路日志关联，最后演变成一套缺乏约束的“自研微框架”。
- **传统重型企业框架**（如基于 `reflect-metadata` 的经典 DI 框架）拥有完善的模块化心智模型，却深度绑定旧版 `experimentalDecorators`、`emitDecoratorMetadata` 与多层 Node 适配抽象：不仅难以直接享用 Bun 原生 API（`Bun.serve` 路由表、`Bun.YAML`、原生 S3 与 Redis），还把本可在启动期暴露的依赖错误拖延到运行时。

Sunx 的目标很直接：**把清晰、可验证的模块化架构带到 Bun 原生速度上，不引入任何隐式黑魔法。**

## 三大零开销设计原则

### 1. 零 `reflect-metadata`

Sunx 彻底告别全局反射元数据表与 `emitDecoratorMetadata`。依赖关系只有两条透明路径：

- **显式声明**：使用标准类装饰器 `@Injectable(...)`、类静态属性 `static inject = [...]` 或 Provider 级 `inject` 数组，零构建工具也能直接运行。
- **可选编译期分析**：启用 [`@sunxjs/transform`](/guide/core/transform)（基于 OXC 的 AST 插件），在加载或 `Bun.build` 阶段直接从构造函数签名与 `Injected<typeof TOKEN>` 生成静态依赖表。生产产物不依赖任何反射库或 AST 解析器。

### 2. 零 `experimentalDecorators`

`@Module`、`@Injectable`、`@Controller`、`@Get`、`@Post`、`@Middleware`、`@Idempotent` 等全部基于 **TC39 Stage 3 标准装饰器** 实现。你不需要在 `tsconfig.json` 中开启历史遗留的 `experimentalDecorators` 或 `emitDecoratorMetadata`，天然兼容 Bun 与现代 TypeScript 工具链。

### 3. Bun 原生路由表 + Segment Trie 双层分发

`@sunxjs/http` 在启动期将规范静态路由与无重叠 `:param` 路由**直接注册到 Bun 原生 `Bun.serve({ routes })`**，由 Bun 原生路由器完成匹配；重叠参数、通配符、`HEAD` 回退及 `app.inject()` 则由内置的按 Method 分片 **Segment Trie**（`compileRouteMatcher`）无缝接管，同时叠加 Standard Schema 校验、洋葱中间件链与优雅排空。

:::tip 性能不是口号，而是架构副产品

得益于启动期依赖图编译、单态实例槽缓存与零 JS 路由分发，`@sunxjs/core` 单例热读取吞吐可达数亿次/秒，HTTP 请求路径避免多余反射与对象分配。详细对比见 [框架基准测试对比](/reference/benchmarks) 与 [架构性能与调优](/reference/performance)。

:::

## 分层全景架构（22 个正交包）

Sunx 将全部能力拆分为 **22 个职责单一、可按需组合的包**。底层内核不反向依赖任何上层基础设施；每个基础设施包都遵循统一的 `forRoot()` / `forRootAsync()` 接入协议、强类型领域异常体系与标准资源释放约定。

```text
+-----------------------------------------------------------------------------+
|                        业务应用层 (Feature Modules)                          |
|     OrdersModule  |  BillingModule  |  UsersModule  |  NotificationsModule  |
+-----------------------------------------------------------------------------+
                                      │ 仅通过显式 exports 与 DI Token 协作
+-----------------------------------------------------------------------------+
|                   接入与协议层 (Transport & API Contracts)                   |
|        @sunxjs/http (HTTP/SSE/WS)       |     @sunxjs/openapi (OpenAPI 3.1/3.2) |
+-----------------------------------------------------------------------------+
|                    数据与异步基础设施层 (Infrastructure)                      |
|  @sunxjs/cache  |  @sunxjs/storage  |  @sunxjs/queue  |  @sunxjs/schedule  | @sunxjs/email
+-----------------------------------------------------------------------------+
|                可观测性与高可用层 (Observability & Reliability)              |
|  @sunxjs/logger | @sunxjs/observability | @sunxjs/idempotency |  @sunxjs/resilience |
+-----------------------------------------------------------------------------+
|                         微内核层 (Microkernel Core)                          |
|   @sunxjs/core (Module/DI/Scope/Lifecycle/Config/EventBus) | @sunxjs/transform  |
+-----------------------------------------------------------------------------+
|                      运行时底座 (Bun Native Runtime)                         |
|           Bun.serve  |  Bun.YAML  |  Bun.S3  |  Bun.redis  |  Web APIs      |
+-----------------------------------------------------------------------------+
```

### 包矩阵总览

| 分层 | 包名 | 核心职责 | 文档入口 |
|---|---|---|---|
| 微内核 | `@sunxjs/core` | 模块边界、编译期 DI、作用域、6 阶段生命周期、多环境配置、EventBus、诊断图 | [核心概念](/guide/core/concepts) |
| 微内核 | `@sunxjs/transform` | 可选 OXC AST 插件：构造函数与 `Injected<typeof TOKEN>` 无侵入依赖提取 | [编译期无侵入 DI](/guide/core/transform) |
| 工具 | `@sunxjs/cli` | 零运行时依赖脚手架：创建项目、`generate`、`dev`、`build` / `--aot` | [CLI 脚手架](/guide/start/cli) |
| 接入层 | `@sunxjs/http` | 原生 `Bun.serve` 路由 + Segment Trie、Standard Schema 校验、中间件、SSE/WS、`app.inject()` | [HTTP 架构总览](/web/overview) |
| 接入层 | `@sunxjs/openapi` | 全应用自动发现路由与 Schema，生成 OpenAPI 3.1/3.2 文档与 Scalar/Swagger UI | [OpenAPI 文档](/openapi) |
| 接入层 | `@sunxjs/auth` | 多 Realm 认证与鉴权、Session/Token/RBAC 守卫与权限缓存 | [认证与鉴权](/auth) |
| 接入层 | `@sunxjs/rpc` | TypeScript RPC、Connect 与 gRPC-Web 统一过程与拦截器 | [RPC 远程调用](/rpc) |
| 接入层 | `@sunxjs/graphql` | Code-First & Schema-First、TC39 Stage 3 装饰器、DataLoader、复杂度/深度限流、SSE & `graphql-ws` 订阅 | [GraphQL](/graphql) |
| 数据 | `@sunxjs/sql` | 原生 `Bun.SQL`、启动校验、健康检查、命名多连接与 SQL 脱敏追踪 | [SQL](/data/sql) |
| 数据 | `@sunxjs/drizzle` | Drizzle ORM 1.0、`bun-sql/*` & `bun-sqlite`、复用 `@sunxjs/sql`、`DrizzleTransactionHost`、`@Transactional()` | [Drizzle](/data/drizzle) |
| 数据 | `@sunxjs/prisma` | Prisma 8（`@prisma/orm-postgres` / `@prisma/orm-sqlite`）、`PrismaTransactionHost`、`@Transactional()`、错误分类 | [Prisma](/data/prisma) |
| 数据 | `@sunxjs/typeorm` | TypeORM 1.x、TC39 Stage 3 实体装饰器、`BunSqliteDriver`、`@Transactional()` | [TypeORM](/data/typeorm) |
| 数据 | `@sunxjs/cache` | Memory / 远程 Store、O(1) 淘汰、L1+L2 多级缓存、失效通知与 Singleflight | [多级缓存](/data/cache) |
| 基础设施 | `@sunxjs/storage` | 统一对象/文件存储：Memory、原子写 LocalFs、Bun 原生 S3 与多磁盘管理 | [对象存储](/infra/storage) |
| 基础设施 | `@sunxjs/queue` | 可靠后台队列：Memory、Bun 原生 Redis Streams、BullMQ/RabbitMQ、重试与 DLQ | [任务队列](/infra/queue) |
| 基础设施 | `@sunxjs/schedule` | Cron/Interval/Once 自动发现、动态调度、超时与协作式取消 | [定时调度](/infra/schedule) |
| 基础设施 | `@sunxjs/email` | 统一邮件发送：Memory/Log/Resend/Webhook/SMTP、模板与 CRLF 防护 | [邮件发送](/infra/email) |
| 韧性与观测 | `@sunxjs/logger` | 扁平 JSON/Pretty、保留字段冲突保护、敏感脱敏、轮转文件与 ALS 全链路追踪透传 | [结构化日志](/ops/logger) |
| 韧性与观测 | `@sunxjs/observability` | 零依赖 Metrics/Tracing 桥接、OpenTelemetry 适配器与 Prometheus `/metrics` | [指标与追踪](/ops/observability) |
| 韧性与观测 | `@sunxjs/idempotency` | `@Idempotent` 装饰器、Redis 原子 Lua + 栅栏令牌、请求指纹校验与并发等待 | [接口与任务幂等](/ops/idempotency) |
| 韧性与观测 | `@sunxjs/resilience` | Timeout、Retry、CircuitBreaker、Bulkhead、RateLimiter、Fallback、Hedge 七大策略 | [弹性保护策略](/ops/resilience) |
| 测试 | `@sunxjs/testing` | 零依赖测试底座：`Test.createTestingModule()`、模块替换、自动 Mock、链式 HTTP/Cookie 客户端、随机端口 `TestServer`、事件录制与虚拟时钟 | [测试与契约验证](/reference/testing) |

## 生产级设计约定

除了模块化与性能，Sunx 在跨包层面固化了四条生产约束（详见[错误、事件与日志契约](/reference/conventions)）：

1. **启动期快速失败**：缺失 Provider、未导出跨模块依赖、循环依赖、Singleton 捕获 Scoped 依赖、配置 Schema 校验失败，全部在 `app.init()` 阶段以精确的依赖路径报错，绝不把配置缺陷带入线上流量。
2. **结构化稳定契约**：每个包都导出清晰的强类型领域异常类（`instanceof`）与点分事件名常量；业务监控和告警代码直接按异常类型与结构化字段分支，无需脆弱地解析错误文本。
3. **显式资源所有权**：凡是由容器创建的资源，在 `app.close()` 时按逆创建顺序释放并支持 `Symbol.asyncDispose`；凡是外部传入的共享客户端（如外部 Logger、共享 Redis 连接），框架绝不越权关闭。
4. **旁路能力彻底隔离**：日志、诊断回调、指标采集与事件监听器抛出的异常不会击穿业务主链路。

## 适用场景

:::info 非常适合使用 Sunx 的场景

- **中大型 API 服务与微服务群**：多人协作、模块较多，希望通过强制 `exports` 边界防止“意大利面式”跨模块耦合。
- **需要全栈生产配套的 Bun 后端**：除了 HTTP，还需要开箱即用的结构化日志、链路追踪、幂等防重、缓存、定时任务与后台队列，且希望它们共享同一套 DI 与生命周期模型。
- **从 NestJS / Spring Boot 迁移到 Bun 的团队**：保留熟悉的模块化、分层、DI、拦截器/中间件与生命周期心智，同时甩掉 `reflect-metadata` 与重型 Node 适配层包袱。
- **重视自动化测试速度的团队**：借助 `overrides` 与零端口 `app.inject()`，数千个集成测试可在数秒内无端口冲突地并行跑完。

:::

:::warning 可能不必引入整套 Sunx 的场景

- **几十行的一次性脚本或极简 Webhook 转发器**：直接使用 `Bun.serve()` 原生 API 会更轻便。
- **严格锁定非 Bun 运行时（如 Cloudflare Workers / Deno Edge）**：Sunx 面向 Bun 服务端运行时深度优化（依赖 `Bun.serve`、`Bun.YAML` 等原生能力），不以跨所有 Edge 运行时为目标。

:::

## 下一步

- 跟着 [5 分钟快速上手](/guide/start/quick-start)，从零构建一个带 Zod 校验、结构化日志与内存集成测试的订单 API。
- 阅读 [项目结构与分层规范](/guide/start/project-structure)，了解推荐的按业务域组织代码的方式。
- 深入 [模块边界与依赖注入](/guide/core/modules-and-di)，掌握 Sunx 微内核的核心心智模型。
