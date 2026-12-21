# 控制器

控制器负责接收 HTTP 请求、调用业务服务并返回响应。在 Sunx 中，`@Controller` 类本身就是**标准的 DI Provider**：只需要注册到模块的 `providers` 数组中，启动时 `HttpServer` 会自动扫描全部 `@Controller` 元数据，并将路由编译到 `Bun.serve` 的原生 `routes` 路由表上，以获得接近原生 Bun 的分发性能。

:::info 编译期路由表与动态兜底

启动阶段，Sunx 将静态与参数路由直接写入 `Bun.serve({ routes })`，同时构建按 HTTP 方法分组的静态 Map + 分段前缀树（`compileRouteMatcher`）用于 `app.inject()` 零端口测试及 `HEAD`/兜底分发。如果两条路由出现结构冲突，启动时会立即抛出 `HttpDefinitionError`。

:::

## `@Controller` 装饰器选项

`@Controller` 支持三种调用形式：`@Controller(prefix?)`、`@Controller(options)` 和 `@Controller(prefix, options)`：

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Delete, Get, type Input } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

@Injectable(CatsService)
@Controller("/cats", {
  // 可选：对当前控制器下的所有路由生效的中间件
  middleware: [],
  // 可选：排除特定路由，支持方法名、路径、方法+路径三种规则
  excludes: [
    "debugDump", // 1. 按处理器方法名排除
    "/internal", // 2. 按控制器内相对路径排除（匹配所有 HTTP 方法）
    "DELETE /:id", // 3. 按 "METHOD /path" 排除（等价于 { method: "DELETE", path: "/:id" }）
  ],
})
export class CatsController {
  constructor(private readonly catsService: CatsService) {}

  @Get("/")
  list() {
    return this.catsService.findAll();
  }

  @Get("/internal")
  internal() {
    return { secret: true };
  }

  @Get("/debug")
  debugDump() {
    return { dump: true };
  }

  @Delete("/:id")
  remove(input: Input<{}, "/:id">) {
    return this.catsService.remove(input.params.id);
  }
}
```

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `prefix` | `string` | 路由前缀；与 `path` **互斥**，同时传入会在启动时抛出 `HttpDefinitionError` |
| `path` | `string` | `prefix` 的别名；与 `prefix` **互斥**，在 `@Controller(prefix, options)` 第二参数中也不能再出现 |
| `middleware` | `readonly MiddlewareInput[]` | 绑定到该控制器的中间件列表，详见 [中间件](/overview/middleware) |
| `excludes` | `readonly ControllerExcludeRule[]` | 从注册表中剔除指定路由，规则支持以下三种形态（对象规则也允许仅传 `{ path }`） |

`excludes` 的三种规则形态：

1. **处理器方法名**：如 `"debugDump"`（不以 `/` 开头且不含 HTTP 方法前缀）。
2. **相对路径**：如 `"/internal"` 或 `{ path: "/internal" }`（匹配该路径下的全部方法）。
3. **方法 + 路径**：如 `"DELETE /:id"` 或 `{ method: "DELETE", path: "/:id" }`（精确匹配单个方法与路径）。

## HTTP 方法装饰器

`@sunxjs/http` 导出以下标准方法装饰器，每个方法仅允许声明一条路由装饰器（重复声明会抛出 `HttpDefinitionError`）：

| 装饰器 | HTTP 方法 | 默认成功状态码 | 说明 |
| --- | --- | --- | --- |
| `@Get(path?, schemas?)` | `GET` | `200 OK` | 读取资源，`path` 默认 `"/"` |
| `@Post(path?, schemas?)` | `POST` | `201 Created` | 创建资源；通过 `defaultStatusFor("POST")` 默认返回 `201` |
| `@Put(path?, schemas?)` | `PUT` | `200 OK` | 整体替换资源 |
| `@Patch(path?, schemas?)` | `PATCH` | `200 OK` | 局部更新资源 |
| `@Delete(path?, schemas?)` | `DELETE` | `200 OK` | 删除资源（若返回 `null`/`undefined` 则为 `204`） |
| `@Head(path?, schemas?)` | `HEAD` | `200 OK` | 仅返回响应头 |
| `@Options(path?, schemas?)` | `OPTIONS` | `200 OK` | 查询可用选项 |
| `@Sse(path?, schemas?)` | `GET` | `200 OK` | 声明 Server-Sent Events 流，处理器返回 `SseStream`、`AsyncIterable<SseEvent>` 或 `Response` |

:::tip 零参数快路径

当处理器方法签名不接收任何参数（且未使用 `arguments`）时，Sunx 会自动省略 `HttpContext` 的创建开销，进一步降低热路径分配。

:::

## 读取请求数据

Sunx **不使用**参数装饰器（如 `@Body()` 或 `@Param()`），而是统一通过单个参数 `input: Input<S, Path>`（继承自 `HttpContext`）读取所有请求信息：

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, type Input } from "@sunxjs/http";

@Injectable()
@Controller("/cats")
export class CatsController {
  // 第二个泛型参数 "/:id" 会自动推导 input.params 为 { readonly id: string }
  @Get("/:id")
  findOne(input: Input<{}, "/:id">) {
    const id = input.params.id; // 类型安全的路径参数
    const expand = input.query.get("expand"); // URLSearchParams
    const userAgent = input.headers.get("user-agent"); // 标准 Fetch Headers
    const theme = input.cookies.get("theme"); // CookieJar，支持读写与签名
    const clientIp = input.ip; // string | undefined（受 server.trustedProxies 控制）
    return { id, expand, userAgent, theme, clientIp };
  }

  @Post("/")
  async create(input: Input) {
    // 通过原生 BunRequest 读取请求体（也可使用别名 input.req.json()）
    const body = (await input.request.json()) as { name: string };
    // @Post 默认返回 201 Created
    return { id: Bun.randomUUIDv7(), name: body.name };
  }
}
```

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| `input.params` | `RouteParams<Path>` 或校验后类型 | 路径参数，支持从路径字面量自动推导（通配符 `*` 对应 `params["*"]`） |
| `input.query` | `URLSearchParams` 或校验后类型 | 延迟解析的查询参数 |
| `input.headers` | `Headers` 或校验后类型 | 原生请求头集合 |
| `input.cookies` | `CookieJar` | 按需创建的 Cookie 读写器 |
| `input.ip` | `string \| undefined` | 解析后的客户端 IP；仅在配置 `server.trustedProxies` 时信任 `X-Forwarded-For` |
| `input.request` / `input.req` | `BunRequest` | 底层原生请求对象，用于调用 `.json()`、`.text()`、`.formData()` 或流式读取 |

若传入 `schemas`（如 Zod 等 Standard Schema v1 校验器），`input.params`、`input.query`、`input.headers` 与 `input.body` 会自动收窄为校验后的输出类型。

## 响应归一化与辅助函数

### 自动归一化规则

处理器直接返回普通值时，框架会按以下规则自动构造 `Response`：

| 返回值 | 状态码 | `Content-Type` | 说明 |
| --- | --- | --- | --- |
| `Response` 实例 | 原样透传 | 原样透传 | 跳过归一化与默认状态码 |
| `SseStream` 实例 | `200`（或显式状态） | `text/event-stream` | 自动调用 `result.toResponse()` |
| 普通对象 / 数组 | `200`（`@Post` 默认 `201`） | `application/json; charset=utf-8` | 使用 `JSON.stringify` 序列化；不可序列化时抛出 500 `HttpError` |
| `string` | `200`（`@Post` 默认 `201`） | `text/plain; charset=utf-8` | 直接写入文本响应体 |
| `null` / `undefined` | `204 No Content` | 无 | 返回空响应体（若在 schema 中显式指定了 `status` 则优先使用） |

### 显式响应辅助函数

你可以从 `@sunxjs/http` 导入独立函数，也可以直接调用上下文上的同名方法（如 `ctx.json(...)`）：

| 顶层函数 | 上下文方法 | 默认状态码 | 默认 `Content-Type` |
| --- | --- | --- | --- |
| `json(value, init?)` | `ctx.json(value, init?)` | `200` | `application/json; charset=utf-8` |
| `text(value, init?)` | `ctx.text(value, init?)` | `200` | `text/plain; charset=utf-8` |
| `html(value, init?)` | `ctx.html(value, init?)` | `200` | `text/html; charset=utf-8` |
| `redirect(url, status?)` | `ctx.redirect(url, status?)` | `302` | 无（设置 `Location` 头） |
| `noContent(init?)` | `ctx.noContent(init?)` | `204` | 无 |

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, html, json, noContent, redirect, text, type HttpContext } from "@sunxjs/http";

@Injectable()
@Controller("/examples")
export class ExamplesController {
  @Get("/json")
  getJson() {
    return json({ ok: true }, { status: 201, headers: { "x-source": "helper" } });
  }

  @Get("/ctx-json")
  getCtxJson(ctx: HttpContext) {
    return ctx.json({ ok: true }, { status: 200 });
  }

  @Get("/text")
  getText() {
    return text("plain text");
  }

  @Get("/html")
  getHtml() {
    return html("<h1>Hello Sunx</h1>");
  }

  @Get("/old")
  oldRoute() {
    return redirect("/examples/json", 301);
  }

  @Get("/empty")
  empty() {
    return noContent();
  }
}
```

## 集中式声明：`defineController` 与 `describeController`

当你的团队偏好集中管理路由表、或希望避免在方法上分散书写装饰器时，可以使用类装饰器 `defineController(def)`：

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { defineController, describeController, type Input } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

@Injectable(CatsService)
@defineController({
  path: "/cats",
  // 可选：控制器级中间件与排除规则，语义与 @Controller 相同
  middleware: [],
  excludes: ["debugDump"],
  // 集中声明每条路由的方法、路径与处理器方法名
  routes: [
    { method: "GET", path: "/", handler: "list" },
    { method: "GET", path: "/:id", handler: "findOne" },
    { method: "POST", path: "/", handler: "create" },
    { method: "GET", path: "/debug", handler: "debugDump" },
  ],
})
export class CatsController {
  constructor(private readonly catsService: CatsService) {}

  list() {
    return this.catsService.findAll();
  }

  findOne(input: Input<{}, "/:id">) {
    return this.catsService.findOne(input.params.id);
  }

  async create(input: Input) {
    return this.catsService.create((await input.request.json()) as { name: string });
  }

  debugDump() {
    return { debug: true };
  }
}

// 只读自省：无需启动容器或实例化控制器，即可读取已编译的 RouteInfo[]
const routes = describeController(CatsController, { moduleName: "CatsModule" });
console.log(routes.map((r) => `${r.method} ${r.path} -> ${r.controller}.${r.handler}`));
```

`describeController(controller, { moduleName? })` 会通过原型链读取控制器元数据而不执行构造函数，返回冻结的 `readonly RouteInfo[]`，非常适合用于启动前路由审计、文档生成或单元测试。

更深入的路由前缀、通配符、参数解码与流式响应机制，请继续阅读 [控制器、路由与响应](/web/controllers-and-routing)。
