# 数据校验

`@sunxjs/http` 本身零校验库依赖，原生实现 **Standard Schema v1** 协议，并通过可选子路径 `@sunxjs/http/typebox` 与 `createSchemaAdapter()` 兼容 TypeBox 及任意自定义验证器。

框架遵循**按需解码**原则：未声明 Schema 的输入源不会被读取或解析；声明过的输入源在中间件链之后、处理器之前完成解码、校验与类型转换，并通过 `RouteContext<typeof schemas, Path>` 提供完整的端到端静态类型推导。

---

## Standard Schema v1 零适配器接入

任何遵循 Standard Schema v1 规范的验证库均可直接传入路由装饰器的第二个参数（**Zod**、**Valibot** 与 **ArkType** 均已开箱验证）：

| 验证库 | 接入方式 | OpenAPI JSON Schema 抽取 |
| --- | --- | --- |
| **Zod** | 直接传入 `z.object(...)`（零适配器） | 自动通过 Standard JSON Schema 转换器提取 |
| **Valibot** | 直接传入 `v.object(...)`（零适配器） | 若提供 Standard JSON Schema 转换器则自动提取 |
| **ArkType** | 直接传入 `type({ ... })`（零适配器） | 若提供 Standard JSON Schema 转换器则自动提取 |
| **TypeBox** | `@sunxjs/http/typebox` 的 `typebox(schema)` | 自动暴露原生 JSON Schema 至 `route.jsonSchema` |
| **自定义验证器** | `createSchemaAdapter(validate, { jsonSchema? })` | 通过 `options.jsonSchema` 显式提供 |

### 使用 Zod 声明路由 Schema 并推导 `RouteContext`

```ts
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

// defineRouteSchemas 运行时零开销，仅通过 const 类型参数保留 Schema 字面量类型
const updateUserSchema = defineRouteSchemas({
  // 1. 路径参数（原始值为字符串字典，可配合 z.coerce 完成类型转换）
  params: z.object({
    id: z.coerce.number().int().positive(),
  }),
  // 2. 查询参数（重复键以 string[] 传入）
  query: z.object({
    notify: z.enum(["true", "false"]).optional(),
  }),
  // 3. 请求头（框架传入前统一将键转为小写）
  headers: z.object({
    "x-tenant-id": z.string().min(1),
  }),
  // 4. 请求体（按 Content-Type 自动解码）
  body: z.object({
    name: z.string().min(2).max(64),
    email: z.email(),
  }),
});

@Controller("/users")
export class UsersController {
  @Post("/:id", updateUserSchema)
  update(ctx: RouteContext<typeof updateUserSchema, "/:id">) {
    // 全部字段均获得精确静态类型推导：
    // ctx.params.id              -> number
    // ctx.query.notify           -> "true" | "false" | undefined
    // ctx.headers["x-tenant-id"] -> string
    // ctx.body                   -> { name: string; email: string }
    return {
      id: ctx.params.id,
      tenant: ctx.headers["x-tenant-id"],
      notify: ctx.query.notify === "true",
      user: ctx.body,
    };
  }
}
```

### Valibot 与 ArkType（同样零适配器）

```ts
import * as v from "valibot";
import { type } from "arktype";
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";

const searchSchema = defineRouteSchemas({
  query: v.object({
    q: v.pipe(v.string(), v.minLength(1)),
    limit: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1)), "20"),
  }),
});

const patchRoleSchema = defineRouteSchemas({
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

  @Post("/:id/role", patchRoleSchema)
  patchRole(ctx: RouteContext<typeof patchRoleSchema, "/:id/role">) {
    // ctx.params.id -> number, ctx.body.role -> "admin" | "member"
    return { id: ctx.params.id, role: ctx.body.role };
  }
}
```

---

## TypeBox 适配器与自定义验证器

### TypeBox（`@sunxjs/http/typebox`）

安装可选依赖 `@sinclair/typebox` 后，使用 `typebox()` 预编译校验器并直接保留原生 JSON Schema：

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";

const createOrderSchema = defineRouteSchemas({
  params: typebox(Type.Object({ id: Type.Integer({ minimum: 1 }) })),
  body: typebox(
    Type.Object({
      sku: Type.String({ minLength: 1 }),
      quantity: Type.Integer({ minimum: 1, default: 1 }), // 缺省时自动补默认值 1
    }),
  ),
});

@Controller("/stores/:id/orders")
export class StoreOrdersController {
  @Post("/", createOrderSchema)
  create(ctx: RouteContext<typeof createOrderSchema, "/:id">) {
    return { storeId: ctx.params.id, order: ctx.body };
  }
}
```

### 自定义验证器（`createSchemaAdapter`）

当需要接入非 Standard Schema 校验库或编写高性能自定义校验逻辑时，使用 `createSchemaAdapter<T>(validate, options?)`。约定校验失败返回 `{ issues }`，不要用抛出异常表达普通字段错误：

```ts
import { Controller, Get, createSchemaAdapter, defineRouteSchemas, type RouteContext } from "@sunxjs/http";

const evenIdParams = createSchemaAdapter<{ id: number }>(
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
    // 可选：向 @sunxjs/openapi 暴露 JSON Schema
    jsonSchema: {
      type: "object",
      properties: { id: { type: "integer" } },
      required: ["id"],
    },
  },
);

const getEvenSchema = defineRouteSchemas({ params: evenIdParams });

@Controller("/batches")
export class BatchesController {
  @Get("/:id", getEvenSchema)
  find(ctx: RouteContext<typeof getEvenSchema, "/:id">) {
    // ctx.params.id -> number
    return { batchId: ctx.params.id };
  }
}
```

---

## Multipart 文件上传校验

对于 `multipart/form-data` 上传路由，通过 `limits` 在执行业务 Schema 校验之前拦截超大文件、过多文件与非法 MIME 类型：

```ts
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const uploadAvatarSchema = defineRouteSchemas({
  limits: {
    maxFiles: 1,                                              // 超出抛 413 Content Too Large
    maxFileSize: 5 * 1024 * 1024,                             // 单文件上限 5 MiB，超出抛 413
    allowedMimeTypes: ["image/png", "image/jpeg", "image/*"], // 不匹配抛 415 Unsupported Media Type
  },
  body: z.object({
    caption: z.string().max(120).optional(),
    avatar: z.instanceof(File),                               // 文件字段解码为标准 File / Blob
  }),
});

@Controller("/profile")
export class ProfileController {
  @Post("/avatar", uploadAvatarSchema)
  async uploadAvatar(ctx: RouteContext<typeof uploadAvatarSchema>) {
    return {
      filename: ctx.body.avatar.name,
      size: ctx.body.avatar.size,
      caption: ctx.body.caption,
    };
  }
}
```

:::tip 联动全局请求体上限

`limits` 按路由检查文件数、单文件字节数与 MIME 白名单；如需在 TCP 层直接拦截超大恶意请求体，请同时配置 `HttpModule.forRoot({ server: { maxRequestBodySize: 10 * 1024 * 1024 } })`。

:::

---

## `HttpValidationError` 400 响应结构

任一输入源（`params`、`query`、`headers`、`body`）校验失败时，框架会收集全部失败源的问题并抛出 `HttpValidationError`（HTTP `400`）。

每个 issue 都会被裁剪为 JSON 安全的 `{ source, path?, message }`，**绝不回传原始输入值**，避免泄露密码、Token 或导致 `BigInt`/循环引用序列化失败：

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

因为单次请求可能同时有多个输入源失败，`source` 位于 `details.issues` 的每一项上。如需在响应顶层统一输出 `"code": "VALIDATION_ERROR"`，请在自定义 `ErrorFilter` 中拦截 `error instanceof HttpValidationError`（详见 [异常过滤器](/overview/exception-filters)）。

---

## 自动生成 OpenAPI 3.1 / 3.2 Schema

`@sunxjs/openapi` 直接复用你在 `@sunxjs/http` 路由上通过 `defineRouteSchemas(...)` 声明的 Schema，在启动期或离线 CLI 中读取 `route.jsonSchema` 并自动生成 **OpenAPI 3.1 / 3.2** 文档，同时自动记录 `400` 校验错误响应，无需二次维护 DTO 装饰器。

更多关于请求体解码规则、`preserveRawBody` 原始体保留以及自定义适配器细节，请参阅 [类型安全输入校验](/web/validation) 与 [OpenAPI 文档](/openapi)。
