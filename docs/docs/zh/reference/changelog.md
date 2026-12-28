# 更新日志（Changelog）

本页记录 `@sunxjs/*` 各版本的发布内容与主要变更。所有 `@sunxjs/*` 包通过 [Changesets](https://github.com/changesets/changesets) 以固定版本组（Fixed Version Group）同步发布，遵循 [语义化版本（SemVer）](https://semver.org/lang/zh-CN/) 与 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范。

完整机器可读记录请见仓库根目录的 [`CHANGELOG.md`](https://github.com/yibird/sunx/blob/master/CHANGELOG.md)。

---

## v0.0.6 — 2026-12-28

[查看 Git 标签 `v0.0.6`](https://github.com/yibird/sunx/releases/tag/v0.0.6)

### 新增

- **`@sunxjs/http`**：新增中间件编译期路由裁剪钩子 `matchRoute?(route: RouteInfo): boolean`（`IdempotencyMiddleware` 与 `HttpAuthMiddleware` 已接入，非目标静态/快路径路由恢复零中间件开销）；为动态 `@WebSocket("/ws/rooms/:id")` 网关的 `UpgradeContext` 与 `SocketContext` 补齐 URI 解码后的 `params`。
- **`@sunxjs/auth`**：`AuthModule.forRealm()` / `forRealmAsync()` 支持 `global?: boolean`，多账号体系可在多模块应用内全局共享。
- **`@sunxjs/idempotency`**：支持 `AUTO_MIDDLEWARE` 自动挂载（排序权重 `150`，严格位于 `HttpAuthMiddleware` `100` 之后），默认开启 `scopeByAuth: true` 按已认证主体隔离幂等键并新增自定义 `scope(ctx)` 与 `autoMount`。
- **易用性对齐**：`@sunxjs/core` `createApp()` 支持 `logger: false`；`@sunxjs/http-body-limit` 补齐同步/异步 `skip`；`@sunxjs/cli` `sunx graph` 支持 `--format <ascii|json|mermaid|dot>`；`@sunxjs/rpc` 支持 `path` 别名；新增 46 个独立消费者验证工程 `sunx-examples/`。

### 变更与优化

- **`@sunxjs/observability`**：彻底移除根入口对可选 peer（`@sunxjs/http`、`@sunxjs/schedule`、`@sunxjs/queue`）的静态运行时导入，并在 `pack:check` 增加零可选 peer 独立安装冒烟门禁。
- **`@sunxjs/graphql`**：`GraphQLMiddleware` 声明 `pathPrefix: server.path` 并优先读取 `ctx.path`，恢复同端口 REST 路由静态/快路径吞吐。
- **`@sunxjs/cli` & `@sunxjs/transform`**：`@sunxjs/transform/preload` 改为幂等注册；`sunx routes` / `sunx graph` 加载模块前自动注册转换插件并在启动/销毁期静默应用 `stdout` 噪音，确保 `--json` 输出纯净。
- **`@sunxjs/devtools` & `@sunxjs/mcp`**：通过零硬依赖跨包符号 `Symbol.for("sunx:openapi:exclude")` 默认从 `@sunxjs/openapi` 文档与 SDK 中排除内部路由（`/__sunx/*`、`/mcp`）。
- **配置 Fail-Closed 收敛**：支持向 `StorageModule.forRoot({ disks })` 直接传入 `StorageDriver`，并补全 `core`、`drizzle`、`cache`、`email`、`graphql`、`resilience`、`http-webhook` 的未知/误配字段急切校验与提示。

### 修复

- 修复 `@sunxjs/http` `unmatchedChain` 忽略 `pathPrefix`/`matchPaths`/`matchMethods` 导致作用域中间件误拦 `/graphql`、`/rpc`、静态资源与反向代理的问题。
- 修复 `@sunxjs/logger/http` `getRequestLogger()` 与 `getRequestTrace()` 在 Schema 校验路由（`HandlerInput`）上返回 `undefined` 的问题。
- 修复 `@sunxjs/queue` 内存驱动唤醒 Worker 时继承生产者 `AsyncLocalStorage`（导致 Drizzle `TransactionFinishedError` 与请求上下文泄漏）的问题。
- 修复 `@sunxjs/openapi` `generateTypeScriptClient()`（含 `tanstackQuery: true`）在严格 `bun check` 下触发 `TS2339` / `TS2698` 且不支持按请求传 `headers` 的问题。
- 修复 `@sunxjs/resilience` `compose()` / `pipeline()` 结合 `fallback` / `retry` / `timeout` 时返回类型退化为 `Promise<unknown>` 的问题。
- 修复 `@sunxjs/observability` Prometheus `prefix` 尾下划线拼接双下划线（`saas__http_*`）、`@sunxjs/core` `useFactory` TS7023 推导与跨模块 `ProviderNotFoundError` 提示，以及 `@sunxjs/testing` `createEventRecorder(existingBus)` 拦截直发 `emit()` 的问题。

---

## v0.0.5 — 2026-12-28

[查看 Git 标签 `v0.0.5`](https://github.com/yibird/sunx/releases/tag/v0.0.5)

### 新增

- **新增 2 个 `@sunxjs/*` 包**，Monorepo 扩展至 **40 个包**：
  - `@sunxjs/devtools` — 开发期可视化检查面板（DI 依赖图、路由表、追踪、定时任务与实时 SSE 日志）。
  - `@sunxjs/mcp` — Model Context Protocol（MCP）服务端支持（DI、Standard Schema 校验、Streamable HTTP 与 stdio 传输）。
- **`@sunxjs/http`**：新增 `cluster`、`pubsub`、`client` 与 `hmr` 能力。
- **`@sunxjs/core`**：新增开发期 HMR 无损资源保留辅助函数。
- **`@sunxjs/schedule`**：新增 Memory、Redis 与 PostgreSQL Advisory 分布式锁。
- **`@sunxjs/openapi`**：新增 TypeScript Fetch SDK 与 TanStack Query 代码生成（`--client`、`--tanstack`）。
- **`@sunxjs/cli`**：新增 `add`、`routes`、`graph` 与 `doctor` 命令及编译自动转换。
- **示例工程**：新增 `saas-api`、`realtime-collab` 与 `monorepo-fullstack` 完整示例。

### 变更与优化

- **`@sunxjs/http` 契约收紧与性能优化**：对齐处理器类型、响应 Schema 与请求结算；收紧路由与中间件类型契约（保留校验后的 `undefined`、拒绝未知路由选项与不匹配元数据、检查中间件上下文与 `next` 协变/逆变）；完善就绪门控与流式资源生命周期管理。
- **CI 与文档**：升级 GitHub Actions（`checkout@v7`、`upload-pages-artifact@v5`、`configure-pages@v6`），根 `bun lint` 忽略独立评测目录 `evaluation/**`，`README.md` / `README.zh-CN.md` 改用 GitHub Pages Logo 直链。

### 修复

- 修复 `@sunxjs/openapi`（`codegen-client.test.ts`）与 `@sunxjs/cli`（`workflow-commands.test.ts`）测试中硬编码的本机路径。

---

## v0.0.4 — 2026-12-24

[查看 Git 标签 `v0.0.4`](https://github.com/yibird/sunx/releases/tag/v0.0.4)

### 新增

- **`@sunxjs/http`**：新增启动 Banner（`HttpModule.forRoot({ banner })` / `HttpFactory.create({ banner })`），在 `NODE_ENV !== "production"` 且 `NODE_ENV !== "test"` 时默认输出简洁的启动信息（`Sunx ready in N ms`、监听地址、Bun 版本、路由/网关数量与当前环境）。

### 变更与优化

- **`@sunxjs/core`**：新增内部类型守卫模块 `internal/is.ts`，并将数值与异步工具整合至 `internal/number.ts` 与 `internal/promise.ts`，统一替换全仓库重复的类型判断与辅助逻辑。
- **`@sunxjs/http`**：
  - 进一步优化热路径派发、中间件链与异步结算。
  - 在 `compileFusedStep`、`buildFusedNativeMiddlewareHandler` 与 `buildIgnoreNextNativeMiddlewareHandler` 中接入 `canElideThis()`，无状态中间件直接调用，消除 `.call(current, ...)` 开销。
  - 清理热路径死代码并采用现代 ES / Bun 运行时高性能 API。
- **`@sunxjs/logger`**：`prettyFormat()` 针对 `http.request.completed` 改为 Go Gin 风格输出（本地时间 `YYYY/MM/DD - HH:MM:SS`、按状态码着色、耗时附带 `ms` 单位、方法对齐与短 `[trace:...]`），并隐藏终端噪音字段 `event` 与 `traceFlags`；JSON 结构化日志格式保持不变。
- **`@sunxjs/cli`**：`sunx new` 默认开启 `transform`（`bunfig.toml` 默认写入顶层与 `[test]` 的 `preload = ["@sunxjs/transform/preload"]`），新增 `--no-transform` 显式关闭选项；精简 `standard` 与 `minimal` 模板 `main.ts` 中与 `HttpServer` 启动日志重复的 `Application is running`。
- **基准测试与文档**：
  - 在 WSL2 Linux（`Bun 1.5.0`、`oha 1.17.0`）上启用 `taskset` 物理核隔离，重新完成 JIT 与 AOT 全量 7 场景 HTTP 基准测试并同步数据快照与文档。
  - `@sunxjs/http` 在 `c = 10 → 32 → 50 → 100` 四档并发下吞吐单调递增（JIT 均值 `67,472 req/s`，AOT 均值 `71,603 req/s`，均为总第 1）。
  - 文档基准图表 `p99 (ms)` 与内存占用（RSS）改为按从低到高排序（越低越好）。

---

## v0.0.3 — 2026-12-23

[查看 Git 标签 `v0.0.3`](https://github.com/yibird/sunx/releases/tag/v0.0.3)

### 新增

- **新增 16 个独立 HTTP 中间件包**，Monorepo 扩展至 **38 个包**：
  - `@sunxjs/http-basic-auth`（HTTP Basic 认证）
  - `@sunxjs/http-body-limit`（请求体大小限制）
  - `@sunxjs/http-cache`（响应缓存与单飞防击穿）
  - `@sunxjs/http-compress`（`zstd` / `br` / `gzip` / `deflate` 压缩）
  - `@sunxjs/http-cors`（CORS 跨域）
  - `@sunxjs/http-csrf`（CSRF 防护）
  - `@sunxjs/http-etag`（ETag 与 `304` 协商缓存）
  - `@sunxjs/http-health`（`/livez` 与 `/readyz` 探针）
  - `@sunxjs/http-helmet`（安全响应头）
  - `@sunxjs/http-ip-filter`（IPv4/IPv6 CIDR 黑白名单）
  - `@sunxjs/http-msgpack`（MessagePack 编解码）
  - `@sunxjs/http-proxy`（流式 HTTP 反向代理）
  - `@sunxjs/http-rate-limit`（限流）
  - `@sunxjs/http-static`（静态文件与 SPA 服务）
  - `@sunxjs/http-timing`（`Server-Timing` 耗时头）
  - `@sunxjs/http-webhook`（Webhook 签名校验）
- **`@sunxjs/http`**：新增可插拔 Store 的 Session 中间件。
- **`@sunxjs/logger`**：增强传输器（Transports）与敏感字段脱敏能力。
- **HTTP 基准测试套件**：扩展至 7 个场景（`GET /hello`、`GET /json`、`GET /users/:id`、`POST /hello`、`POST /json`、`POST /json/large`、`GET /mw`），新增 Hyper 框架对比与 WSL2 `Bun 1.5.0` JIT/AOT 快照。

### 变更与优化

- **`@sunxjs/http` 热路径重构**：移除热路径类上的 ES `#private` 字段；将 `RequestContext` 收缩为 6 个内联槽位并外联冷初始化以适配 JSC FTL 标量替换；融合原生中间件池；特化 `AsyncFunction` 处理器与步骤；对无状态路由处理器省略 `this` 绑定。
- **API 标准化**：`Input` 类型重命名为 `RouteContext`；全仓库时间配置项统一去掉冗余的 `Ms` 后缀（统一以毫秒数字表示）；通过 `@sunxjs/core/internal` 共享内部辅助工具。
- **CLI 与文档**：标准模板目录由 `modules` 重命名为 `features`；重组文档站指南与中间件集合章节。

---

## v0.0.2 — 2026-12-21

[查看 Git 标签 `v0.0.2`](https://github.com/yibird/sunx/releases/tag/v0.0.2)

### 新增

- **新增 7 个 `@sunxjs/*` 包**，Monorepo 扩展至 **22 个包**：
  - `@sunxjs/sql` — Bun 原生 SQL 连接池与查询工具。
  - `@sunxjs/drizzle` — Drizzle ORM 1.0 集成，支持共享连接池与 `@Transactional()`。
  - `@sunxjs/prisma` — Prisma 8 集成。
  - `@sunxjs/typeorm` — TypeORM 集成。
  - `@sunxjs/graphql` — 代码优先与 Schema 优先 GraphQL 模块。
  - `@sunxjs/testing` — 测试模块构建器与真实 HTTP/WebSocket 测试服务。
  - `@sunxjs/cli` — 脚手架、代码生成、启动与构建 CLI 工具。
- **`@sunxjs/observability`**：新增 SQL 桥接与自动埋点支持。
- **AOT 基准测试**：新增 HTTP AOT 编译模式基准测试与文档。

### 变更

- **运行时要求**：全仓库与所有 `@sunxjs/*` 包要求 `Bun >= 1.5.0`（同步更新 `engines.bun`、`@types/bun` 及 CI/发布工作流）。
- **工具链迁移**：使用 Bun 1.5 内置的 `bun fmt` 与 `bun lint`（配置于 `bunfig.toml`）替换 `vite-plus`。
- **核心与生态升级**：升级 `@sunxjs/core` DI 元数据、配置、生命周期与模块设计；升级 `@sunxjs/http` 路由、校验、响应 Schema 与服务端；同步升级 `auth`、`rpc`、`graphql`、`openapi`、`sql`、`drizzle`、`prisma`、`typeorm`、`logger`、`cli`、`testing` 及基础设施遥测能力。

---

## v0.0.1 — 2026-12-15

[查看 Git 标签 `v0.0.1`](https://github.com/yibird/sunx/releases/tag/v0.0.1)

### 新增

首个 1.0 前公开版本（目标运行时 `Bun >= 1.4.4`），发布 **15 个 `@sunxjs/*` 包**：

- `@sunxjs/core` — 零反射 DI 容器、严格模块边界、12-Factor 配置、生命周期钩子、作用域与事件总线。
- `@sunxjs/transform` — 可选的 OXC 驱动 Bun preload/build 插件，具备零依赖词法快路径。
- `@sunxjs/http` — Bun 原生 HTTP 服务（原生路由表 + Segment Trie、洋葱中间件、三态惰性请求追踪、Standard Schema 校验、SSE 与 WebSocket）。
- `@sunxjs/rpc` — 双模式 TypeScript RPC（Unary + SSE 流式）与 Connect / gRPC-Web 协议支持。
- `@sunxjs/openapi` — OpenAPI 3.1/3.2 文档生成器、Scalar / Swagger 渲染器与 `sunx-openapi` CLI。
- `@sunxjs/auth` — 多域认证与授权（Stateful / JWT / Hybrid-JWT 会话、多端并发与踢下线、通配 RBAC 与策略、HTTP/RPC/Redis 适配器）。
- `@sunxjs/cache` — O(1) LRU 内存存储、多级缓存、Singleflight 与跨实例失效通知。
- `@sunxjs/storage` — 统一内存、本地文件系统与 Bun 原生 S3 对象存储。
- `@sunxjs/queue` — Memory、Redis Streams、BullMQ 与 RabbitMQ 任务队列（重试、死信队列与拦截器）。
- `@sunxjs/schedule` — Cron、Interval 与一次性定时任务调度（支持协作式取消）。
- `@sunxjs/email` — Memory、Log、Resend、Webhook 与可选 SMTP 传输器（模板渲染与 CRLF 防护）。
- `@sunxjs/logger` — 零依赖结构化日志（脱敏、文件轮转、`AsyncLocalStorage` 上下文及 HTTP/Queue 桥接）。
- `@sunxjs/observability` — 零依赖遥测桥接、OpenTelemetry 适配器与 Prometheus 导出器。
- `@sunxjs/idempotency` — `@Idempotent` HTTP 中间件与编程式幂等（Memory / Redis 存储）。
- `@sunxjs/resilience` — 超时、重试与重试预算、熔断器、舱壁隔离、内存/Redis 限流、降级与对冲策略。
