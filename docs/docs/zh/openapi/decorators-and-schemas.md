# 装饰器与内容类型推导

## 文档装饰器：`@ApiDoc`、`@ApiResponse`、`@ApiSecurity`、`@ApiHidden`

`@sunx/openapi` 提供四个零运行时副作用的元数据装饰器，类级与方法级按字段/状态码合并（同一目标上叠放多个也会按字段合并，上方优先）：

- **`@ApiDoc({ summary?, description?, tags?, deprecated?, bodyContentType? })`**：声明摘要、详细说明、自定义标签（默认由 Controller 类名去掉 `Controller` 后缀推导）、废弃标记以及显式请求体媒体类型。
- **`@ApiResponse({ [status]: { description?, schema?, contentType? } })` / `@ApiResponse(status, meta)`**：声明响应模型（支持批量映射或单状态简写 `@ApiResponse(201, { schema: UserOut })`，兼容 Standard Schema `output` 方向转换、`SchemaAdapter` 或手写 JSON Schema；`1xx`/`204`/`304` 禁止声明 `schema`）。
- **`@ApiSecurity(...requirements)`**：声明操作级安全要求。多参数为 OR 关系，对象内多键为 AND 关系；不传参 `@ApiSecurity()` 显式输出 `security: []`（公开端点）；不写则继承文档默认 `security`。
- **`@ApiHidden()`**：将类或单条路由从 OpenAPI 文档中隐藏，不影响真实 HTTP 路由运行。

```ts
import { Controller, Get, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { ApiDoc, ApiHidden, ApiResponse, ApiSecurity } from "@sunx/openapi";
import { z } from "zod";

const UserOut = z.object({
  id: z.string(),
  name: z.string(),
});

const createUserSchema = defineRouteSchemas({
  body: z.object({ name: z.string().min(2) }),
});

@ApiDoc({ tags: ["Users"], description: "User lifecycle endpoints" })
@ApiSecurity({ bearer: [] })
@Controller("/users")
export class UsersController {
  @ApiDoc({ summary: "Create a user" })
  @ApiResponse({
    201: { description: "User created", schema: UserOut },
    409: { description: "Email already exists" },
  })
  @Post("/", createUserSchema)
  create(input: Input<typeof createUserSchema>) {
    return { id: "u_1", name: input.body.name };
  }

  @ApiDoc({ summary: "Public status endpoint", deprecated: true })
  @ApiSecurity() // 显式无需认证（输出 security: []）
  @Get("/status")
  status() {
    return { ok: true };
  }

  @ApiHidden()
  @Get("/debug-internal")
  debugInternal() {
    return { uptime: process.uptime() };
  }
}
```

:::info 自动生成 400 `ValidationError`

凡是声明了任意输入 Schema（`params` / `query` / `headers` / `body`）的路由，生成器都会自动向 `components.schemas` 注入标准 `ValidationError` 模型并附加 `400` 响应定义，无需手写重复的 `@ApiResponse({ 400: ... })`。

:::

## 自动检测 `requestBody` 内容类型

生成器不再把请求体硬编码为 `application/json`，而是按以下优先级自动推导 `requestBody.content` 的媒体类型：

1. **`@ApiDoc({ bodyContentType })` 显式声明**（最高优先级，适用于任意验证器，包括无 JSON Schema 的验证器）；
2. **路由元数据**：如路由配置了 `limits` 时自动推导为 `multipart/form-data`；
3. **JSON Schema 2020-12 / OpenAPI 3.1 自动推导**：
   - 根 Schema 带有 `contentMediaType`（如 `text/plain`、`application/x-www-form-urlencoded`）→ 使用该媒体类型；
   - 根 Schema 为 `type: "string"` 且含 `format: "binary"` 或 `contentEncoding: "binary"` → `application/octet-stream`；
   - 对象 Schema 中存在任意二进制/文件字段（含数组元素、`anyOf`/`oneOf` 分支或组件 `$ref`）→ `multipart/form-data`；
4. **缺省回退**：`application/json`。

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { typebox } from "@sunx/http/typebox";
import { ApiDoc } from "@sunx/openapi";

// 含 format: "binary" 属性的对象 Schema 自动推导为 multipart/form-data
const AvatarBody = Type.Object({
  avatar: Type.String({ format: "binary" }),
  caption: Type.Optional(Type.String()),
});

const uploadSchema = defineRouteSchemas({
  body: typebox(AvatarBody),
});

const rawTextSchema = defineRouteSchemas({
  body: typebox(Type.String()),
});

@Controller("/files")
export class FilesController {
  @ApiDoc({ summary: "Upload avatar" }) // 自动识别 multipart/form-data
  @Post("/avatar", uploadSchema)
  upload(input: Input<typeof uploadSchema>) {
    return { ok: true };
  }

  @ApiDoc({ summary: "Receive plain text webhook", bodyContentType: "text/plain" })
  @Post("/raw", rawTextSchema)
  rawText(input: Input<typeof rawTextSchema>) {
    return { length: input.body.length };
  }
}
```

## 下一步

- 配置 Scalar / Swagger UI、访问鉴权、外部文档贡献者与 CLI 导出：[UI 渲染器、鉴权与 CLI 导出](/openapi/renderers-and-cli)
