# @sunxjs/http

基于 Bun 的 HTTP / SSE / WebSocket 集成，构建在 `@sunxjs/core` 的模块与作用域之上，核心零第三方运行时依赖；验证器（Zod/Valibot/ArkType/TypeBox）与 TypeBox 适配器由用户按需安装。负责路由、请求上下文、内置 Cookie（含 HMAC-SHA256 签名与密钥轮换）与服务端 Session（`ctx.session` / `HttpModule.forRoot({ session })`）、输入/输出校验、错误映射、长连接、零端口测试注入（`app.inject()`）与优雅关闭编排；官方 16 个 HTTP 中间件（`@sunxjs/http-*`）、幂等（`@sunxjs/idempotency`）、OpenAPI（`@sunxjs/openapi`）与可观测性（`@sunxjs/observability`）均保持按需安装的独立包边界。

## 从仓库根目录运行

```sh
bun install --frozen-lockfile
bun run build                       # 示例使用本地构建的包入口
bun test --cwd packages/http --timeout 10000 -t DOC-05 ./qa/contract-repros.ts  # 编译并运行下方状态映射示例
bun --cwd packages/http run example   # 最小 GET/POST 示例，默认监听 3000
```

按场景拆分的完整示例索引（路由、中间件、校验、错误、Cookie、SSE、WebSocket、Scope、超时等）见 [`examples/README.md`](./examples/README.md)。

下方快速开始示例通过 `@sunxjs/transform` 推断构造依赖，请使用 preload 运行。若改用 `@Injectable(...)` 或 `static inject` 显式声明依赖，则无需插件：

```sh
bun --preload @sunxjs/transform/preload ./server.ts
```

测试与覆盖率（阈值：行与函数均 ≥90%，仅统计本包源码）：

```sh
bun --cwd packages/http test            # 带 Transform preload，验证真实装饰器接入
bun --cwd packages/http test:coverage   # 同样加载 @sunxjs/transform/preload，并统计覆盖率
```

## 快速开始

```ts
import { createLogger, defineModule } from "@sunxjs/core";
import {
  Controller, Get, HttpFactory, HttpModule, type RouteContext,
} from "@sunxjs/http";

class UserService {
  find(id: string) { return { id, name: `user-${id}` }; }
}

@Controller("/users")
class UsersController {
  constructor(private readonly users: UserService) {}

  @Get("/:id")
  find(ctx: RouteContext<"/:id">) {
    return this.users.find(ctx.params.id);      // 对象 → application/json
  }

  @Get("/")
  list(ctx: RouteContext) {
    return ctx.json([{ id: "1" }], { status: 200 });
  }
}

const feature = defineModule({
  name: "Users",                   // 可选，仅用于日志/诊断
  providers: [UserService, UsersController],
});

const http = HttpModule.forRoot({
  timeout: 30_000,
});
// 默认扫描应用图中的全部 @Controller / @WebSocket，无需再列 controller 或 module。

const root = defineModule({ name: "Root", imports: [feature, http] });

// 创建并初始化；listen 时才绑定端口。
const app = await HttpFactory.create(root, { logger: createLogger() });
app.enableShutdownHooks();        // SIGINT/SIGTERM 优雅关闭
const server = await app.listen(3000);
console.log(server.url);          // http://localhost:3000/
```

- `HttpFactory.create()` 返回 `HttpApp`，它本身就是 Core `Application`，额外提供 `use(...)`、`inject(...)`、`publish(...)`、`listen(port?)`、`enableShutdownHooks()`、`drain()`、`server`、`[Symbol.asyncDispose]()` 与幂等 `close()`。
- `listen()` 返回 `HttpServer` 实例（附加 `server.app` 与幂等 `server.close()`）；并发启动或监听期间重复调用相同端口会复用同一实例。排空中、停止后或应用关闭中不能重新监听；需要重启时请新建应用。启动成功后默认通过 Logger 打印所有已注册的 HTTP / SSE / WebSocket 路由及 `Sunx HTTP server listening on <url>`（可通过 `HttpModule.forRoot({ logRoutes: false })` 或 `HttpFactory.create(root, { logRoutes: false })` 关闭路由打印；`logger: false` 关闭默认日志；若也要关闭开发环境的启动横幅，再传 `banner: false`）。端口优先级：`listen(port)` > `HttpFactory.create(root, { port })` > `HttpModule` 的 `server.port`。`server.reusePort` 可透传给 `Bun.serve` 开启多进程端口复用。
- Controller 的声明模块必须进入依赖图（根模块导入，或写进 `HttpModuleOptions.imports`）。Controller 不需要导出给其他模块。
- `HttpModule.forRoot({ prefix: "/api/v1" })` 可为所有已发现的 HTTP 路由自动拼接全局前缀；无端口单元测试直接调用 `app.inject("/api/v1/users")` 或 `server.fetch(request)`，懒编译路由且不占用 TCP 端口。

## 注册、module 推断与发现

- **默认自动发现**：`HttpModule.forRoot()` 扫描应用依赖图中的所有 class Provider，带 `@Controller` / `@WebSocket` 的类自动注册。声明模块必须已进入依赖图（根模块导入，或写进 `HttpModuleOptions.imports`），但不需要导出。
- `modules: [roleModule, userModule]` 是**范围限制**：只扫描列出的模块；适合大型应用按业务域分批或排除某些 Controller。列表可包含 `defineModule` 对象与 `@Module` 类。`controllers` / `gateways` 是精确模式：任一声明后不再自动扫描。
- `controllers`、`gateways` 可以直接传 token 或完整条目；`middleware` 同时支持 DI token、完整条目、直接的 `HttpMiddleware` 实例对象（如 `cors()`、`httpLogging(logger)`）以及纯函数 `(ctx, next) => Response`。
- 显式条目省略 `module` 时，HttpModule 通过 `MODULES.classProviders()` 查找唯一声明该 token 的 class Provider；以下情况必须显式提供：
  - Provider 来自 `useValue`、工厂或 alias，没有可推断的 class 声明；
  - 同一个 token 在多个模块中都有 class Provider 声明（避免选错作用域）。
- 局部中间件可直接在类或路由方法上使用 `@Middleware(...)`（不关闭全应用自动发现），也可通过显式 `controllers` 条目或 `app.use(...)` 注册。
- `defineModule({ name })` 的 `name` 可选，模块身份由定义对象引用决定。`name` 只用于日志、`RouteInfo.module` 和诊断；省略后显示为 `<anonymous>`。
- 需要从容器异步读取配置时使用 `HttpModule.forRootAsync({ imports, inject, useFactory })`；工厂返回的选项在 `init()` 阶段校验。

## 路由与返回值

```ts
@Controller("api/v1/")
class ItemController {
  @Get("items/")            // /api/v1/items
  list() { return [{ id: 1 }]; }

  @Post("items/", { responseHeaders: { "x-created": "1" } })
  create() { return { id: 2 }; }                  // POST 默认 201

  @Get("missing")
  missing() { return null; }                      // 204
}
```

- `@Controller` 支持 `@Controller(prefix?)`、`@Controller({ prefix?, path?, middleware?, includes?, excludes? })` 与 `@Controller(prefix, { middleware?, includes?, excludes? })`：`includes` 与 `excludes` 支持按处理器方法名（如 `"remove"`）或以 `/` 开头的相对子路径（如 `"/debug"`）筛选端点（两者均未传或为 `[]` 时不做任何处理；同时非空时采用 `tsconfig.json` 模式：先按 `includes` 圈定候选集，再按 `excludes` 从中剔除，自动同步作用于路由表与 OpenAPI），并支持从基类 Controller 继承路由方法。
- 支持 `@Get`、`@Post`、`@Put`、`@Patch`、`@Delete`、`@Head`、`@Options` 与 `@Sse`；前缀 `users` 与 `/users` 等价。
- 返回值：`Response` 原样；对象 JSON；字符串 `text/plain`；`null`/`undefined` 204；`SseStream` 转为 SSE 响应。
- 默认成功状态：POST 201，其它 200；在路由声明的 `status` 中覆盖，`timeout` 覆盖全局超时，`responseHeaders` 覆盖响应头。
- 除类 + 装饰器写法外，还支持函数式定义控制器 `defineController({ path, inject?, middleware?, includes?, excludes? }, (r, ...deps) => { r.get("/:id", (ctx) => ...); })`（或无依赖简写 `defineController("/items", (r) => ...)`），返回值可直接放入模块 `providers`，由 `HttpModule` 与 `OpenApiModule` 自动发现。带 `inject` 时 setup 在声明和实例化时各执行一次，必须同步且保持路由数量、顺序、方法、规范化路径、SSE 类型和显式名称一致；请在 Handler 内使用依赖，不要用注入值决定注册哪些路由。

字面量路径在 `r.get("/:id", { middleware: [mw] }, handler)` 和 `r.get({ path: "/:id", middleware: [mw] }, handler)` 两种写法下都推导出必填的 `id: string`。`defineController("/org/:org", ...)` 的前缀也参与推导：子路由 `/users/:id` 同时拥有 `org` 和 `id`，`/info` 只有 `org`。显式声明 `params` Schema 时以其输出为准，动态 `string` 路径仍可使用索引。

单路由显式使用 `responseMode: "validate"` 时，普通返回值按 Standard Schema 转换前的输入类型检查。例如 `response: z.object({ count: z.number() })` 不接受 `{ count: "1" }`。对 `{ 200: User, 201: Created, 400: Problem }` 映射，GET 默认检查 `User`、POST 默认检查 `Created`；显式 `status` 优先，`status: undefined` 与省略相同。声明 `400` 不表示可以将 `Problem` 作为成功结果返回。无法确定映射项、仅设置全局模式或使用 `strip`/`none` 时，不作这项收窄。显式 `Response` 仍原样返回。

### 从函数式路由到状态映射

```ts
import { defineController, defineRouteSchemas, HttpFactory, HttpModule, type HttpHandler } from "@sunxjs/http";
import { z } from "zod";

const result = defineRouteSchemas({
  responseMode: "validate",
  response: {
    200: z.object({ count: z.string().transform(Number).pipe(z.number()) }),
    201: z.object({ created: z.string() }),
    202: z.object({ job: z.string() }),
    400: z.object({ error: z.string() }),
  },
});

// 独立声明时指定方法，TypeScript 在这里就能检查 201 的返回结构。
const create: HttpHandler<typeof result, "/", "POST"> = async () => ({ created: "42" });
const Items = defineController("/items", (r) => {
  r.get("/:id", result, (ctx) => ({ count: ctx.params.id }));
  r.post("/", result, create);
  r.post("/jobs/:id", { ...result, status: 202 }, (ctx) => ({ job: ctx.params.id }));
});

await using app = await HttpFactory.create({ providers: [Items], imports: [HttpModule.forRoot()] });
for (const [method, path] of [["GET", "/items/42"], ["POST", "/items"], ["POST", "/items/jobs/42"]] as const) {
  const res = await app.inject({ method, path });
  console.log(res.status, await res.text());
}
```

安装 Zod 4 后可直接运行，不监听端口。依次输出 `200 {"count":42}`、`201 {"created":"42"}`、`202 {"job":"42"}`。GET 处理器交给 Schema 的是字符串，客户端读取的是转换后的数值。

内联处理器由 `r.get`、`r.post` 等推导方法。独立的 `HttpHandler<S, Path>` 默认不知道方法；需要提前检查映射时，传第三个类型参数或在 `S` 中指定 `status`。显式状态优先，未命中的映射不会借用其他状态的 Schema。省略状态时可返回空值生成 204；指定 200 后，只有相应 Schema 接受空值才可以返回空值。

## 请求上下文与 Cookie

处理器的参数是 `RouteContext<S, Path>`：未声明 Schema 的源保持原始形式，Context 能力（`state`、`cookies`、`signal`、`scope`、响应助手）直接挂在同一对象上。

```ts
const USER_ID = createStateKey<string>("userId");
const RAW_NOTE = Symbol("rawNote");
const COOKIE_SECRETS = [process.env.COOKIE_SECRET_CURRENT!, process.env.COOKIE_SECRET_PREVIOUS!];

@Get("/demo/:id")
demo(ctx: RouteContext<"/demo/:id">) {
  ctx.set(USER_ID, ctx.params.id);           // 不变类型化共享状态，ctx.state.set(USER_ID, ...) 同样强类型校验
  ctx.state.set(RAW_NOTE, "arbitrary");      // 普通未品牌 symbol 键保留自由读写
  const incoming = ctx.cookies.get("session");
  const verified = ctx.cookies.getSigned("uid", COOKIE_SECRETS); // HMAC-SHA256 恒定时间验签
  ctx.cookies.set("theme", "dark", { httpOnly: true, sameSite: "lax" });
  ctx.cookies.setSigned("uid", ctx.params.id, COOKIE_SECRETS, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  });
  ctx.cookies.delete("legacy");
  return {
    id: ctx.get(USER_ID),
    ip: ctx.ip,                                // 懒解析客户端 IP，支持 server.trustedProxies
    query: ctx.query.get("q"),                 // 未声明 query schema → URLSearchParams
    incoming,
    verified,
    allCookies: ctx.cookies.getAll(),          // 只读无原型对象视图
    aborted: ctx.signal.aborted,               // 客户端断开 / drain / 超时
  };
}
```

- `ctx.req` / `ctx.request` 是原始 `BunRequest`；默认校验直接消费请求体以降低内存占用，需要再次读取原始 body 时在路由声明中开启 `{ preserveRawBody: true }`。
- `ctx.abort(reason)` 中止本请求信号；`ctx.onAbort(cb)` 提供零 `AbortController` 分配的被动中止订阅；`ctx.scope` 提供模块可见的请求作用域。
- `ctx.json` / `ctx.text` / `ctx.html` / `ctx.redirect` / `ctx.noContent` 生成标准响应。
- 中间件仍接收 `HttpContext`，它在校验之前运行，看到的 `params/query/headers` 始终是原始值。
- Cookie 在响应前统一合并为多条 `Set-Cookie`（优先原地写入，不可变头自动回退克隆）；成功、错误与 504 响应都会保留。
- `setSigned` / `getSigned` 使用 HMAC-SHA256 绑定 `name=value`（防篡改与跨名搬运）并采用 `timingSafeEqual` 验签；传入密钥数组时第 1 个用于签名、全部参与验签，实现零停机密钥轮换。
- `__Secure-`、`__Host-` 和 `SameSite=None` 的无效属性组合会在写入时抛 `HttpDefinitionError`。
- **内置 Session（`ctx.session`）**：开箱即用惰性服务端会话（默认有界 `MemorySessionStore`，未访问 `session` 的路由零额外开销），可通过 `HttpModule.forRoot({ session: { secret, store, ttl, rolling, saveUninitialized } })` 配置自定义 `SessionStore`、签名密钥轮换、防固定攻击 `regenerate()`、一次性 Flash 消息与 `destroy()`；同时导出泛型辅助函数 `getSession<AppSession>(ctx)`。

## 中间件与按需安装生态

```ts
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";
import { helmet } from "@sunxjs/http-helmet";
import { bodyLimit } from "@sunxjs/http-body-limit";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { health } from "@sunxjs/http-health";

const requestTimer = async (ctx: HttpContext, next: HttpNext) => {
  const started = performance.now();
  const response = await next();
  response.headers.set("x-duration", `${performance.now() - started}`);
  return response;
};

const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: ["https://app.example.com", /^https:\/\/.*\.preview\.example\.com$/],
      credentials: true,
      exposedHeaders: ["X-Request-Id"],
      maxAge: 600,
    }),
    csrf({ trustedOrigins: ["https://app.example.com"], doubleSubmit: true }),
    helmet({ hsts: true }),
    bodyLimit({ maxBytes: 1024 * 1024 }),
    rateLimit({ limit: 100, windowMs: 60_000 }),
    health({ checks: { db: async () => true } }),
    requestTimer,                             // 支持实例对象、纯函数、DI Token
  ],
});

// 也可在 listen()/inject() 前动态追加全局中间件，或用 @Middleware 装饰类/方法
app.use(requestTimer);
```

- 中间件按「全局 → Controller → 方法」顺序在启动期折叠为单条链；`ErrorFilter` 位于最内层终端内执行，因此错误日志留在外层 `AsyncLocalStorage` / Span 内，错误响应也会获得外层中间件附加的 `x-request-id`、CORS 与安全头。
- 未匹配路由（404 与 `OPTIONS` 预检请求）在存在全局中间件或自定义 `ErrorFilter` 时同样走完整全局中间件管线（无中间件且无自定义 `onError` 时保持极速 404 直出）。
- `HttpMiddleware` 与 `HttpMiddlewareFn` 提供声明式公共元数据（`pathPrefix`、`matchMethods`、`matchPaths`、`drainExemptPaths`、`captureTransportBodyLength`、`sync`），使独立中间件包无需耦合内部实现即可保持零开销路由裁剪、排空豁免与零 `Promise` 同步快速路径。

### 官方独立 HTTP 中间件包（`middlewares/*`）

| 包名 | 入口函数 | 核心能力 |
|---|---|---|
| `@sunxjs/http-cors` | `cors(options?)` | 跨源资源共享、`OPTIONS` 预检短路、`Vary` 自动合并、不可变响应头安全克隆 |
| `@sunxjs/http-csrf` | `csrf(options?)` | Fetch Metadata（`Sec-Fetch-Site`）+ `Origin`/`Referer` 校验 + 可选无状态双提交 Cookie（`timingSafeEqual`） |
| `@sunxjs/http-helmet` | `helmet(options?)` | 预计算静态安全头表（HSTS、CSP、Frame-Options、Referrer-Policy、COOP/CORP、Permissions-Policy） |
| `@sunxjs/http-rate-limit` | `rateLimit(options)` | 固定窗口限流，输出标准 `RateLimit-*` 与 `Retry-After` 头，支持自定义 `RateLimitStore` |
| `@sunxjs/http-body-limit` | `bodyLimit(options)` | `Content-Length` 零读取快拒 + chunked 克隆流有界计数（不消耗原始 `ctx.request`），超限抛 `413` |
| `@sunxjs/http-etag` | `etag(options?)` | RFC 9110 SHA-256 弱/强 ETag 生成与 `If-None-Match` `304` 条件协商 |
| `@sunxjs/http-health` | `health(options?)` | K8s 存活/就绪探针，liveness 路径自动在排空期豁免，readiness 并行执行带超时的依赖检查 |
| `@sunxjs/http-timing` | `timing(options?)`、`startTime`、`endTime`、`setMetric`、`wrapTime` | `Bun.nanoseconds()` 亚微秒级计时，输出 DevTools 原生可见的 `Server-Timing` 头，保留零 `Promise` 同步快速路径 |
| `@sunxjs/http-static` | `serveStatic(options)` | `Bun.file()` 操作系统零拷贝静态文件与 SPA 托管（`304`、`206` Range、路径穿越与软链防护） |
| `@sunxjs/http-msgpack` | `msgpack(options?)`、`encodeMsgpack`、`decodeMsgpack` | `application/msgpack` 入站负载解码与 `Accept` 响应协商，标准 JSON 请求零 `Promise` 开销 |
| `@sunxjs/http-compress` | `compress(options?)` | 基于 Bun 1.5 原生压缩 API 与 `CompressionStream` 的 `zstd` / `br` / `gzip` / `deflate` 响应压缩 |
| `@sunxjs/http-ip-filter` | `ipFilter(options)`、`compileIpMatcher` | 启动期预编译 32 位 IPv4 掩码与 128 位 `BigInt` IPv6 掩码（自动规范化 `::ffff:a.b.c.d`），纳秒级零正则匹配 |
| `@sunxjs/http-webhook` | `webhook(options)`、`signWebhookPayload`、`getWebhook` | `timingSafeEqual` 原始字节 Webhook 验签、多密钥轮换、防重放时间戳窗口，注入 `ctx.webhook` 并兼容下游 Schema 校验 |
| `@sunxjs/http-proxy` | `proxy(options)` / `reverseProxy(options)` | 基于 Bun 原生 `fetch()` 的零缓冲流式反向代理与 API 网关，剥离 RFC 9110 逐跳头、附加 `X-Forwarded-*`、强制 `504` 超时并锁定 SSRF 目标源 |
| `@sunxjs/http-cache` | `cache(options?)` / `httpCache(options?)`、`MemoryResponseCacheStore`、`SqliteResponseCacheStore` | `stale-while-revalidate` 响应缓存、自动弱 ETag 与 `304` 协商、Single-Flight 防并发击穿及基于 `bun:sqlite` 的持久化存储 |
| `@sunxjs/http-basic-auth` | `basicAuth(options)`、`getBasicAuthUser` | 启动期 SHA-256 预哈希静态密码，对所有请求（含未知用户名）无短路执行 `timingSafeEqual` 比对的 HTTP Basic 身份验证 |

> **安全建议**：当 `cors()` 开启 `credentials: true`（允许跨站携带 Cookie）时，请务必显式配置可信 `origin` 白名单（避免生产使用通配回显），并配合 `csrf()` 与 `SameSite` / `HttpOnly` / `Secure` Cookie 属性一起使用。

## 输入校验

路由声明直接作为装饰器的第二个参数：`params` / `query` / `headers` / `body` 是输入源，`status` / `responseHeaders` / `timeout` 是响应设置。框架不包含验证器，也不强制安装；任何实现 Standard Schema v1 的库都可直接使用（Zod 4、Valibot、ArkType 已验证）。未声明的源不会被读取。

```ts
import { defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const CreateUser = z.object({
  name: z.string().min(2),
  age: z.coerce.number().int().positive(),
});
const UserId = z.object({ id: z.coerce.number().int().positive() });

const createUserSchema = defineRouteSchemas({ body: CreateUser });
const findUserSchema = defineRouteSchemas({ params: UserId, query: z.object({ expand: z.string().optional() }) });

@Post("/users", createUserSchema)
create(ctx: RouteContext<typeof createUserSchema>) {
  return ctx.body;                       // { name: string; age: number }
}

@Get("/users/:id", findUserSchema)
find(ctx: RouteContext<typeof findUserSchema, "/users/:id">) {
  return {
    id: ctx.params.id,                   // number，已校验/转换
    expand: ctx.query.expand,            // string | undefined
    raw: ctx.req.params?.id,             // string，原始路径参数
  };
}
```

- Schema 直接写在第二个参数，不再包一层 `{ schema: ... }`；`status`、`responseHeaders`、`timeout` 与输入源放在同一个对象里。
- `RouteContext<S, Path>` 把声明过的输入源提升为顶层字段：`params`、`query`、`headers`、`body`；未声明的源保持原始形式（`params` 来自路径模板、`query` 是 `URLSearchParams`、`headers` 是 `Headers`、没有 `body`）。
- `defineRouteSchemas` 只用于保留字面量类型，运行时原样返回对象；直接内联对象也可以，但需要 `typeof` 时用变量更清晰。
- 原始请求始终通过 `ctx.req` 读取。`body` 默认直接消费以减少内存拷贝；若处理器需再次读取原始请求体，在路由声明中传 `{ preserveRawBody: true }`。
- Multipart 上传支持 `limits: { maxFileSize, maxFiles, allowedMimeTypes }`，超限或 MIME 不匹配分别抛出 413 / 415 `HttpError`。
- query 使用普通对象：单值为字符串，重复键为数组；headers 键为小写。校验在中间件之后、处理器之前执行。
- 校验失败返回 `400`，`HttpValidationError` 的默认响应 `details.issues` 包含 `{ source, path?, message }`：

```json
{ "statusCode": 400, "message": "Request validation failed", "details": { "issues": [{ "source": "body", "path": ["name"], "message": "..." }] } }
```

### TypeBox

TypeBox 的 JSON Schema 原生特性适合 OpenAPI。它通过独立适配器接入，`@sinclair/typebox` 是可选 peer dependency：

```ts
import { Type } from "@sinclair/typebox";
import { typebox } from "@sunxjs/http/typebox";

const Params = Type.Object({ id: Type.Number() });
const schema = defineRouteSchemas({ params: typebox(Params) });

@Get("/users/:id", schema)
find(ctx: RouteContext<typeof schema, "/users/:id">) {
  return ctx.params; // { id: number }
}
```

`typebox(schema)` 使用 TypeBox 的转换/默认值/校验管线；该路由的 `ctx.route.jsonSchema.params` 暴露原始 JSON Schema。Zod、ArkType 等实现 Standard JSON Schema 转换器的验证器也会自动出现在 `route.jsonSchema` 中；转换不可用时只省略元数据，不影响校验。Valibot 或纯 JSON Schema 可通过 Adapter 补充 JSON Schema。

### 自定义 Adapter

其他验证器（或手写规则）可实现 Adapter；失败通过 `issues` 表达，而不是抛异常：

```ts
import { createSchemaAdapter } from "@sunxjs/http";

const EvenId = createSchemaAdapter<{ id: number }>((value) => {
  const id = Number((value as { id?: unknown }).id);
  if (!Number.isInteger(id) || id % 2 !== 0) {
    return { issues: [{ message: "id must be an even integer", path: ["id"] }] };
  }
  return { value: { id } };
}, { jsonSchema: { type: "object", properties: { id: { type: "number" } } } });
```

纯 JSON Schema 对象不会被自动执行；请传入实现校验的 Adapter（如 TypeBox 适配器）或自定义 Adapter。

## 错误处理

```ts
@Get("/:id")
find(ctx: RouteContext<"/:id">) {
  const user = this.users.find(ctx.params.id);
  if (!user) throw new HttpError(404, "User not found", { details: { id: ctx.params.id } });
  return user;
}
```

默认响应：

```json
{ "statusCode": 404, "message": "User not found", "details": { "id": "42" } }
```

- `HttpStatus` 导出标准 IANA 状态码，`HttpStatusText` 提供对应的 RFC reason phrase；两者都可直接配合 `HttpError`、`ctx.json` 和 `RouteSchemas.status`。`HttpError(status)` 省略消息时也使用同一套标准短语：

```ts
import { HttpStatus } from "@sunxjs/http";

throw new HttpError(HttpStatus.NOT_FOUND, "User not found");
return ctx.json({ id }, { status: HttpStatus.CREATED });
```

- `HttpError` 状态必须是 400–599；`expose: false` 的响应体仅含 `statusCode` 和标准 `message`，即使 `includeCode: true` 也不会输出 `code` 或 `details`。显式 `headers` 仍合并进响应，请只设置可公开的值。另提供快捷子类：`BadRequestError` (400)、`UnauthorizedError` (401)、`ForbiddenError` (403)、`NotFoundError` (404)、`ConflictError` (409)、`UnprocessableEntityError` (422)、`TooManyRequestsError` (429)、`InternalServerError` (500，默认 `expose: false`)、`ServiceUnavailableError` (503)。
- `HttpError` 可通过 `options.code` 传入可选的业务自定义代码。默认错误响应保持 `statusCode`/`message`/`details` 形状；传 `new ErrorFilter({ includeCode: true })` 可在 `HttpError` 显式设置了 `code` 时在 JSON 错误体中输出 `code` 字段。
- 抛出 `Response` 会直接透传；未知错误记录日志并返回通用 500。HTTP 日志统一带 `package: "http"` 和稳定 `event`（如 `http.error.unhandled`、`http.scope.disposeFailed`）。
- 错误处理只有一个扩展点：继承 `ErrorFilter` 并重写 `handleError(error, ctx)`，可以拿到原始错误对象和请求上下文：
  - 类必须注册为 class Provider，`onError` 传类本身；HttpServer 启动期从容器解析，因此可以注入 Logger、Config 等依赖；
  - 未处理的错误调用 `super.handleError(error, ctx)` 即可复用框架默认映射。

```ts
@Injectable(LOGGER)
class AppErrorFilter extends ErrorFilter {
  constructor(private readonly logger: Logger) { super(logger); }

  override handleError(error: unknown, ctx: HttpContext) {
    if (error instanceof DomainError) return ctx.json({ code: error.code }, { status: 422 });
    return super.handleError(error, ctx);
  }
}

const feature = defineModule({ providers: [AppErrorFilter] });
HttpModule.forRoot({ onError: AppErrorFilter });
```

- 过滤器自身抛错时回退通用 500。需要在过滤器里自定义响应头时，`error instanceof HttpError` 后使用 `error.toHeaders()`，得到可以直接传给 `ctx.json` 的独立 `Headers` 副本。

### 观察最终响应

中间件本身抛错时，外层 `await next()` 后面的代码可能不执行。要记录映射后的状态，可使用 `onSettled`，无需在日志中间件里再调用一次过滤器：

```ts
HttpModule.forRoot({
  onSettled({ method, route, status, aborted, durationMs, requestId }) {
    console.info({ method, route, status, aborted, durationMs, requestId });
  },
});
```

`inject()` 与真实 HTTP 都会通知。每个请求只通知一次：生成最终响应（包括 404、短路、超时）或客户端提前取消（`aborted: true, status: null`）。只读快照不包含请求体、查询参数或完整头部。`requestId` 来自最终响应的 `X-Request-Id`，不会自动生成。回调不用于改写响应；框架不等待其 Promise，回调异常不会改变请求结果。SSE 在响应创建时通知，不等待流结束。

## SSE

```ts
@Sse("/events")
events(): SseStream {
  const stream = new SseStream({ heartbeat: 15_000 });
  stream.send({ id: "1", event: "tick", data: { tick: 1 } });
  return stream;
}

@Sse("/generated")
async *generated(): AsyncIterable<SseEvent> {
  yield { data: "one" };
  yield { data: "two" };
}
```

- 帧格式固定：`id` / `event` / `retry` / 多行 `data`；构造时发送一条注释，心跳默认 15s（`0` 关闭）。
- `close()` 幂等；客户端取消、服务器 drain 或超时都会关闭流并释放请求作用域。
- `SseStream.from(iterable)` 可桥接任意异步迭代器。

## WebSocket 端点

```ts
const JOINED_AT = createStateKey<number>("joinedAt");

@WebSocket("/chat")
class ChatGateway {
  @OnUpgrade()
  upgrade(ctx: UpgradeContext): UpgradeResult {
    const token = ctx.request.headers.get("authorization");
    if (!token) return new Response("unauthorized", { status: 401 });
    return { allow: true, data: { userId: token } };
  }

  @OnOpen()
  open(ctx: SocketContext) {
    ctx.set(JOINED_AT, Date.now());
    ctx.ws.subscribe("room:general");
  }

  @OnMessage()
  message(ctx: SocketContext, data: string) {
    ctx.send(`${ctx.data.userId}:${data}`);
  }

  @OnClose()
  close(ctx: SocketContext, code: number, reason: string) {
    ctx.scope.dispose();                          // 连接关闭时也会自动释放
  }
}
```

`OnUpgrade` 返回 `true`/`undefined` 继续升级，返回 `{ allow: true, data }` 将只读数据透传至 `ctx.data`，返回 `Response` 直接响应，返回 `false`/`{ allow: false }` 得到 403；抛错得到 500。可通过 `server.publish(topic, data)` / `app.publish(topic, data)` 向订阅主题广播消息。文本消息为 `string`，二进制为 `Uint8Array`。每个连接拥有独立 `data`、`state`、`signal` 和模块作用域。

## 超时与优雅关闭

```ts
const http = HttpModule.forRoot({
  modules: [feature],
  timeout: 30_000,                       // 毫秒；未配置时默认 0（无超时；>=1000ms 复用共享超时轮）
  shutdown: {
    drainDelay: 2_000,                            // 毫秒；先保持 503 让 LB 摘流
    timeout: 10_000,                              // 毫秒；在途请求/连接上限
    allowDuringDrain: (req) => new URL(req.url).pathname === "/healthz", // 排空期放行探针
  },
});

app.enableShutdownHooks({
  signals: ["SIGINT", "SIGTERM"],
  onAfterClose: async () => { await logger.close(); },
});
```

- `onApplicationReady` 阶段可先绑定端口，但所有异步 Ready 钩子完成前仍处于 `starting`，HTTP、SSE、WS 升级均返回 503。以 `await app.listen()` 成功为就绪依据；启动前仍可无端口 `inject()`。
- 请求超时返回 504，处理器和中间件可通过 `ctx.signal` 响应取消；SSE 与 WebSocket 不受请求超时影响。
- `app.stop()` 进入 drain：新请求默认 503（声明了 `drainExemptPaths` 的中间件路径，如 `@sunxjs/http-health` 的 liveness 路径，以及 `shutdown.allowDuringDrain` 返回 `true` 的请求自动豁免），在途请求完成后关闭服务器、SSE 与 WebSocket。
- `HttpServer` 与 `HttpApp` 均实现 `[Symbol.asyncDispose]()`，支持 `await using` 语法。
- 关闭超时以 `HttpShutdownTimeoutError` 报告并强制断开；Core 的 `closeTimeout` 是外层总时限。
- `HttpServer.state`：`idle → starting → listening → draining → stopped`；停止后 `url`/`port` 清空。`drain()` 只排空传输，不销毁应用；未监听且没有在途请求或 SSE 时显式调用它是空操作。`app.close()` 才是最终关闭入口，即使从未监听，也会等待在途 `inject()` / `server.fetch()`，超时则中止并上报。关闭后不再安装进程信号监听器。
- HTTP Server 在最终销毁阶段调用其 `SessionStore.dispose()` 一次，不在排空超时时重复关闭。同步和异步销毁失败均通过关闭 Promise 上报；共享外部客户端时请指定唯一所有者，避免再由其他 Provider 重复销毁。

## Linux 生产模式验证

```sh
bun run build
NODE_ENV=production bun packages/http/qa/linux-production.ts
```

该集成验证从已构建包启动本机回环子进程，并覆盖动态路由、多源输入校验、请求作用域释放、504、真实 SIGTERM 与优雅排空。它用于确认这条明确的进程生命周期契约，不替代目标 Linux 发行版、反向代理、TLS、多实例、长时间浸泡或生产流量验证。

## 基准

```sh
bun run bench:http          # 仓库根目录；在系统临时目录安装第三方框架并运行
BENCH_QUICK=1 bun run bench:http
```

脚本位于 `packages/http/bench/http-framework.bench.ts`，第三方框架不会加入本仓库依赖。交互式七框架结果（含 Hyper，并发 `10 / 32 / 50 / 100`）与公平性说明见文档[基准测试页](/reference/benchmarks)；历史运行记录见 `packages/http/bench/RESULTS.md`，并与 Core 基准分开呈现。

## 扩展边界

需要认证、审计、限流、指标或其他横切能力时，请使用中间件、`ctx.state`、路由元数据与 Core 生命周期组合成独立包：

```ts
const ROLES = createMetadataKey<string[]>("app:roles");

@Controller("/admin")
class AdminController {
  @Get("/")
  @SetMetadata(ROLES, ["admin"])
  index() { return { ok: true }; }
}
```

HTTP 包不会替这些能力决定存储、传播或配置方式，避免形成 dunx/http 式的内部耦合。

## 从旧 API 迁移

- `@Get(path, { schema: {...} })` → `@Get(path, { ... })`；`status` / `timeout` 同在第二个参数，响应头改名为 `responseHeaders`。
- 旧版处理器的 `ctx.input` 下的 `body`、`params`、`query` 和 `headers` 现直接位于 `ctx` 上。
- 原始值改读 `ctx.rawParams`、`ctx.searchParams` 和 `ctx.requestHeaders`；完整请求使用 `ctx.req`。
- `HttpContext<P, I>` 不再有第二个泛型与 `input` 字段；中间件继续使用 `HttpContext`（原始值），处理器使用 `RouteContext<S, Path>`。
- POST 未声明 `status` 时默认 201；需要旧行为时显式写 `{ status: 200 }`。
- `HttpModuleOptions.errorMapper` 与对象映射器已移除；改为注册继承 `ErrorFilter` 的 class Provider，并把类传给 `onError`。
- 不再需要把 Controller 列进 `HttpModuleOptions.modules`：默认自动发现；`modules` 仅用于限制扫描范围。
- WebSocket 端点装饰器由 `@Gateway(path)` 更名为 `@WebSocket(path)`；旧名 `Gateway` 仍作为弃用别名导出，行为不变。`gateways` / `GatewayInput` 配置项名称保持不变。
