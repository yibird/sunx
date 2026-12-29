<div align="center">
  <a href="https://yibird.github.io/sunx/" target="_blank" rel="noopener noreferrer">
    <img src="https://yibird.github.io/sunx/logo.svg" alt="Sunx Logo" width="88" height="88" />
  </a>
  <h1>Sunx</h1>
  <p>基于 Bun + TypeScript 的模块化高性能后端基础设施框架（<code>@sunxjs/*</code>）</p>
  <p>
    <strong>简体中文</strong> | <a href="./README.md">English</a>
  </p>
  <p>
    <a href="https://github.com/yibird/sunx/actions/workflows/ci.yml"><img src="https://github.com/yibird/sunx/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/yibird/sunx/actions/workflows/docs.yml"><img src="https://github.com/yibird/sunx/actions/workflows/docs.yml/badge.svg" alt="Docs" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  </p>
</div>

显式模块边界、构造函数依赖注入、生命周期、HTTP/SSE/WebSocket、RPC、认证授权、缓存、对象存储、任务队列、定时调度、邮件、日志、可观测性、幂等、弹性保护与 OpenAPI 文档。

- 文档：<a href="https://yibird.github.io/sunx/" target="_blank" rel="noopener noreferrer">https://yibird.github.io/sunx/</a>
- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md) · 变更日志：[CHANGELOG.md](./CHANGELOG.md) · 安全策略：[SECURITY.md](./SECURITY.md)

## 包

| 包 | 作用 |
|---|---|
| `@sunxjs/cli` | 零依赖脚手架与开发 CLI（`sunx`）：支持 `bunx @sunxjs/cli new my-app` 创建项目、Feature-First 代码生成、开发启动与打包/编译 |
| `@sunxjs/core` | Module/DI、12-Factor 配置（env/optional/schema）、`Injected<typeof TOKEN>`、事件、生命周期、作用域 |
| `@sunxjs/transform` | 可选构建插件：从构造函数与 `Injected<typeof TOKEN>` 自动生成依赖元数据 |
| `@sunxjs/http` | Controller、路由、内置 `CookieJar` 与服务端 `HttpSession`（`ctx.cookies` / `ctx.session`）、`@Middleware`、`app.use`/`app.inject`、Standard Schema 校验、SSE、WebSocket |
| `@sunxjs/http-cors` | 按需安装的零依赖 CORS 与 `OPTIONS` 预检中间件（`middlewares/cors`） |
| `@sunxjs/http-csrf` | 按需安装的零依赖 Fetch Metadata、`Origin`/`Referer` 与双提交 Cookie CSRF 防护（`middlewares/csrf`） |
| `@sunxjs/http-helmet` | 按需安装的零依赖 HTTP 安全响应头中间件：HSTS、CSP、Frame-Options、Referrer-Policy 等（`middlewares/helmet`） |
| `@sunxjs/http-rate-limit` | 按需安装的零依赖固定窗口限流中间件，内置有界 LRU 内存存储与可插拔 `RateLimitStore`（`middlewares/rate-limit`） |
| `@sunxjs/http-body-limit` | 按需安装的零依赖请求体大小限制中间件（`Content-Length` 快拒 + 分块流有界扫描）（`middlewares/body-limit`） |
| `@sunxjs/http-etag` | 按需安装的零依赖 RFC 9110 SHA-256 弱/强 ETag 与 `If-None-Match` `304` 协商中间件（`middlewares/etag`） |
| `@sunxjs/http-health` | 按需安装的零依赖 K8s 存活/就绪探针中间件，liveness 路径在排空期自动豁免（`middlewares/health`） |
| `@sunxjs/http-timing` | 按需安装的零依赖亚微秒级 `Bun.nanoseconds()` 标准 `Server-Timing` 中间件，保留零 `Promise` 同步快路径（`middlewares/timing`） |
| `@sunxjs/http-static` | 按需安装的零依赖 `Bun.file()` 零拷贝静态文件与 SPA 托管中间件，支持 `304`、`206` 断点续传与软链防护（`middlewares/static`） |
| `@sunxjs/http-msgpack` | 按需安装的零依赖 `application/msgpack` 入站解码与出站内容协商中间件，标准 JSON 请求零 `Promise` 开销（`middlewares/msgpack`） |
| `@sunxjs/http-compress` | 按需安装的零依赖 Bun 1.5 原生 `zstd` / `br` / `gzip` / `deflate` 响应压缩中间件（`middlewares/compress`） |
| `@sunxjs/http-ip-filter` | 按需安装的零依赖纳秒级 IP/CIDR 过滤中间件（IPv4 32 位掩码 + IPv6 128 位 `BigInt` 掩码 + `::ffff:` 规范化，零热路径正则）（`middlewares/ip-filter`） |
| `@sunxjs/http-webhook` | 按需安装的零依赖 `timingSafeEqual` 原始字节 Webhook 验签中间件，支持多密钥轮换、防重放窗口与 `ctx.webhook`（`middlewares/webhook`） |
| `@sunxjs/http-proxy` | 按需安装的零依赖零缓冲流式 HTTP 反向代理与 API 网关中间件，由 Bun 原生 `fetch()` 驱动，支持 RFC 9110 逐跳头剥离、`X-Forwarded-*`、`504` 网关超时与 SSRF 源锁定（`middlewares/proxy`） |
| `@sunxjs/http-cache` | 按需安装的零依赖 `stale-while-revalidate` 响应缓存中间件，内置自动弱 `ETag` 与 `304` 响应、Single-Flight 防并发冲击与原生 `bun:sqlite` 持久化（`middlewares/cache`） |
| `@sunxjs/http-basic-auth` | 按需安装的零依赖 HTTP Basic 身份验证中间件，启动期 SHA-256 预哈希静态凭据并对未知用户名一并执行恒定时间 `timingSafeEqual` 比对（`middlewares/basic-auth`） |
| `@sunxjs/cache` | Memory/远程 Store、O(1) 满容淘汰、L1 快读、多级缓存、失效通知、Singleflight、批量操作 |
| `@sunxjs/schedule` | Cron/Interval/Once、全应用自动发现、动态调度、超时与协作取消、`wrapExecution` 钩子 |
| `@sunxjs/openapi` | 直接 `imports: [OpenApiModule.forRoot(...)]`、全应用自动发现、多 Content-Type OpenAPI 3.1/3.2 文档 |
| `@sunxjs/observability` | 零依赖 Metrics/Tracing 桥接：HTTP/RPC/Auth/Cache/Schedule/Storage/Queue/Email/Idempotency/Resilience + OTel 适配器 + Prometheus 文本导出 |
| `@sunxjs/storage` | 统一对象/文件存储：Memory、LocalFs（原子写/低 syscall）、Bun 原生 S3、多磁盘管理 |
| `@sunxjs/queue` | 可靠后台任务队列：Memory、Bun 原生 Redis Streams（EVALSHA/有界内存）、BullMQ/RabbitMQ、重试/DLQ/拦截器 |
| `@sunxjs/email` | 统一邮件发送：Memory、Log、Resend、Webhook、可选 SMTP（nodemailer）、模板、CRLF 防护与 `onBeforeSend` |
| `@sunxjs/logger` | 生产级结构化日志：扁平 JSON（保留字段冲突保护）、Pretty、脱敏、轮转 File/Console/Stream/Memory、ALS 上下文与 HTTP/Queue/Schedule/Email 链路透传 |
| `@sunxjs/idempotency` | 接口与业务幂等：`@Idempotent` 装饰器、自定义 Key、Memory 与可复用 Redis 连接（原子 Lua + 栅栏令牌）、指纹校验、并发等待与响应重放 |
| `@sunxjs/resilience` | 弹性保护基础设施：Timeout、Retry（退避/抖动/RetryBudget）、CircuitBreaker、Bulkhead、RateLimiter（Memory & Redis 原子 Lua）、Fallback、Hedge、策略管线与 HTTP 装饰器/中间件 |
| `@sunxjs/rpc` | 双模式 RPC：零依赖端到端类型安全 TS RPC（Unary + SSE 流式）与 Connect / gRPC-Web 协议支持（`@sunxjs/rpc/connect`） |
| `@sunxjs/auth` | 零依赖认证与授权：多 Realm 会话（Stateful / JWT / Hybrid-JWT）、并发设备控制与踢下线、通配符 RBAC/策略、Bun 原生密码与 HTTP/RPC/Redis 集成 |
| `@sunxjs/graphql` | 生产级 GraphQL：Code-First & Schema-First、TC39 Stage 3 装饰器、DataLoader、LRU 文档缓存、深度/复杂度限制、SSE & `graphql-ws` 订阅 |
| `@sunxjs/sql` | 原生 `Bun.SQL` 模块：启动校验、健康检查、命名多连接、单遍脱敏查询追踪与 `unwrapSql` / `bindSqlHandle` |
| `@sunxjs/drizzle` | Drizzle ORM 1.0 集成：Bun 原生驱动、复用 `@sunxjs/sql` 连接池、`DrizzleTransactionHost`、`@Transactional()` 与 `drizzleInMemory()` |
| `@sunxjs/prisma` | Prisma 8 集成（`@prisma/orm-postgres` / `@prisma/orm-sqlite`）、`PrismaTransactionHost`、`@Transactional()`、错误分类与健康检查 |
| `@sunxjs/typeorm` | TypeORM 1.x 集成：TC39 Stage 3 实体装饰器、`BunSqliteDriver`、SQLite 串行队列与 `@Transactional()` |
| `@sunxjs/testing` | 零依赖测试底座：`Test.createTestingModule()`、`overrideModule()`、自动 Mock、零端口 HTTP 客户端、随机端口 `TestServer`、事件录制与虚拟时钟 |
| `@sunxjs/devtools` | 运行时依赖图、HTTP 路由与诊断检查模块（`DevToolsModule`） |
| `@sunxjs/mcp` | Model Context Protocol（`2025-03-26`）服务端模块：`@McpServer`/`@McpTool`/`@McpResource`/`@McpPrompt`、Streamable HTTP（有界 LRU 会话、多 SSE 与去重）与 Stdio 传输 |

仓库共有 40 个 workspace 包，均构建 ESM 与 `.d.ts`。上表完整列出 24 个核心/基础设施包与 16 个可独立安装的 `@sunxjs/http-*` 中间件包。

[HTTP 状态映射示例](./packages/http/README.md#从函数式路由到状态映射) 无需监听端口，可直接验证 GET 默认 200、POST 默认 201 与显式 202 的响应。

## 快速开始

一条命令创建新项目：

```bash
bunx @sunxjs/cli new my-app
cd my-app
bun run dev
```

或手动接入 `@sunxjs/core` 与 `@sunxjs/http`：

```ts
import { createLogger, defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";

@Injectable()
class UserRepository {
  list() {
    return [{ id: "1", name: "Ada" }];
  }
}

@Injectable(UserRepository)
class UserService {
  constructor(private readonly users: UserRepository) {}

  all() {
    return this.users.list();
  }
}

@Injectable(UserService)
@Controller("/users")
class UsersController {
  constructor(private readonly users: UserService) {}

  @Get("/")
  list() {
    return this.users.all();
  }
}

// class Provider 的零依赖类也要显式声明空依赖（或使用 Transform preload）。
const users = defineModule({
  providers: [UserRepository, UserService, UsersController],
});

const http = HttpModule.forRoot();       // 自动发现所有 @Controller / @WebSocket

const root = defineModule({
  name: "Root",
  imports: [users, http],
});

// 创建并初始化；显式安装信号处理并开始监听。
const app = await HttpFactory.create(root, { logger: createLogger() });
app.enableShutdownHooks();
const server = await app.listen(3000);
console.log(server.url);
```

`HttpFactory.create()` 是 `@sunxjs/http` 的唯一标准启动入口，返回 `HttpApp`：它本身就是 Core `Application`，额外提供 `listen(port?)`、`enableShutdownHooks()`、`drain()`、`inject()` 与 `server`。`listen()` 返回附加 `app` 与幂等 `close()` 的 `HttpServer` 实例。

这个例子没有使用 `@sunxjs/transform`：`@Injectable(...)` / `static inject = [...]` 在运行时直接声明构造依赖。无参类也必须声明空依赖。

如果希望省略注解，可启用 Transform preload：

```toml
# bunfig.toml
preload = ["@sunxjs/transform/preload"]

[test]
preload = ["@sunxjs/transform/preload"]
```

```ts
class UserRepository {}
class UserService {
  constructor(private readonly users: UserRepository) {}
}
```

Transform 不分析接口、泛型或子类继承；无法推断时不会阻断模块加载，只在该类真正作为 Class Provider 时报告错误。详细规则见 `packages/transform/README.md`。

## 模块注册约定

- 模块可以写成 `defineModule({...})` 普通定义，或 `@Module({ imports?, providers?, exports? }) class FeatureModule {}`；类名即模块名，可混用、互相导入和整体 re-export。
- 基础设施包统一提供 `forRoot()` / `forRootAsync()`；过渡别名 `CacheModule.register()` 已移除，请改用 `forRoot()`。
- `forRootAsync({ imports, inject, useFactory })` 从容器异步读取选项，工厂返回值在 `init()` 阶段校验。
- HTTP 默认自动发现应用图中所有 `@Controller` / `@WebSocket`；`modules: [roleModule, userModule]` 可把扫描限制在指定模块，显式 `controllers` / `gateways` 进入精确模式。Middleware 可以直传 token，module 可从唯一 class Provider 推断。
- `ScheduleModule` 支持 bare provider token、省略 module 推断，以及 `modules: [jobsModule]` 扫描带调度装饰器的 class Provider。
- `defineModule` 的 `name` 可选，仅用于日志、路由描述和诊断；模块身份由定义对象或 `@Module` 类引用决定。

## 生命周期

```ts
await app.init();     // 编译依赖图、创建 eager Singleton、onModuleInit
await app.start();    // onApplicationBootstrap → onApplicationReady → APPLICATION_LIFECYCLE ready
// ...
await app.stop();     // onApplicationShutdown（逆序）
await app.close();    // scope dispose、onModuleDestroy、dispose、清理事件订阅
```

`APPLICATION_LIFECYCLE` 提供应用级 `signal` 与 `onReady()`；`app.events` 是应用级事件总线；`app.config` 是只读配置读取器。核心异常类、生命周期契约与兼容性边界见 [packages/core/COMPATIBILITY.md](./packages/core/COMPATIBILITY.md)。

## 示例

- HTTP：[packages/http/examples/README.md](packages/http/examples/README.md)
- Cache：[packages/cache/examples/basic.ts](packages/cache/examples/basic.ts)
- Schedule：[packages/schedule/examples/basic.ts](packages/schedule/examples/basic.ts)
- OpenAPI：[packages/open-api/examples/basic.ts](packages/open-api/examples/basic.ts)
- Observability：[packages/observability/README.md](packages/observability/README.md)
- Storage：[packages/storage/examples/basic.ts](packages/storage/examples/basic.ts)
- Queue：[packages/queue/examples/basic.ts](packages/queue/examples/basic.ts)
- Email：[packages/email/examples/basic.ts](packages/email/examples/basic.ts)
- Resilience：[packages/resilience/examples/basic.ts](packages/resilience/examples/basic.ts)
- Idempotency：[packages/idempotency/examples/basic.ts](packages/idempotency/examples/basic.ts)
- RPC：[packages/rpc/examples/basic.ts](packages/rpc/examples/basic.ts)
- Auth：[packages/auth/README.md](packages/auth/README.md)
- Core：[packages/core/examples/main.ts](packages/core/examples/main.ts)

HTTP 示例按路由、中间件、校验、错误、Cookie、SSE、WebSocket、Scope、超时、发现机制等场景拆分。

## 开发与工程化

仓库使用 **Bun >= 1.5.0**（运行/测试/类型检查/打包，以及在 [bunfig.toml](bunfig.toml) 中配置的内置 `bun fmt` / `bun lint`）+ **commitlint + cz-git / czg**（[commitlint.config.ts](commitlint.config.ts)）+ **Changesets** + **publint** + **simple-git-hooks**：

```sh
bun install              # 安装依赖并自动配置 simple-git-hooks（若已是 Git 仓库）
bun run hooks:install    # 初始化 Git 后手动安装 pre-commit / commit-msg / pre-push 钩子
bun run fmt              # 使用 Bun 内置格式化工具（bun fmt）
bun run fmt:check        # 校验代码格式（bun fmt --check）
bun run lint             # 使用 Bun 内置检查工具（bun lint）
bun run lint:fix         # 自动修复可安全修复的 Lint 问题（bun lint --fix）
bun run lint:check       # 严格 Lint 检查（0 警告）
bun run commit           # 使用 cz-git (czg) 交互式生成规范 Commit
bun run typecheck        # 全部 40 个 workspace 包及配置文件 TypeScript 类型检查（bun check）
bun run type-tests       # 基于本地打包产物运行外部消费端类型与运行契约测试
bun run test             # 运行全部 40 个 workspace 包测试套件
bun run test:gate        # 运行 Core 与 HTTP 分发核心回归门禁
bun run test:coverage    # 运行覆盖率统计
bun run build            # 拓扑并行构建全部 40 个 workspace 包（1:1 ESM .js + .d.ts）
bun run pack:check       # 打包校验、严格 publint 与外部消费端冒烟测试
bun run docs:dev         # 本地启动中英文 Rspress 文档站
bun run docs:build       # 构建中英文文档站
bun run changeset        # 记录发版变更集（Changesets 统一版本组）
bun run release:dry-run  # 拓扑序模拟发布全部 40 个 @sunxjs/* 包
bun run verify           # 一键执行完整本地 CI 门禁（build + fmt:check + lint:check + typecheck + docs:typecheck + test:gate + test + type-tests + pack:check）
```

单独运行模块测试：

```sh
bun --cwd packages/http test
bun --cwd packages/cache test
bun --cwd packages/schedule test:coverage
```
