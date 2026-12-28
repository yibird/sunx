# `sunx-examples`

面向真实使用者视角的 Sunx 独立集成验证工程集。**本目录不加入根仓库 `workspaces`**，其中的 **46 个子目录**（40 个单模块工程 + 6 个真实生产级多模块/多协议/安全攻防/实时协作/ORM 横评/CLI 全链路工程）各自拥有独立的 `package.json`、`tsconfig.json`、`src/index.ts` 与 `test/app.test.ts`，直接从 npm 安装已发布的 `@sunxjs/*@^0.0.5`（零 `file:` 链接、零 `overrides`）。

综合评估报告（含 Round 1 单模块评估 + Round 2 多模块/压测评估 + Round 3 实时通信/后台任务/4-ORM 横评/安全攻防与 `0.0.6-rc` 零 workaround 验证）、踩坑清单与后续迭代路线图见：[EVALUATION.md](./EVALUATION.md)。

## 快速运行

环境要求：Bun `>= 1.5.0`。

```bash
# 运行全部 46 个独立项目（install + typecheck + test）
bun run sunx-examples/verify-all.ts

# 仅验证 6 个真实生产级多模块集成项目
bun run sunx-examples/verify-all.ts --only fullstack-saas,multi-protocol-gateway,cli-and-aot-workflow,realtime-collab-hub,workers-and-data-layer,security-and-contracts

# 输出 JSON 报告
bun run sunx-examples/verify-all.ts --out ./sunx-examples-report.json

# 单独运行某个项目
cd sunx-examples/http
bun install
bun run typecheck
bun test
bun run start
```

## 项目清单（46 / 46 通过）

### 真实场景多模块综合集成（6 个）

| 目录 | 集成范围（npm `^0.0.5`） | 覆盖场景 |
| --- | --- | --- |
| [`fullstack-saas`](./fullstack-saas) | **18+ 个 `@sunxjs/*` 包**（`core`、`http`、`auth`、`drizzle`、`sql`、`cache`、`idempotency`、`resilience`、`queue`、`email`、`storage`、`schedule`、`logger`、`observability`、`openapi` + 7 个 HTTP 中间件） | 多租户 SaaS 订单与计费全链路：密码哈希登录、W3C 追踪脱敏、TypeBox 入参校验与响应裁剪、`@Idempotent` 重放与冲突、Drizzle `@Transactional()` 提交/回滚与 `afterCommit`、Resilience 重试降级、后台 Queue → Storage 发票 + Email 模板投递、L1/L2 Cache + ETag 304、通配符 RBAC、定时对账、OpenAPI SDK 生成、8 子系统 Prometheus 自动埋点 |
| [`multi-protocol-gateway`](./multi-protocol-gateway) | **12 种协议与中间件同端口共存**（REST、`graphql`、`rpc`、`mcp`、`openapi`、`devtools`、SSE、WebSocket + `compress`/`msgpack`/`webhook`/`proxy`） | 同一 DI 单例跨 REST / GraphQL / MCP 共享读写、gzip 与 MessagePack 内容协商、RPC Unary/Stream、Stripe Webhook 验签、反向代理、OpenAPI 与 DevTools 共存、SSE 穿透与 WebSocket 回声 |
| [`cli-and-aot-workflow`](./cli-and-aot-workflow) | `@sunxjs/cli`、`@sunxjs/transform`、`@sunxjs/core`、`@sunxjs/http` | `sunx new` 脚手架、`sunx generate resource` 自动注册模块、`sunx add --list`、`sunx doctor`，以及 `Bun.build({ plugins: [createTransformPlugin()] })` 无 `--preload` 零注解 DI 打包产物直接运行 |
| [`realtime-collab-hub`](./realtime-collab-hub) | `core`、`http`、`storage` + 9 个 HTTP 中间件（`csrf`/`static`/`cache`/`etag`/`health`/`basic-auth`/`cors`/`helmet`/`timing`） | 多房间 WebSocket PubSub 隔离与广播、SSE 背压与 `onAbort` 资源释放、内置签名 Session 轮换与 CSRF 拦截、Multipart 文件上传至 `LocalStorageDriver`、`serveStatic` 路径穿越/点文件防护、Kubernetes `shutdown.drainDelay` 零停机优雅排空（在途 200 / 新流量 503 / `/livez` 200） |
| [`workers-and-data-layer`](./workers-and-data-layer) | `queue`、`schedule`、`cache`、`resilience`、`email`、`testing` + **4 套数据层全量对比**（`sql`/`drizzle`/`prisma`/`typeorm`） | Queue 指数退避重试、`UnrecoverableJobError` 直入 DLQ 与重放、超时 `AbortSignal` 协作取消、`scoped` Processor 每任务销毁、50 并发 Cache `singleflight` 防击穿、Resilience 熔断/舱壁/对冲/限流全矩阵、4 套 ORM 批插/查询/事务回滚实测横评 |
| [`security-and-contracts`](./security-and-contracts) | `auth`（双 Realm）、`idempotency`、`graphql`、`rpc`、`openapi` + 6 个安全边缘中间件（`body-limit`/`ip-filter`/`rate-limit`/`proxy`/`webhook`/`helmet`） | 双 Realm（`user` vs `admin`）令牌隔离、篡改签名 Cookie 拒绝、`kickout()` 即时吊销、通配符 RBAC 防越权、BodyLimit `413`、IP 过滤防 `X-Forwarded-For` 伪造、Webhook HMAC 与防重放窗口、Proxy 302 防 SSRF、GraphQL 深度/自省/错误掩码加固、20 并发幂等竞态（`wait`/`reject`/`422`/`500` 释锁）、端到端强类型 `HttpClient` / RPC 流式取消 / OpenAPI SDK 编译审计 |

### 核心与业务模块（24 个）

| 目录 | 主要包（npm `^0.0.5`） | 覆盖场景 |
| --- | --- | --- |
| [`auth`](./auth) | `@sunxjs/auth`, `@sunxjs/http` | 密码哈希/校验、`defineAuth` 强类型多角色/权限、签名 Cookie、ALS 会话、通配符 RBAC |
| [`cache`](./cache) | `@sunxjs/cache` | L1/L2 多级缓存、`MemoryStore`、`singleflight` 防击穿、`getOrSet` |
| [`cli`](./cli) | `@sunxjs/cli`, `@sunxjs/http` | CLI 程序化/工作流能力验证 |
| [`core`](./core) | `@sunxjs/core`, `zod` | `@Global` 模块、`scoped` / `transient` 销毁、`EventBus`、`loadEnvConfig` + Zod、`graph()`、`retainDevResourceSync` |
| [`devtools`](./devtools) | `@sunxjs/devtools`, `@sunxjs/http` | 本地开发面板挂载 `/__sunx` 及生产禁用保护 |
| [`drizzle`](./drizzle) | `@sunxjs/drizzle`, `@sunxjs/sql`, `drizzle-orm@1.0.0-rc.6` | `drizzleInMemory`、Drizzle 1.0 Relations、`@Transactional()` 提交与回滚 |
| [`email`](./email) | `@sunxjs/email` | 命名模板、HTML 转义防护、`MemoryEmailTransport` |
| [`graphql`](./graphql) | `@sunxjs/graphql`, `@sunxjs/http`, `graphql@17.1.0`, `graphql-ws@6.5.0` | TC39 Stage 3 Code-First `@ObjectType` / `@Resolver` / `@Query` / `@Mutation` / `@Args` |
| [`http`](./http) | `@sunxjs/http`, `@sinclair/typebox@0.34.52`, `zod` | 装饰器与函数式双风格控制器、TypeBox 校验与响应裁剪、Cookie/Session、SSE、WebSocket + PubSub、`defineHttpContract` 类型安全客户端 |
| [`idempotency`](./idempotency) | `@sunxjs/idempotency`, `@sunxjs/http` | `@Idempotent` + `IdempotencyMiddleware` 重放与请求体冲突检测 |
| [`logger`](./logger) | `@sunxjs/logger`, `@sunxjs/http` | `createStructuredLogger`、W3C `traceparent` 透传、敏感字段脱敏、`MemoryTransport` |
| [`mcp`](./mcp) | `@sunxjs/mcp`, `@sunxjs/http`, `zod` | MCP Server 与 Tool/HTTP 传输集成 |
| [`observability`](./observability) | `@sunxjs/observability`, `@sunxjs/http`（+ 临时规避 `@sunxjs/queue`, `@sunxjs/schedule`） | `ObservabilityModule` 自动埋点与 Prometheus 0.0.4 `/metrics` 渲染 |
| [`openapi`](./openapi) | `@sunxjs/openapi`, `@sunxjs/http`, `zod` | OpenAPI 规范生成与接口暴露 |
| [`prisma`](./prisma) | `@sunxjs/prisma`, `@sunxjs/sql`, `@prisma/orm-sqlite@8.0.0-rc.29` | Prisma 8 Contract Builder、`sqlite` 模块生命周期、`prismaCheck` 健康检查与 CRUD |
| [`queue`](./queue) | `@sunxjs/queue` | `@Processor` / `@Process`、`MemoryQueueDriver` 后台入队与消费 |
| [`resilience`](./resilience) | `@sunxjs/resilience`, `@sunxjs/http` | `compose` 组合 `fallback` / `retry` / `circuitBreaker` / `timeout` |
| [`rpc`](./rpc) | `@sunxjs/rpc`, `@sunxjs/http`, `zod` | `defineProcedure` / `defineRpcRouter`、`RpcModule` Unary 与 Stream 端到端调用 |
| [`schedule`](./schedule) | `@sunxjs/schedule` | 定时任务与分布式锁基础能力 |
| [`sql`](./sql) | `@sunxjs/sql` | 原生 `Bun.SQL` SQLite `:memory:`、`onOperation` 观测与 `sanitizeSql` 脱敏 |
| [`storage`](./storage) | `@sunxjs/storage` | 多磁盘配置、原子本地写入、路径穿越拦截、内存磁盘 |
| [`testing`](./testing) | `@sunxjs/testing`, `@sunxjs/http` | `Test.createTestingModule`、`overrideProvider`、零端口 `request()`、虚拟时钟 `TestClock`、事件录制器 |
| [`transform`](./transform) | `@sunxjs/transform`（dev/preload） | `@sunxjs/transform/preload` 零注解构造注入、`transformSource` 构建期源码转换 |
| [`typeorm`](./typeorm) | `@sunxjs/typeorm`, `typeorm@^1.1.4` | TC39 实体装饰器、`forFeature`、`@InjectRepository`、`@Transactional()` |

> **已知 `0.0.5` 发布包缺陷提示**：`observability` 的根入口 `@sunxjs/observability` 静态再导出了 `httpTelemetry`、`scheduleTelemetry`、`queueTelemetry`（它们直接静态 import 了 `@sunxjs/http` / `@sunxjs/schedule` / `@sunxjs/queue`），而 `ObservabilityModule` 目前没有独立子路径导出。因此在 `0.0.5` 中，独立项目必须同时安装 `@sunxjs/queue` 和 `@sunxjs/schedule` 才能避免运行期 `Cannot find module` 报错。详情见 [EVALUATION.md](./EVALUATION.md)。

### HTTP 中间件（16 个）

| 目录 | 包名 | 目录 | 包名 |
| --- | --- | --- | --- |
| [`http-basic-auth`](./http-basic-auth) | `@sunxjs/http-basic-auth` | [`http-helmet`](./http-helmet) | `@sunxjs/http-helmet` |
| [`http-body-limit`](./http-body-limit) | `@sunxjs/http-body-limit` | [`http-ip-filter`](./http-ip-filter) | `@sunxjs/http-ip-filter` |
| [`http-cache`](./http-cache) | `@sunxjs/http-cache` | [`http-msgpack`](./http-msgpack) | `@sunxjs/http-msgpack` |
| [`http-compress`](./http-compress) | `@sunxjs/http-compress` | [`http-proxy`](./http-proxy) | `@sunxjs/http-proxy` |
| [`http-cors`](./http-cors) | `@sunxjs/http-cors` | [`http-rate-limit`](./http-rate-limit) | `@sunxjs/http-rate-limit` |
| [`http-csrf`](./http-csrf) | `@sunxjs/http-csrf` | [`http-static`](./http-static) | `@sunxjs/http-static` |
| [`http-etag`](./http-etag) | `@sunxjs/http-etag` | [`http-timing`](./http-timing) | `@sunxjs/http-timing` |
| [`http-health`](./http-health) | `@sunxjs/http-health` | [`http-webhook`](./http-webhook) | `@sunxjs/http-webhook` |
