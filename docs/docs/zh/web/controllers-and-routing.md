# 控制器、路由与响应

在 `@sunxjs/http` 中，Controller 支持 **Class + 装饰器（`@Controller`）** 与 **函数式（`defineController`）** 两种写法，二者都可以作为普通的 `@sunxjs/core` Provider 注册到模块中、注入依赖并由 `HttpModule` 自动挂载。

## 声明控制器与路由

### 路由装饰器

`@sunxjs/http` 提供完整的标准 HTTP 方法装饰器：

- `@Controller(prefix?)` / `@Controller(options)` / `@Controller(prefix, options)`：声明控制器前缀、局部中间件、控制器级超时时间与端点筛选规则（详见下方 [`@Controller` 属性与端点排除](#controller-属性与端点排除)）。
- `@Get(path?, schemas?)`
- `@Post(path?, schemas?)`（默认成功状态码 `201`）
- `@Put(path?, schemas?)`
- `@Patch(path?, schemas?)`
- `@Delete(path?, schemas?)`
- `@Head(path?, schemas?)`
- `@Options(path?, schemas?)`
- `@Sse(path?, schemas?)`（见 [Server-Sent Events](/web/sse)）

```ts
import {
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Put,
  type RouteContext,
} from "@sunxjs/http";

@Controller("/users")
export class UsersController {
  constructor(private readonly users: UserService) {}

  @Get("/")
  list(ctx: RouteContext) {
    const page = Number(ctx.query.get("page") ?? "1");
    return this.users.list(page);
  }

  @Get("/:id")
  find(ctx: RouteContext<"/:id">) {
    return this.users.find(ctx.params.id);
  }

  @Post("/", { responseHeaders: { "x-created-by": "sunx" } })
  create(ctx: RouteContext) {
    return { id: "u_1" }; // POST 默认返回 201 Created
  }

  @Put("/:id")
  replace(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, replaced: true };
  }

  @Patch("/:id")
  update(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, updated: true };
  }

  @Delete("/:id")
  remove(ctx: RouteContext<"/:id">) {
    this.users.delete(ctx.params.id);
    return null; // null / undefined 自动返回 204 No Content
  }
}
```

### `@Controller` 属性与端点排除

`@Controller` 支持三种调用形式：

- `@Controller(prefix?)`：仅指定路由前缀（默认 `"/"`）。
- `@Controller(options)`：传入完整 `ControllerOptions` 对象。
- `@Controller(prefix, options)`：首参传前缀，次参传其余选项（此时 `options` 中不能再传 `prefix` / `path`）。

#### `ControllerOptions` 属性一览

| 属性 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `prefix` | `string` | `"/"` | Controller 路由前缀（如 `"/users"`，自动归一化；不可与 `path` 同时指定） |
| `path` | `string` | `undefined` | `prefix` 的等价别名，便于与 `defineController({ path })` 保持一致（不可与 `prefix` 同时指定） |
| `middleware` | `readonly MiddlewareInput[]` | `undefined` | 仅作用于当前 Controller 全部路由的局部中间件，与类级 `@Middleware(...)` 等价，支持纯函数、实例对象与 DI Token |
| `timeout` | `number` | `undefined` | 作用于当前 Controller 下全部路由的超时时间（单位毫秒，支持沿基类继承）；优先级：`路由 timeout > Controller timeout > 全局 timeout > 无超时（0）`，详见 [请求超时](/web/timeouts) |
| `includes` | `readonly ControllerIncludeRule[]` | `[]` | 路由白名单列表（`undefined` 或 `[]` 时不做限制）；启用后仅匹配规则的端点进入候选集 |
| `excludes` | `readonly ControllerExcludeRule[]` | `[]` | 需要排除的端点列表（`undefined` 或 `[]` 时不做限制）；与 `includes` 同时非空时参考 `tsconfig.json` 模式：**先按 `includes` 圈定候选路由，再按 `excludes` 从中剔除**。被过滤的端点既不会注册为 HTTP 路由，也不会出现在 `@sunxjs/openapi` 文档中 |

#### `includes` / `excludes` 端点匹配规则（`ControllerFilterRule`）

| 写法 | 示例 | 匹配行为 |
| --- | --- | --- |
| 处理器方法名 | `"list"`、`"remove"` | 按方法名精确匹配对应端点（包含从基类继承的路由方法，以及 `defineController` 中通过 `name` 指定的处理器名） |
| 相对子路径（以 `/` 开头） | `"/internal"`、`"/export"` | 匹配当前 Controller 下该子路径的**全部 HTTP 方法**（路径自动归一化） |

:::tip 适用场景：继承通用基类 Controller 与按环境关闭端点

`@sunxjs/http` 在路由发现阶段会自动沿原型链扫描基类的路由方法、类级 `@SetMetadata` 与 `@Middleware`（子类声明优先覆盖基类）。结合 `excludes`，你可以复用通用 CRUD 基类并按业务需要屏蔽危险端点，或按特性开关禁用整个调试 Controller（即使所有端点均被排除也不会报错）：

:::

```ts
import { Controller, Delete, Get, Post, Put, type RouteContext } from "@sunxjs/http";

abstract class BaseCrudController {
  @Get("/")
  list() {
    return [];
  }

  @Get("/:id")
  find(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id };
  }

  @Put("/:id")
  update(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, updated: true };
  }

  @Delete("/:id")
  remove(ctx: RouteContext<"/:id">) {
    return null;
  }
}

// 1. 白名单复用基类读接口（仅开放 list 与 find），并附加类级中间件
@Controller({
  prefix: "/audit-logs",
  middleware: [requireAuditor],
  includes: ["list", "find"],
})
export class AuditLogsController extends BaseCrudController {}

// 2. 组合使用 includes + excludes（先开放 /ops 路径与 status，再精确排除危险的 seed 方法）
@Controller("/internal", {
  includes: ["/ops", "status"],
  excludes: process.env.NODE_ENV === "production" ? ["seed"] : [],
})
export class InternalController {
  @Get("/status")
  status() {
    return { ok: true };
  }

  @Get("/ops")
  opsInfo() {
    return { env: process.env.NODE_ENV };
  }

  @Post("/ops")
  seed() {
    return { seeded: true };
  }
}
```

### 路径归一化与冲突检测

路径拼接遵循以下确定性规则：

- 前缀与子路径自动补齐前导 `/`，折叠连续 `//`，并去除非根路径的尾部 `/`（因此 `@Controller("users/")` 与 `@Controller("/users")` 完全等价）。
- 启动期同时检测**精确冲突**（相同的 `METHOD + path`）与**结构冲突**（如 `GET /users/:id` 与 `GET /users/:userId` 参数名不同但结构等价），冲突时立即抛出 `HttpDefinitionError`，杜绝静默覆盖。
- 支持 `:param` 动态参数与 `*` 通配符（如 `/files/*`）。

### 函数式写法：`defineController`

如果偏好函数式风格、不想编写 `class` 与装饰器，可以使用 `defineController()`。它支持通过 `inject` 元组注入依赖，并利用路由构建器 `r`（`get` / `post` / `put` / `patch` / `delete` / `head` / `options` / `sse` / `route`）自动推导 `ctx.params` 与 Schema 输入类型，同时支持控制器级/单路由级 `middleware`、`timeout`、`metadata`、`decorators` 以及 `includes` / `excludes`：

```ts
import { defineController } from "@sunxjs/http";

export const ArticlesController = defineController(
  {
    name: "ArticlesController",
    path: "/articles",
    inject: [ArticleService],
    middleware: [cacheHeaders],
  },
  (r, articles) => {
    r.get("/", () => articles.list());

    r.get(
      "/:slug",
      {
        name: "show",
        responseHeaders: { "cache-control": "public, max-age=60" },
        middleware: [trackRead],
      },
      (ctx) => articles.findBySlug(ctx.params.slug),
    );
  },
);
```

无依赖控制器还可以使用更简短的 `defineController("/articles", (r) => { ... })` 或 `defineController((r) => { ... })` 形式。返回值可直接放入模块的 `providers: [ArticlesController]` 中，无需启用 `@sunxjs/transform`。

## 全局路由前缀 `prefix`

在 `HttpModule.forRoot({ prefix: "/api/v1" })` 中设置全局前缀后，所有已发现的 HTTP 路由都会自动拼接归一化前缀，而 Controller 代码本身保持简洁：

```ts
HttpModule.forRoot({
  prefix: "/api/v1",
});
// @Controller("/users") + @Get("/:id")  ==>  GET /api/v1/users/:id
// @Controller("/")      + @Get("/ping") ==>  GET /api/v1/ping
```

:::info 前缀作用域提示

- 全局 `prefix` 作用于所有已发现的 HTTP Controller 路由，也会被 `@sunxjs/openapi` 对齐（见 [OpenAPI 文档](/openapi)）。
- `@sunxjs/http-health` 中间件 `health()` 的 `/livez` 与 `/readyz` 是直接在全局中间件层拦截原始请求路径，不受 `prefix` 影响，因此 K8s 探针始终可访问根路径 `/livez` 与 `/readyz`。

:::

## 路由发现模式

`@sunxjs/http` 提供三种清晰的 Controller / WebSocket 端点发现策略，均要求目标模块已进入应用依赖图（由根模块直接/间接导入，或列入 `HttpModuleOptions.imports`），但 **Controller 本身不需要被模块 `exports`**。

### 1. 默认全应用自动发现（推荐）

省略 `modules`、`controllers` 与 `gateways` 时，`HttpModule` 会自动扫描应用图中全部模块注册的 class Provider，凡带 `@Controller` / `defineController` 或 `@WebSocket` 元数据的类都会自动挂载：

```ts
const root = defineModule({
  name: "Root",
  imports: [
    usersModule,
    ordersModule,
    HttpModule.forRoot({ prefix: "/api/v1" }),
  ],
});
```

### 2. 模块范围限定：`modules`

大型单仓库或按域部署同一代码库时，可以通过 `modules` 将扫描范围限制在指定业务模块内（支持 `defineModule` 对象与 `@Module` 类）：

```ts
HttpModule.forRoot({
  modules: [usersModule, billingModule],
});
```

### 3. 精确模式：`controllers` / `gateways`

只要显式声明了 `controllers` 或 `gateways`，框架就会进入精确模式并**关闭自动扫描**。条目可以直接传 class token，也可以传 `{ controller, module?, middleware? }`：

```ts
HttpModule.forRoot({
  controllers: [
    UsersController, // 唯一 class Provider 时自动推断声明模块
    {
      controller: AdminController,
      module: adminModule,
      middleware: [requireAdmin],
    },
  ],
});
```

:::warning 何时必须显式提供 `module`？

当 Controller 来自工厂 / `useValue` / alias Provider（无 class Provider 声明），或者同一个 token 在多个模块中都声明了 class Provider 时，框架无法唯一推断作用域，必须显式传入 `{ controller, module }`，否则启动期抛出 `HttpDefinitionError`。

:::

## `HttpContext` 与处理器视图 `RouteContext`

中间件接收原始的 `HttpContext`，而路由处理器接收 `RouteContext<S, Path>`——它将声明过的校验源提升为强类型顶层字段，未声明的源保持与 `HttpContext` 相同的原始形态，同时所有上下文属性与响应助手全部直接挂在同一对象上。

| 属性 / 方法 | 类型 | 说明 |
| --- | --- | --- |
| `req` / `request` | `BunRequest` | 底层原始 Bun 请求对象（两者等价） |
| `method` | `HttpMethod` | 当前请求的大写 HTTP 动词 |
| `path` | `string` | 匹配路由的归一化路径模板（未匹配时为实际 pathname） |
| `params` | `Record<string, string>`（或已校验类型） | 路径参数；未校验时使用 `RouteContext<"/:id">` 可自动推导字段名 |
| `query` | `URLSearchParams`（或已校验类型） | 懒解析查询参数（仅按 `?`/`#` 切片，避免完整 `new URL()` 分配） |
| `headers` | `Headers`（或已校验类型） | 原始请求头对象 |
| `route` | `RouteInfo` | 启动期冻结的只读路由信息（`method`、`path`、`controller`、`handler`、`module`、`metadata`、`sse`、`jsonSchema`、`status`） |
| `cookies` | `CookieJar` | 懒解析请求 Cookie、HMAC-SHA256 签名与延迟提交响应 `Set-Cookie`，详见 [Cookie 管理与签名](/web/cookies) |
| `ip` | `string \| undefined` | 懒解析客户端真实 IP，支持 `server.trustedProxies` |
| `state` / `get(key)` / `set(key, val)` | `Map<symbol, unknown>` / 类型化读写 | 请求级中间件共享状态，详见 [类型化状态键](/web/middleware-and-errors) |
| `scope` | `ScopeContext` | 懒创建的请求级 DI 作用域（具备所属模块可见性），请求结束后自动释放 |
| `signal` | `AbortSignal` | 合并客户端断开、服务器 drain 与请求超时的统一中止信号 |
| `onAbort(cb)` | `(reason?: unknown) => () => void` | 零 `AbortController` 分配的被动中止订阅，返回取消订阅函数 |
| `abort(reason?)` | `void` | 主动中止当前请求信号 |
| `json` / `text` / `html` / `redirect` / `noContent` | 响应构造助手 | 快速生成标准 Web `Response` |

### `RouteContext` 泛型与类型安全

`RouteContext<SOrPath, Path>` 接受路径模板字面量或 `RouteSchemas`（由 `defineRouteSchemas` 构造），用于为控制器处理器提供精确的类型推导：

| 泛型写法 | `ctx.params` 类型 | `ctx.query` / `ctx.headers` 类型 | `ctx.body` 类型 | 说明 |
| --- | --- | --- | --- | --- |
| `RouteContext` | `Readonly<Record<string, string>>` | `URLSearchParams` / `Headers` | 无 | 原始视图，需自行调用 `ctx.request.json()` |
| `RouteContext<"/users/:userId/posts/:postId">` | `{ readonly userId: string; readonly postId: string }` | `URLSearchParams` / `Headers` | 无 | 纯编译期路径参数推导（通配符 `*` 推导为 `params["*"]`），零运行期校验开销 |
| `RouteContext<typeof schema>` | 优先取 `schema.params`；否则从 `schema.path` 推导 | 声明对应字段时取校验输出类型，未声明保持原始类型 | 声明 `schema.body` 时存在 | 同时支持 `@Get(schema)` 单参数写法（当 `schema` 包含 `path`） |
| `RouteContext<typeof schema, "/users/:userId/posts">` | 优先取 `schema.params`；否则从第二个泛型路径模板推导 | 同上 | 同上 | 当路径写在装饰器第一参数且仅校验 `query` / `body` 时使用 |

```ts
import {
  Controller,
  defineRouteSchemas,
  Get,
  Post,
  type RouteContext,
} from "@sunxjs/http";
import { z } from "zod";

// 仅校验 query，路径参数保持字符串并由路径模板推导
const listPostsSchema = defineRouteSchemas({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().max(100).default(20),
    tag: z.string().optional(),
  }),
});

// 在 schema 中声明 path，可直接配合单参数 @Post(createPostSchema) 使用
const createPostSchema = defineRouteSchemas({
  path: "/users/:userId/posts",
  params: z.object({ userId: z.string().uuid() }),
  headers: z.object({ "x-idempotency-key": z.string().min(1).optional() }),
  body: z.object({
    title: z.string().min(1),
    content: z.string().min(1),
  }),
});

@Controller("/api")
export class PostsController {
  // 1. 仅使用路径模板泛型：零运行期 Schema 开销，params 具备精确字段提示
  @Get("/users/:userId/posts/:postId")
  getPost(ctx: RouteContext<"/users/:userId/posts/:postId">) {
    return {
      userId: ctx.params.userId, // string
      postId: ctx.params.postId, // string
      format: ctx.query.get("format") ?? "json", // URLSearchParams
    };
  }

  // 2. Schema + 路径模板联合泛型：query 来自 Zod 校验，params.userId 来自路径模板
  @Get("/users/:userId/posts", listPostsSchema)
  listPosts(ctx: RouteContext<typeof listPostsSchema, "/users/:userId/posts">) {
    return {
      userId: ctx.params.userId, // string
      page: ctx.query.page, // number
      limit: ctx.query.limit, // number
      tag: ctx.query.tag, // string | undefined
    };
  }

  // 3. 单参数 Schema 写法：params / headers / body 全部强类型且运行期自动校验（失败返回 400）
  @Post(createPostSchema)
  createPost(ctx: RouteContext<typeof createPostSchema>) {
    return {
      userId: ctx.params.userId, // string (UUID)
      idempotencyKey: ctx.headers["x-idempotency-key"], // string | undefined
      title: ctx.body.title, // string
      content: ctx.body.content, // string
    };
  }
}
```

此外，如果你偏好完全免手写 `RouteContext<...>` 泛型注解，可以使用函数式 `defineController`：调用 `r.get("/:id", schema, (ctx) => ...)` 时，TypeScript 会自动从路径字面量与 `schema` 推导出完整的 `ctx` 类型。

:::info 为什么 `RouteContext` 不接受纯 TypeScript 接口来约束 `query` / `body`？

未绑定 Schema 时，运行期的 `ctx.query` 是 `URLSearchParams` 实例、`ctx.headers` 是 `Headers` 实例，且框架不会预先消费请求体流。如果允许 `RouteContext<{ query: { page: number } }>` 这样的纯编译期接口，类型系统就会与运行期对象产生背离（运行时访问 `ctx.query.page` 实际为 `undefined`）。通过 `defineRouteSchemas`（兼容 Zod / Valibot / ArkType / TypeBox 与 `createSchemaAdapter`）驱动类型推导，可以保证**编译期类型与运行期数据结构 100% 一致**。详见 [请求校验与 Schema](/web/validation)。

:::

### 客户端 IP 与 `server.trustedProxies`

`ctx.ip` 默认忽略 `X-Forwarded-For` 请求头以防止客户端伪造 IP，直接返回底层 TCP 对端地址。在反向代理（Nginx、Cloudflare、ALB、Envoy）之后部署时，通过 `server.trustedProxies` 精确声明信任边界：

| `trustedProxies` 取值 | 解析行为 |
| --- | --- |
| `false` / 省略（默认） | 忽略 `X-Forwarded-For`，始终返回直连对端 IP |
| `true` | 信任全部代理，取 `X-Forwarded-For` 中第一个非空 IP（仅建议内网受控入口使用） |
| 非负整数 `N` | 信任最后 `N` 跳代理，取 `chain[Math.max(0, chain.length - N)]` |
| `readonly string[]` | 仅当直连 IP 在白名单内时，从右向左跳过白名单代理，返回首个非代理 IP |
| `(remoteAddress, req) => boolean` | 自定义可信代理判定函数（如 CIDR 匹配） |

```ts
HttpModule.forRoot({
  server: {
    // 例如 Nginx / ALB 单层代理场景
    trustedProxies: ["127.0.0.1", "10.0.0.10"],
  },
});
```

### 请求级作用域 `ctx.scope` 与协作取消 `signal` / `onAbort`

- **`ctx.scope`**：首次访问时创建与当前 Controller 模块可见性一致的 `"request"` 作用域，请求完成（或超时）后框架自动调用 `scope.dispose()`（详见 [作用域与生命周期](/guide/core/scopes-and-lifecycle)）。
- **`ctx.signal` 与 `ctx.onAbort(cb)`**：客户端主动断开、请求超时或服务器排空超时都会触发中止。下游查询支持 `AbortSignal` 时传入 `ctx.signal`；如果仅需在中间件或日志中被动记录中止事件，优先使用 `ctx.onAbort(cb)`，它在热路径不分配 `AbortController`。

```ts
@Get("/reports/:id")
async generateReport(ctx: RouteContext<"/reports/:id">) {
  const tx = await ctx.scope.resolve(RequestTracer);
  const stop = ctx.onAbort((reason) => {
    tx.markAborted(reason);
  });

  try {
    const res = await fetch(`https://analytics.internal/reports/${ctx.params.id}`, {
      signal: ctx.signal,
    });
    return await res.json();
  } finally {
    stop();
  }
}
```

## 响应归一化与响应助手

路由处理器可以直接返回业务数据，也可以返回标准 `Response` 或调用上下文/包顶层导出的响应助手（`json`、`text`、`html`、`redirect`、`noContent`）。

### 返回值归一化规则

| 处理器返回值 | 最终响应 `Content-Type` | 默认状态码 | 说明 |
| --- | --- | --- | --- |
| `Response` 实例 | 保持原样 | 保持原样 | 透传，不应用路由级 `responseHeaders` 与 `status` |
| `SseStream` | `text/event-stream` | `200` | 自动纳入长连接追踪，合并 `responseHeaders` |
| `null` / `undefined` | 无 | `204`（显式声明 `status` 时使用该值） | 无响应体 |
| `string` | `text/plain; charset=utf-8` | `POST` 为 `201`，其余为 `200` | `204`、`205`、`304` 不返回正文，普通对象和数组也遵循此规则 |
| 普通对象 / 数组 / 数字 / 布尔 | `application/json; charset=utf-8` | `POST` 为 `201`，其余为 `200` | 不可 JSON 序列化时抛出 500 `HttpError` |

### 覆盖默认状态码与静态响应头

在路由装饰器第二个参数中声明 `status` 与 `responseHeaders`（启动期预归一化，避免每请求重复创建 `Headers`）：

```ts
import { Controller, Get, HttpStatus, Post, type RouteContext } from "@sunxjs/http";

@Controller("/jobs")
export class JobsController {
  // POST 覆盖默认 201，改为 202 Accepted 并附带响应头
  @Post("/export", {
    status: HttpStatus.ACCEPTED,
    responseHeaders: { "x-queue": "exports" },
  })
  enqueue() {
    return { jobId: "job_987", queued: true };
  }

  // 使用响应助手直接控制状态码、头与内容类型
  @Get("/legacy")
  legacy(ctx: RouteContext) {
    return ctx.redirect("/api/v1/jobs", HttpStatus.MOVED_PERMANENTLY);
  }

  @Get("/preview")
  preview(ctx: RouteContext) {
    return ctx.html("<h1>Export Preview</h1>", {
      headers: { "cache-control": "no-store" },
    });
  }

  @Get("/empty")
  empty(ctx: RouteContext) {
    return ctx.noContent({ headers: { "x-checked": "1" } });
  }
}
```

## Cookie 读取、签名与安全校验

`ctx.cookies` 提供 RFC 6265 懒解析、安全前缀校验（`__Secure-` / `__Host-` / `SameSite=None`）、HMAC-SHA256 签名与零停机密钥轮换（`setSigned` / `getSigned`）以及响应前延迟提交能力。完整 API、密钥轮换流程与 CORS/CSRF 组合最佳实践见独立章节 [Cookie 管理与签名](/web/cookies)。
