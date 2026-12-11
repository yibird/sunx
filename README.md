# Sunx

基于 Bun + TypeScript 的模块化应用基础设施：显式模块边界、构造函数依赖注入、生命周期、HTTP/SSE/WebSocket、缓存、任务调度与 OpenAPI 文档。核心包零第三方运行时依赖。

## 包

| 包 | 作用 |
|---|---|
| `@sunx/core` | Module/DI、12-Factor 配置（env/optional/schema）、`Injected<typeof TOKEN>`、事件、生命周期、作用域 |
| `@sunx/transform` | 可选构建插件：从构造函数与 `Injected<typeof TOKEN>` 自动生成依赖元数据 |
| `@sunx/http` | Controller、路由、全局前缀、`@UseMiddleware`、`app.use`/`app.inject`、CORS/安全头/限流/健康检查、校验、SSE、WebSocket |
| `@sunx/cache` | Memory/远程 Store、O(1) 满容淘汰、L1 快读、多级缓存、失效通知、Singleflight、批量操作 |
| `@sunx/schedule` | Cron/Interval/Once、全应用自动发现、动态调度、超时与协作取消、`wrapExecution` 钩子 |
| `@sunx/openapi` | 直接 `imports: [OpenApiModule.forRoot(...)]`、全应用自动发现、多 Content-Type OpenAPI 3.1/3.2 文档 |
| `@sunx/observability` | 零依赖 Metrics/Tracing 桥接：HTTP/Cache/Schedule/Storage/Queue/Email + OTel 适配器 + Prometheus 文本导出 |
| `@sunx/storage` | 统一对象/文件存储：Memory、LocalFs（原子写/低 syscall）、Bun 原生 S3、多磁盘管理 |
| `@sunx/queue` | 可靠后台任务队列：Memory、Bun 原生 Redis Streams（EVALSHA/有界内存）、BullMQ/RabbitMQ、重试/DLQ/拦截器 |
| `@sunx/email` | 统一邮件发送：Memory、Log、Resend、Webhook、可选 SMTP（nodemailer）、模板、CRLF 防护与 `onBeforeSend` |
| `@sunx/logger` | 生产级结构化日志：扁平 JSON（保留字段冲突保护）、Pretty、脱敏、轮转 File/Console/Stream/Memory、ALS 上下文与 HTTP/Queue/Schedule/Email 链路透传 |
| `@sunx/idempotency` | 接口与业务幂等：`@Idempotent` 装饰器、自定义 Key、可复用 Redis 连接（原子 Lua + 栅栏令牌）、指纹校验、并发等待与响应重放 |
| `@sunx/resilience` | 弹性保护基础设施：Timeout、Retry（退避/抖动/RetryBudget）、CircuitBreaker、Bulkhead、RateLimiter（Memory & Redis 原子 Lua）、Fallback、Hedge、策略管线与 HTTP 装饰器/中间件 |
| `@sunx/rpc` | 双模式 RPC：零依赖端到端类型安全 TS RPC（Unary + SSE 流式）与 Connect / gRPC-Web 协议支持（`@sunx/rpc/connect`） |

全部 14 个核心与基础设施包均已提供完整实现、类型契约、构建产物与高覆盖率测试。

## 快速开始

```ts
import { createLogger, defineModule, Injectable } from "@sunx/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunx/http";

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

`HttpFactory.create()` 返回 `HttpApp`：它本身就是 Core `Application`，额外提供 `listen(port?)`、`enableShutdownHooks()`、`drain()` 与 `server`。`listen()` 返回附加 `app`、幂等 `close()` 的 `HttpServer` 实例。需要单次调用时仍可使用 `serve()`（内部就是 `create()` + `listen()`）。

这个例子没有使用 `@sunx/transform`：`@Injectable(...)` / `static inject = [...]` 在运行时直接声明构造依赖。无参类也必须声明空依赖。

如果希望省略注解，可启用 Transform preload：

```toml
# bunfig.toml
preload = ["@sunx/transform/preload"]

[test]
preload = ["@sunx/transform/preload"]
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

`APPLICATION_LIFECYCLE` 提供应用级 `signal` 与 `onReady()`；`app.events` 是应用级事件总线；`app.config` 是只读配置读取器。错误码、事件名与日志字段的跨包约定见 [design/conventions.md](design/conventions.md)。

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
- Core：[packages/core/examples/main.ts](packages/core/examples/main.ts)

HTTP 示例按路由、中间件、校验、错误、Cookie、SSE、WebSocket、Scope、超时、发现机制等场景拆分。

## 开发与工程化

仓库使用 **Bun**（运行/测试/类型检查/打包）+ **Vite+**（`vp fmt` / `vp lint` / `vp check` / `vp staged`，配置位于 [vite.config.ts](vite.config.ts)）+ **commitlint + cz-git / czg**（[commitlint.config.ts](commitlint.config.ts)）+ **simple-git-hooks**：

```sh
bun install              # 安装依赖并自动配置 simple-git-hooks（若已是 Git 仓库）
bun run hooks:install    # 初始化 Git 后手动安装 pre-commit / commit-msg / pre-push 钩子
bun run fmt              # Vite+ (Oxfmt) 格式化代码
bun run fmt:check        # Vite+ (Oxfmt) 校验代码格式
bun run lint             # Vite+ (Oxlint) 静态代码检查
bun run lint:fix         # Vite+ (Oxlint) 自动修复可安全修复的 Lint 问题
bun run vp:check         # Vite+ 一键执行格式 + Lint 检查
bun run vp:check:fix     # Vite+ 一键自动修复格式 + Lint
bun run commit           # 使用 cz-git (czg) 交互式生成规范 Commit
bun run typecheck        # 全部 14 个包及配置文件 TypeScript 类型检查（bun check）
bun run test             # 运行全部包单元测试
bun run test:coverage    # 运行覆盖率统计
bun run build            # 打包全部 14 个包产物
bun run verify           # 一键执行完整本地 CI 门禁（vp:check + typecheck + test + build）
```

单独运行模块测试：

```sh
bun --cwd packages/http test
bun --cwd packages/cache test
bun --cwd packages/schedule test:coverage
```
