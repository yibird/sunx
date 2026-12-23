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
import { Controller, Delete, Get, type RouteContext } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

@Injectable(CatsService)
@Controller("/cats", {
  // 可选：对当前控制器下的所有路由生效的中间件
  middleware: [],
  // 可选：控制器级请求超时时间（毫秒，可被单路由 timeout 覆盖，0 表示不限超时）
  timeout: 10_000,
  // 可选：白名单筛选路由（为空或 [] 时不限制）
  includes: ["list", "/items"],
  // 可选：排除特定路由（与 includes 同时非空时，从 includes 结果中二次剔除）
  excludes: [
    "removeItems", // 1. 按处理器方法名匹配
    "/internal", // 2. 按控制器内相对路径匹配（覆盖该路径下的所有 HTTP 方法）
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

  @Get("/items")
  listItems() {
    return this.catsService.findAll();
  }

  @Delete("/items")
  removeItems(ctx: RouteContext) {
    return this.catsService.remove(ctx.query.get("id") ?? "");
  }
}
```

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `prefix` | `string` | 路由前缀；与 `path` **互斥**，同时传入会在启动时抛出 `HttpDefinitionError` |
| `path` | `string` | `prefix` 的别名；与 `prefix` **互斥**，在 `@Controller(prefix, options)` 第二参数中也不能再出现 |
| `middleware` | `readonly MiddlewareInput[]` | 绑定到该控制器的中间件列表，详见 [中间件](/overview/middleware) |
| `timeout` | `number` | 控制器级请求超时时间（单位：毫秒，非负有限数，支持沿基类继承）；优先级：`路由 timeout > Controller timeout > 全局 timeout > 无超时`，传 `0` 可显式关闭超时，详见 [请求超时](/web/timeouts) |
| `includes` | `readonly ControllerIncludeRule[]` | 路由白名单规则（`undefined` 或 `[]` 视为未启用，不做过滤） |
| `excludes` | `readonly ControllerExcludeRule[]` | 路由黑名单规则（`undefined` 或 `[]` 视为未启用；与 `includes` 同时非空时遵循 `tsconfig.json` 模式：先经 `includes` 圈定范围，再由 `excludes` 剔除） |

`includes` 与 `excludes` 共用以下两种规则形态：

1. **处理器方法名**：如 `"list"`、`"removeItems"`（不以 `/` 开头，精确匹配对应路由方法，包括从基类继承的方法）。
2. **相对路径**：如 `"/items"`、`"/internal"`（必须以 `/` 开头，匹配该子路径下的全部 HTTP 方法）。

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

Sunx **不使用**参数装饰器（如 `@Body()` 或 `@Param()`），而是统一通过单个参数 `ctx: RouteContext<S, Path>`（继承自 `HttpContext`）读取所有请求信息：

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, type RouteContext } from "@sunxjs/http";

@Controller("/cats")
export class CatsController {
  // 传入路径模板字面量 "/:id"，自动推导 ctx.params 为 { readonly id: string }
  @Get("/:id")
  findOne(ctx: RouteContext<"/:id">) {
    const id = ctx.params.id; // 类型安全的路径参数
    const expand = ctx.query.get("expand"); // URLSearchParams
    const userAgent = ctx.headers.get("user-agent"); // 标准 Fetch Headers
    const theme = ctx.cookies.get("theme"); // CookieJar，支持读写与签名
    const clientIp = ctx.ip; // string | undefined（受 server.trustedProxies 控制）
    return { id, expand, userAgent, theme, clientIp };
  }

  @Post("/")
  async create(ctx: RouteContext) {
    // 通过原生 BunRequest 读取请求体（也可使用别名 ctx.req.json()）
    const body = (await ctx.request.json()) as { name: string };
    // @Post 默认返回 201 Created
    return { id: Bun.randomUUIDv7(), name: body.name };
  }
}
```

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| `ctx.params` | `RouteParams<Path>` 或校验后类型 | 路径参数，支持从路径字面量自动推导（通配符 `*` 对应 `params["*"]`） |
| `ctx.query` | `URLSearchParams` 或校验后类型 | 延迟解析的查询参数 |
| `ctx.headers` | `Headers` 或校验后类型 | 原生请求头集合 |
| `ctx.cookies` | `CookieJar` | 按需创建的 Cookie 读写器 |
| `ctx.ip` | `string \| undefined` | 解析后的客户端 IP；仅在配置 `server.trustedProxies` 时信任 `X-Forwarded-For` |
| `ctx.request` / `ctx.req` | `BunRequest` | 底层原生请求对象，用于调用 `.json()`、`.text()`、`.formData()` 或流式读取 |

### `RouteContext` 泛型与类型安全

`RouteContext<SOrPath, Path>` 支持以下 3 种常用泛型形态，按需在「零运行期校验开销」与「编译期 + 运行期完整类型安全」之间切换：

| 写法 | `ctx.params` | `ctx.query` / `ctx.headers` | `ctx.body` | 适用场景 |
| --- | --- | --- | --- | --- |
| `RouteContext` | `Readonly<Record<string, string>>` | `URLSearchParams` / `Headers` | 无（通过 `ctx.request` 手动读取） | 无需校验的简单端点 |
| `RouteContext<"/:id">` | `{ readonly id: string }` | `URLSearchParams` / `Headers` | 无 | 仅需路径参数类型提示、零运行期 Schema 开销 |
| `RouteContext<typeof schema>` / `RouteContext<typeof schema, "/:id">` | 按 `schema.params` 推导（未声明时按路径模板推导） | 按 `schema.query` / `schema.headers` 推导（未声明保持原始形态） | 仅声明 `schema.body` 时存在 | 同时获得 `params` / `query` / `headers` / `body` 类型推导与运行期自动校验 |

配合 `defineRouteSchemas`（兼容 Zod、Valibot、ArkType 等任意 Standard Schema v1 校验器），可直接为 `params`、`query`、`headers`、`body` 提供端到端类型安全，校验失败时框架自动返回 `400`：

```ts
import { Controller, defineRouteSchemas, Get, Post, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const listCatsSchema = defineRouteSchemas({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    breed: z.string().optional(),
  }),
});

const createCatSchema = defineRouteSchemas({
  params: z.object({ ownerId: z.string().uuid() }),
  body: z.object({ name: z.string().min(1), age: z.number().int().nonnegative() }),
});

@Controller("/owners")
export class OwnerCatsController {
  // 第二个泛型参数推导未校验的 params.ownerId，同时 query 来自 schema 校验结果
  @Get("/:ownerId/cats", listCatsSchema)
  list(ctx: RouteContext<typeof listCatsSchema, "/:ownerId/cats">) {
    const ownerId: string = ctx.params.ownerId;
    const page: number = ctx.query.page;
    const breed: string | undefined = ctx.query.breed;
    return { ownerId, page, breed };
  }

  // 同时校验 params 与 body，校验失败自动返回 400
  @Post("/:ownerId/cats", createCatSchema)
  create(ctx: RouteContext<typeof createCatSchema>) {
    return {
      id: Bun.randomUUIDv7(),
      ownerId: ctx.params.ownerId, // string (UUID)
      name: ctx.body.name, // string
      age: ctx.body.age, // number
    };
  }
}
```

:::info 为什么不支持直接传入纯 TypeScript 接口（如 `RouteContext<{ query: { page: number } }>`）？

TypeScript 接口在运行期会被完全擦除：未声明 `query` / `body` Schema 时，运行期 `ctx.query` 实际上是 `URLSearchParams` 实例，且框架不会主动读取请求体流。如果允许直接塞入纯类型接口，编译期类型就会与运行期真实值不一致。因此 Sunx 刻意要求 `query` / `headers` / `body` 的类型必须来源于真实运行的 Schema；使用函数式 [`defineController`](#函数式控制器definecontroller) 时，甚至连 `RouteContext<...>` 都无需手写，框架会自动根据路径与 Schema 推导 `ctx` 类型。完整校验用法见 [请求校验与 Schema](/web/validation)。

:::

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

## 函数式控制器：`defineController`

与 `@sunxjs/core` 同时支持 `@Module` 与 `defineModule` 一致，`@sunxjs/http` 除了 Class + 装饰器写法外，也提供函数式的 `defineController`。它会自动根据 `inject` 元组推导依赖参数，并根据路径模板与 Schema 自动推导 `ctx.params`、`ctx.body` 等类型（无需手写 `RouteContext<...>`），返回值可直接注册到模块 `providers` 中并被 `HttpModule` 与 `@sunxjs/openapi` 自动发现：

```ts
// src/cats.controller.ts
import { LOGGER } from "@sunxjs/core";
import { defineController } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

// 1. 无依赖简写
export const HealthController = defineController("/health", (r) => {
  r.get("/", () => ({ ok: true }));
});

// 2. 带依赖注入、局部中间件与端点排除
export const CatsController = defineController(
  {
    name: "CatsController", // 可选：用于日志、RouteInfo.controller 与 OpenAPI 标签推导
    path: "/cats",
    inject: [CatsService, LOGGER],
    middleware: [],
    timeout: 10_000,
    excludes: ["debugDump"],
  },
  (r, catsService, logger) => {
    r.get("/", () => catsService.findAll());

    // ctx.params.id 自动推导为 string
    r.get("/:id", (ctx) => catsService.findOne(ctx.params.id));

    r.post("/", async (ctx) => {
      logger.info("Creating cat");
      return catsService.create((await ctx.request.json()) as { name: string });
    });

    r.get("/debug", { name: "debugDump" }, () => ({ debug: true }));
  },
);
```

更深入的路由前缀、通配符、参数解码与流式响应机制，请继续阅读 [控制器、路由与响应](/web/controllers-and-routing)。
