# 类型安全输入校验

`@sunx/http` 本身不包含、也不强制依赖任何第三方校验库。框架原生实现 **Standard Schema v1** 协议，并通过可选子路径 `@sunx/http/typebox` 与 `createSchemaAdapter()` 支持 TypeBox 及自定义验证器。

未声明 Schema 的输入源**不会被读取或解析**；声明过的输入源在中间件之后、处理器之前完成解码、校验与类型转换，并自动以完整静态类型注入到 `Input<S, Path>` 中。

## Standard Schema v1 零适配器接入

任何遵循 Standard Schema v1 规范的验证库均可直接传入路由装饰器的第二个参数（已完整验证 **Zod 4**、**Valibot** 与 **ArkType**）：

### Zod

```ts
import { Controller, Get, Post, defineRouteSchemas, type Input } from "@sunx/http";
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
  create(input: Input<typeof createUserSchema>) {
    // input.headers["x-tenant-id"] -> string
    // input.body                   -> { name: string; age: number; email: string }
    return {
      tenant: input.headers["x-tenant-id"],
      user: input.body,
    };
  }

  @Get("/:id", getUserSchema)
  find(input: Input<typeof getUserSchema, "/:id">) {
    // input.params.id   -> number（已校验并转换）
    // input.query.expand -> "profile" | "roles" | undefined
    // input.req.params  -> 原始字符串参数始终可从 input.req 读取
    return {
      id: input.params.id,
      expand: input.query.expand,
    };
  }
}
```

### Valibot 与 ArkType

由于均原生支持 Standard Schema v1，写法与 Zod 完全一致：

```ts
import * as v from "valibot";
import { type } from "arktype";
import { Controller, Get, Post, defineRouteSchemas, type Input } from "@sunx/http";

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
  search(input: Input<typeof searchSchema>) {
    // input.query -> { q: string; limit: number }
    return input.query;
  }

  @Post("/:id/role", updateRoleSchema)
  updateRole(input: Input<typeof updateRoleSchema, "/:id/role">) {
    // input.params.id -> number, input.body.role -> "admin" | "member"
    return { id: input.params.id, role: input.body.role };
  }
}
```

## TypeBox 适配器（`@sunx/http/typebox`）

TypeBox 生成原生 JSON Schema，兼具极高校验吞吐与开箱即用的 OpenAPI 文档元数据。安装可选 peer dependency `@sinclair/typebox` 后，从 `@sunx/http/typebox` 导入 `typebox()` 适配器：

```sh
bun add @sinclair/typebox
```

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Get, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { typebox } from "@sunx/http/typebox";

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
  create(input: Input<typeof createOrderRoute, "/:id">) {
    // input.params.id       -> number
    // input.body.quantity   -> number（缺省自动补默认值 1）
    return { storeId: input.params.id, order: input.body };
  }
}
```

`typebox(schema)` 在创建期通过 `TypeCompiler.Compile(schema)` 预编译校验器，运行期按 **Clone → Clean → Default → Convert → Check → Decode** 管线处理，并自动将原始 JSON Schema 暴露给 `route.jsonSchema` 供 `@sunx/openapi` 读取。

### 自定义验证器：`createSchemaAdapter`

如需接入其他校验库或手写高性能业务校验规则，使用 `createSchemaAdapter<T>(validate, options?)`。契约要求：校验失败通过返回 `{ issues }` 表达，不要以抛出异常表示普通字段校验失败：

```ts
import { createSchemaAdapter, defineRouteSchemas } from "@sunx/http";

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

## `defineRouteSchemas` 与 `Input<S, Path>` 类型推导

`defineRouteSchemas` 在运行时原样返回传入对象，不增加任何运行时开销，唯一作用是利用 TypeScript `const` 类型参数保留 Schema 与路径选项的字面量类型，让 `Input<typeof schema, Path>` 精确推导出全部四个输入源：

| 输入源 | 声明了 Schema 时 | 未声明 Schema 时 | 传入验证器的原始形态 |
| --- | --- | --- | --- |
| `params` | `InferSchemaOutput<S["params"]>` | `RouteParams<Path>`（各 `:param` 为 `string`） | `Record<string, string>` |
| `query` | `InferSchemaOutput<S["query"]>` | `URLSearchParams` | `Object.create(null)` 对象：单值为 `string`，重复键为 `string[]` |
| `headers` | `InferSchemaOutput<S["headers"]>` | `Headers` | `Object.create(null)` 对象：全部键为小写 `string` |
| `body` | `InferSchemaOutput<S["body"]>` | 属性不存在（`"body" in input === false`） | 按 `Content-Type` 解码后的值 |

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
| `status` | `number` | `POST` 201 / 其余 200 | 显式成功状态码（200–599） |
| `responseHeaders` | `Bun.HeadersInit` | `undefined` | 静态响应头覆盖（仅作用于非 `Response` 返回值） |
| `timeoutMs` | `number` | 继承全局 `timeout` | 单路由超时覆盖（毫秒），`0` 表示该路由不超时 |
| `preserveRawBody` | `boolean` | `false` | 校验 `body` 前克隆请求，允许处理器再次读取 `input.req` 原始体 |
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

默认情况下，`body` 解码直接消费 `request` 流以节省 2–3 倍内存拷贝。对于需要校验 HMAC 签名（如 Stripe / GitHub Webhook）的接口，开启 `preserveRawBody: true` 即可在同时享受强类型 `input.body` 的前提下，通过 `await input.req.text()` 或 `await input.req.arrayBuffer()` 读取未经修改的原始字节：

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
async handleWebhook(input: Input<typeof webhookSchema>) {
  const rawBody = await input.req.text();
  verifyHmacSha256(rawBody, input.headers["x-signature-256"]);
  return { received: input.body.event };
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
import { Controller, Post, defineRouteSchemas, type Input } from "@sunx/http";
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
  async uploadAvatar(input: Input<typeof uploadAvatarSchema>) {
    const bytes = await input.body.avatar.arrayBuffer();
    return {
      filename: input.body.avatar.name,
      size: bytes.byteLength,
      caption: input.body.caption,
    };
  }
}
```

:::tip 联动全局请求体上限

`limits.maxFileSize` 用于按路由精细限制单个文件大小；若需在 TCP 层直接拦截超大恶意请求体，请同时配置 `HttpModule.forRoot({ server: { maxRequestBodySize: 10 * 1024 * 1024 } })`。

:::

## `HttpValidationError` 结构化错误格式

当 `params`、`query`、`headers` 或 `body` 任一输入源校验失败时，框架会收集全部失败源的问题，统一抛出 `HttpValidationError`（状态码 `400`，稳定错误码 `SXH5001`）。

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

如需在错误体中一并输出错误码 `"code": "SXH5001"`，或将 `HttpValidationError` 映射为企业内部的统一错误信封，请参阅 [中间件、状态与错误处理](/web/middleware-and-errors)。
