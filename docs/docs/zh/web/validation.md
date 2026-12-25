# 类型安全输入校验

`@sunxjs/http` 本身不包含、也不强制依赖任何第三方校验库。框架原生实现 **Standard Schema v1** 协议，并通过可选子路径 `@sunxjs/http/typebox` 与 `createSchemaAdapter()` 支持 TypeBox 及自定义验证器。

未声明 Schema 的输入源**不会被读取或解析**；声明过的输入源在中间件之后、处理器之前完成解码、校验与类型转换，并自动以完整静态类型注入到 `RouteContext<S, Path>` 中。

## Standard Schema v1 零适配器接入

任何遵循 Standard Schema v1 规范的验证库均可直接传入路由装饰器的第二个参数（已完整验证 **Zod 4**、**Valibot** 与 **ArkType**）：

### Zod

```ts
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const createUserSchema = defineRouteSchemas({
  headers: z.object({
    "x-tenant-id": z.string().min(1),
  }),
  body: z.object({
    name: z.string().min(2).max(64),
    age: z.coerce.number().int().positive(),
    email: z.email(),
  }),
});

const getUserSchema = defineRouteSchemas({
  params: z.object({
    id: z.coerce.number().int().positive(),
  }),
  query: z.object({
    expand: z.enum(["profile", "roles"]).optional(),
    tags: z.union([z.string(), z.array(z.string())]).optional(),
  }),
});

@Controller("/users")
export class UsersController {
  @Post("/", createUserSchema)
  create(ctx: RouteContext<typeof createUserSchema>) {
    // ctx.headers["x-tenant-id"] -> string
    // ctx.body                   -> { name: string; age: number; email: string }
    return {
      tenant: ctx.headers["x-tenant-id"],
      user: ctx.body,
    };
  }

  @Get("/:id", getUserSchema)
  find(ctx: RouteContext<typeof getUserSchema, "/:id">) {
    // ctx.params.id   -> number（已校验并转换）
    // ctx.query.expand -> "profile" | "roles" | undefined
    // ctx.req.params  -> 原始字符串参数始终可从 ctx.req 读取
    return {
      id: ctx.params.id,
      expand: ctx.query.expand,
    };
  }
}
```

### Valibot 与 ArkType

由于均原生支持 Standard Schema v1，写法与 Zod 完全一致：

```ts
import * as v from "valibot";
import { type } from "arktype";
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";

// Valibot
const searchSchema = defineRouteSchemas({
  query: v.object({
    q: v.pipe(v.string(), v.minLength(1)),
    limit: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1)), "20"),
  }),
});

// ArkType
const updateRoleSchema = defineRouteSchemas({
  params: type({ id: "string.numeric.parse" }),
  body: type({ role: "'admin' | 'member'" }),
});

@Controller("/directory")
export class DirectoryController {
  @Get("/search", searchSchema)
  search(ctx: RouteContext<typeof searchSchema>) {
    // ctx.query -> { q: string; limit: number }
    return ctx.query;
  }

  @Post("/:id/role", updateRoleSchema)
  updateRole(ctx: RouteContext<typeof updateRoleSchema, "/:id/role">) {
    // ctx.params.id -> number, ctx.body.role -> "admin" | "member"
    return { id: ctx.params.id, role: ctx.body.role };
  }
}
```

## TypeBox 适配器

TypeBox 生成原生 JSON Schema，兼具极高校验吞吐与开箱即用的 OpenAPI 文档元数据。安装可选 peer dependency `@sinclair/typebox` 后，从 `@sunxjs/http/typebox` 导入 `typebox()` 适配器：

```sh
bun add @sinclair/typebox
```

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";

const ParamsSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
});

const CreateOrderSchema = Type.Object({
  sku: Type.String({ minLength: 1 }),
  quantity: Type.Integer({ minimum: 1, default: 1 }),
});

const createOrderRoute = defineRouteSchemas({
  params: typebox(ParamsSchema),
  body: typebox(CreateOrderSchema),
});

@Controller("/stores/:id/orders")
export class StoreOrdersController {
  @Post("/", createOrderRoute)
  create(ctx: RouteContext<typeof createOrderRoute, "/:id">) {
    // ctx.params.id       -> number
    // ctx.body.quantity   -> number（缺省自动补默认值 1）
    return { storeId: ctx.params.id, order: ctx.body };
  }
}
```

`typebox(schema)` 在创建期通过 `TypeCompiler.Compile(schema)` 预编译校验器，运行期按 **Clone → Clean → Default → Convert → Check → Decode** 管线处理，并自动将原始 JSON Schema 暴露给 `route.jsonSchema` 供 `@sunxjs/openapi` 读取。

### 自定义验证器 

如需接入其他校验库或手写高性能业务校验规则，使用 `createSchemaAdapter<T>(validate, options?)`。契约要求：校验失败通过返回 `{ issues }` 表达，不要以抛出异常表示普通字段校验失败：

```ts
import { createSchemaAdapter, defineRouteSchemas } from "@sunxjs/http";

const EvenIdParams = createSchemaAdapter<{ id: number }>(
  (value) => {
    const id = Number((value as { id?: unknown }).id);
    if (!Number.isInteger(id) || id % 2 !== 0) {
      return {
        issues: [{ message: "id must be an even integer", path: ["id"] }],
      };
    }
    return { value: { id } };
  },
  {
    // 可选：提供给 OpenAPI 的 JSON Schema 元数据
    jsonSchema: {
      type: "object",
      properties: { id: { type: "integer" } },
      required: ["id"],
    },
  },
);

const routeSchema = defineRouteSchemas({ params: EvenIdParams });
```

## `defineRouteSchemas` 与 `RouteContext<S, Path>` 类型推导

函数式控制器会合并控制器前缀和子路由的参数。例如 `defineController("/org/:org", ...)` 下，`/info` 有 `org`，`/users/:id` 同时有 `org` 和 `id`。显式声明 `params` Schema 时以其输出为准。

`defineRouteSchemas` 在运行时原样返回传入对象，不增加任何运行时开销，唯一作用是利用 TypeScript `const` 类型参数保留 Schema 与路径选项的字面量类型，让 `RouteContext<typeof schema, Path>` 精确推导出全部四个输入源：

| 输入源 | 声明了 Schema 时 | 未声明 Schema 时 | 传入验证器的原始形态 |
| --- | --- | --- | --- |
| `params` | `InferSchemaOutput<S["params"]>` | `RouteParams<Path>`（各 `:param` 为 `string`） | `Record<string, string>` |
| `query` | `InferSchemaOutput<S["query"]>` | `URLSearchParams` | `Object.create(null)` 对象：单值为 `string`，重复键为 `string[]` |
| `headers` | `InferSchemaOutput<S["headers"]>` | `Headers` | `Object.create(null)` 对象：全部键为小写 `string` |
| `body` | `InferSchemaOutput<S["body"]>` | 属性不存在（`"body" in ctx === false`） | 按 `Content-Type` 解码后的值 |

:::tip 原型污染防护

`query`、表单 `body` 与 `headers` 在送入验证器前均使用 `Object.create(null)` 构造无原型对象，避免恶意客户端传入 `__proto__` 或 `constructor` 键污染原型链。

:::

### `RouteSchemas` 完整配置项

输入源 Schema 与响应/超时/上传配置统一写在装饰器第二个参数对象中（**不要**再包一层 `{ schema: ... }`）：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `params` | `HttpSchema` | `undefined` | 路径参数校验 Schema |
| `query` | `HttpSchema` | `undefined` | 查询参数校验 Schema |
| `headers` | `HttpSchema` | `undefined` | 请求头校验 Schema（键为小写） |
| `body` | `HttpSchema` | `undefined` | 请求体校验 Schema |
| `response` | `HttpSchema \| Readonly<Record<number, HttpSchema>>` | `undefined` | 响应结构 Schema（单 Schema 作用于成功状态码，或按状态码 `{ 200: ..., 201: ... }` 映射），同时驱动运行期白名单序列化/校验与 OpenAPI 生成 |
| `responseMode` | `"strip" \| "validate" \| "none"` | 继承全局 `responseMode`（默认 `"strip"`） | 单路由响应 Schema 运行期策略覆盖 |
| `status` | `number` | `POST` 201 / 其余 200 | 显式成功状态码（200–599） |
| `responseHeaders` | `Bun.HeadersInit` | `undefined` | 静态响应头覆盖（仅作用于非 `Response` 返回值） |
| `timeout` | `number` | 继承全局 `timeout` | 单路由超时覆盖（毫秒），`0` 表示该路由不超时 |
| `preserveRawBody` | `boolean` | `false` | 校验 `body` 前克隆请求，允许处理器再次读取 `ctx.req` 原始体 |
| `limits` | `MultipartLimits` | `undefined` | `multipart/form-data` 文件大小、数量与 MIME 白名单限制 |

## 请求体解码规则

仅当路由声明了 `body` Schema 时，框架才会按 `Content-Type`（去掉 `; charset=...` 等参数并转小写）自动解码请求体：

| `Content-Type` | 解码方式与传递给验证器的值 | 异常行为 |
| --- | --- | --- |
| `application/json` 或 `*+json`（如 `application/merge-patch+json`） | `JSON.parse()`；空请求体返回 `undefined` | JSON 语法错误 → 400 `HttpValidationError`（`source: "body"`） |
| `application/x-www-form-urlencoded` | `request.formData()` → 扁平对象（重复键转为数组） | 畸形表单 → 400 `HttpValidationError` |
| `multipart/form-data` | `request.formData()` → 先校验 `limits`，再转为对象（文件字段为 `File` / `Blob`） | 超出 `limits` 抛 413 / 415 `HttpError`；畸形表单 → 400 |
| `application/octet-stream` | `new Uint8Array(await source.arrayBuffer())` | 读取失败 → 400 `HttpValidationError` |
| 其他类型（如 `text/plain`、`application/xml` 或缺省） | `await source.text()` 返回 `string` | 读取失败 → 400 `HttpValidationError` |

当请求本身无请求体（`request.body === null`，或无 `transfer-encoding` 且 `content-length: 0`）时，解码结果为 `undefined` 并继续送入 `body` Schema 校验。若前置中间件已经消费了 `request.body`（`request.bodyUsed === true`），框架会抛出 `500` `HttpError`（`expose: false`），明确区分服务端编排错误与客户端格式错误。

### 保留原始请求体：`preserveRawBody: true`

默认情况下，`body` 解码直接消费 `request` 流以节省 2–3 倍内存拷贝。对于需要校验 HMAC 签名（如 Stripe / GitHub Webhook）的接口，开启 `preserveRawBody: true` 即可在同时享受强类型 `ctx.body` 的前提下，通过 `await ctx.req.text()` 或 `await ctx.req.arrayBuffer()` 读取未经修改的原始字节：

```ts
const webhookSchema = defineRouteSchemas({
  preserveRawBody: true,
  headers: z.object({
    "x-signature-256": z.string().min(1),
  }),
  body: z.object({
    event: z.string(),
    payload: z.record(z.string(), z.unknown()),
  }),
});

@Post("/webhooks/payments", webhookSchema)
async handleWebhook(ctx: RouteContext<typeof webhookSchema>) {
  const rawBody = await ctx.req.text();
  verifyHmacSha256(rawBody, ctx.headers["x-signature-256"]);
  return { received: ctx.body.event };
}
```

## Multipart 文件上传与 `limits`

针对 `multipart/form-data` 上传路由，通过 `limits` 在进入业务 Schema 校验之前拦截超大文件、过多文件与非法 MIME 类型：

| `limits` 字段 | 类型 | 违规响应 | 说明 |
| --- | --- | --- | --- |
| `maxFileSize` | `number`（正整数，字节） | `413 Content Too Large` | 单个上传文件的最大字节数 |
| `maxFiles` | `number`（非负整数） | `413 Content Too Large` | 单次请求允许包含的最大文件个数 |
| `allowedMimeTypes` | `readonly string[]` | `415 Unsupported Media Type` | MIME 白名单，支持精确类型（`"image/png"`）、主类通配（`"image/*"`）与 `"*/*"` |

```ts
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const uploadAvatarSchema = defineRouteSchemas({
  limits: {
    maxFiles: 1,
    maxFileSize: 5 * 1024 * 1024, // 5 MiB
    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
  },
  body: z.object({
    caption: z.string().max(120).optional(),
    avatar: z.instanceof(File),
  }),
});

@Controller("/profile")
export class ProfileController {
  @Post("/avatar", uploadAvatarSchema)
  async uploadAvatar(ctx: RouteContext<typeof uploadAvatarSchema>) {
    const bytes = await ctx.body.avatar.arrayBuffer();
    return {
      filename: ctx.body.avatar.name,
      size: bytes.byteLength,
      caption: ctx.body.caption,
    };
  }
}
```

:::tip 联动全局请求体上限

`limits.maxFileSize` 用于按路由精细限制单个文件大小；若需在 TCP 层直接拦截超大恶意请求体，请同时配置 `HttpModule.forRoot({ server: { maxRequestBodySize: 10 * 1024 * 1024 } })`。

:::

## 结构化错误格式

当 `params`、`query`、`headers` 或 `body` 任一输入源校验失败时，框架会收集全部失败源的问题，统一抛出 `HttpValidationError`（状态码 `400`）。

框架会严格裁剪每个 issue 为 JSON 安全的 `{ source, path?, message }`，**绝不透传验证器原始对象**（如 Valibot 的 `input` / `received`），避免泄露密码、Token 等敏感输入或触发 `BigInt`/循环引用序列化崩溃：

```json
{
  "statusCode": 400,
  "message": "Request validation failed",
  "details": {
    "issues": [
      {
        "source": "params",
        "path": ["id"],
        "message": "Invalid input: expected number, received NaN"
      },
      {
        "source": "body",
        "path": ["email"],
        "message": "Invalid email address"
      }
    ]
  }
}
```

如需将 `HttpValidationError` 映射为企业内部的统一错误信封（或附带自定义业务错误码），请参阅 [中间件、状态与错误处理](/web/middleware-and-errors)。

## 响应 Schema：运行期防泄漏裁剪、校验与极速序列化

在传统 Web 框架中，Controller 直接返回数据库实体对象（如包含 `passwordHash`、`salt`、`internalNotes` 的 `User` 行记录）极易引发敏感字段意外泄露。

在 `@sunxjs/http` 中，一旦为路由声明了 `response` Schema，它**不仅用于生成 `@sunxjs/openapi` 文档，还会在启动期直接预编译为专用的单趟 JSON 序列化器**：

| `responseMode` 模式 | 运行期行为 | 性能特征与适用场景 |
| --- | --- | --- |
| `"strip"`（**全局默认**） | 从 Schema 提取输出 JSON Schema，启动期编译固定属性白名单序列化器，**单趟直接拼出 JSON 字符串**并自动剥离所有未声明字段（支持嵌套对象、数组、可空联合、`$defs` 与判别联合） | **零中间拷贝对象分配**、保持无中间件路由快路径，兼顾防敏感字段泄漏与高吞吐 |
| `"validate"` | 先执行完整的 Standard Schema / `SchemaAdapter` 运行期校验（含输出转换）；若返回值违反契约，立即拦截并抛出隐藏细节的 `500 Internal Server Error`（`expose: false`，日志记录 `http.error.hidden`），随后再按白名单序列化 | 强契约金融/核心接口、集成测试与灰度校验期 |
| `"none"` | 运行期完全跳过裁剪与校验，直接使用原生 `JSON.stringify` | 仅希望 `response` 服务于 OpenAPI 文档生成的极致透传场景 |

路由显式设置 `responseMode: "validate"` 时，TypeScript 按 Standard Schema 的**输入类型**（转换前）检查同步和异步处理器的普通返回值。对 `{ 200: User, 201: Created, 400: Problem }`，GET 默认检查 `User`，POST 默认检查 `Created`，显式数字 `status` 优先，`status: undefined` 与省略相同。声明了 400 并不允许 GET 把 `Problem` 当作成功结果返回。

内联处理器从注册方法推导状态。预先声明的处理器可写成 `HttpHandler<typeof schemas, "/:id", "POST">`，这样在赋值处就会检查 201 的结构。省略方法时，独立处理器不会猜测默认状态，但仍会使用 `schemas.status`。第三个类型参数不改变运行时注册方式。

无法确定映射项、只设置全局模式或使用输入类型未知的 Adapter 时，保留宽返回类型。显式 `Response` 仍透传。运行时只为选中的状态准备处理器，未命中时按普通返回值处理。OpenAPI 仍能读取完整映射，自动生成时不为 204、205、304 声明正文。

可通过 `HttpModule.forRoot({ responseMode: "strip" })` 设置全局默认模式，并在任意单条路由上通过 `responseMode` 按需覆盖：

```ts
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const PublicUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  roles: z.array(z.string()),
});

const getUserSchema = defineRouteSchemas({
  path: "/:id",
  // 默认继承全局 "strip"：自动剥离 passwordHash / internalToken 并极速直出 JSON
  response: PublicUserSchema,
});

const createUserSchema = defineRouteSchemas({
  path: "/",
  body: z.object({ name: z.string().min(1) }),
  // 单路由升级为严格运行期校验，同时支持按状态码分别声明 Schema
  responseMode: "validate",
  response: {
    201: PublicUserSchema,
  },
});

@Controller("/users")
export class UsersController {
  @Get(getUserSchema)
  findOne(ctx: RouteContext<typeof getUserSchema>) {
    return {
      id: ctx.params.id,
      name: "Ada",
      roles: ["admin"],
      passwordHash: "$argon2id$...", // 运行期自动被白名单序列化器剥离！
    };
  }

  @Post(createUserSchema)
  create(ctx: RouteContext<typeof createUserSchema>) {
    return {
      id: "u_2",
      name: ctx.body.name,
      roles: ["member"],
    };
  }
}
```
