# 装饰器与内容类型推导

`@sunxjs/openapi` 提供四个零运行时开销的元数据装饰器，并内置 4 级 `requestBody` 媒体类型自动推导，无需在每个上传或表单接口重复手写繁琐的 OpenAPI YAML。

---

## 1. 装饰器 API 详解

类级与方法级装饰器按字段/状态码自动合并（方法级优先覆盖类级；同一目标上叠加多个同类型装饰器时上方优先）：

| 装饰器 | 签名 | 作用 |
|---|---|---|
| `@ApiDoc(meta)` | `ApiDoc({ summary?, description?, tags?, deprecated?, bodyContentType? })` | 声明接口摘要、Markdown 说明、标签（默认由 Controller 类名去掉 `Controller` 后缀推导）、废弃标记及显式 `requestBody` 媒体类型 |
| `@ApiResponse(map)` / `@ApiResponse(status, meta)` | 批量映射或单状态简写 | 声明响应模型（支持 Standard Schema `output` 方向转换、`SchemaAdapter` 或手写 JSON Schema）；`1xx`/`204`/`304` 禁止声明 `schema` |
| `@ApiSecurity(...reqs)` | `ApiSecurity({ bearer: [] })` / `ApiSecurity()` | 声明操作级安全要求（详见 [安全方案与扩展](./security-tags-and-contributors)） |
| `@ApiHidden()` | 无参 | 从 OpenAPI 文档中隐藏整个 Controller 或单条路由（不影响真实 HTTP 路由运行） |

### 示例 1：完整 CRUD Controller 文档标注

```ts
import { Controller, Delete, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { ApiDoc, ApiHidden, ApiResponse, ApiSecurity } from "@sunxjs/openapi";
import { z } from "zod";

// 响应输出 Schema（通过 @ApiResponse 文档化，不做运行时响应校验）
const UserOut = z.object({
  id: z.string().describe("用户唯一 ID"),
  name: z.string().describe("用户昵称"),
  createdAt: z.string().datetime(),
});

// 输入校验 Schema（单一真相来源：同时驱动运行时校验与 OpenAPI 参数/请求体文档）
const createUserSchema = defineRouteSchemas({
  body: z.object({
    name: z.string().min(2).max(50),
    email: z.string().email(),
  }),
});

const findUserSchema = defineRouteSchemas({
  params: z.object({ id: z.string().min(1) }),
  query: z.object({ includeDeleted: z.coerce.boolean().optional() }),
});

@ApiDoc({ tags: ["Users"], description: "用户生命周期管理接口" })
@ApiSecurity({ bearer: [] }) // 类级默认要求 bearer 认证
@Controller("/users")
export class UsersController {
  @ApiDoc({ summary: "创建新用户" })
  // 批量声明多个状态码响应
  @ApiResponse({
    201: { description: "创建成功", schema: UserOut },
    409: { description: "邮箱已被注册" },
  })
  @Post("/", createUserSchema) // POST 默认响应码为 201
  create(ctx: RouteContext<typeof createUserSchema>) {
    return { id: "u_1", name: ctx.body.name, createdAt: new Date().toISOString() };
  }

  @ApiDoc({ summary: "按 ID 查询用户" })
  // 单状态简写形式
  @ApiResponse(200, { description: "用户详情", schema: UserOut })
  @ApiResponse(404, { description: "用户不存在" })
  @Get("/:id", findUserSchema)
  find(ctx: RouteContext<typeof findUserSchema, "/:id">) {
    return { id: ctx.params.id, name: "Ada", createdAt: new Date().toISOString() };
  }

  @ApiDoc({ summary: "删除用户", deprecated: true })
  @ApiResponse(204, { description: "删除成功（无响应体）" }) // 204 不可传 schema
  @Delete("/:id")
  remove() {
    return null;
  }

  // 内部运维探针：路由仍可访问，但完全不出现在公开 OpenAPI 文档中
  @ApiHidden()
  @Get("/internal/metrics")
  internalMetrics() {
    return { uptime: process.uptime() };
  }
}
```

:::info 自动生成 400 `ValidationError`

凡是声明了任意输入 Schema（`params`、`query`、`headers` 或 `body`）的路由，生成器都会自动向 `components.schemas` 注入标准 `ValidationError` 模型并附加 `400` 响应定义，无需手写重复的 `@ApiResponse(400, ...)`。

:::

---

## 2. `requestBody` 多内容类型 4 级自动推导

生成器不再把请求体硬编码为 `application/json`，而是按以下优先级自动确定 `requestBody.content` 的媒体类型：

1. **`@ApiDoc({ bodyContentType })` 显式声明**（最高优先级，支持类级继承与方法级覆盖，同样适用于无法转 JSON Schema 的自定义验证器）；
2. **路由元数据**：例如路由配置了 multipart `limits` 时自动推导为 `multipart/form-data`；
3. **JSON Schema 2020-12 / OpenAPI 3.1 自动识别**：
   - 根 Schema 携带 `contentMediaType`（如 `text/plain`、`application/x-www-form-urlencoded`）→ 直接使用该媒体类型；
   - 根 Schema 为 `type: "string"` 且带 `format: "binary"` 或 `contentEncoding: "binary"` → `application/octet-stream`；
   - 对象 Schema 包含任意二进制/文件属性（含数组元素、`anyOf`/`oneOf` 分支或组件 `$ref`）→ `multipart/form-data`；
4. **缺省回退**：`application/json`。

### 示例 2：文件上传、原始二进制与纯文本 Webhook

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";
import { ApiDoc } from "@sunxjs/openapi";

// ① 对象中含 format: "binary" 属性 -> 自动推导为 multipart/form-data
const AvatarUploadSchema = defineRouteSchemas({
  body: typebox(
    Type.Object({
      avatar: Type.String({ format: "binary", description: "头像图片文件" }),
      caption: Type.Optional(Type.String()),
    }),
  ),
});

// ② 根 Schema 为 binary -> 自动推导为 application/octet-stream
const RawBinarySchema = defineRouteSchemas({
  body: typebox(Type.String({ format: "binary" })),
});

// ③ 显式覆盖媒体类型（适用于 text/plain、application/x-www-form-urlencoded、application/xml 等）
const WebhookSchema = defineRouteSchemas({
  body: typebox(Type.String()),
});

@Controller("/files")
export class FilesController {
  @ApiDoc({ summary: "上传用户头像" })
  @Post("/avatar", AvatarUploadSchema)
  uploadAvatar(ctx: RouteContext<typeof AvatarUploadSchema>) {
    return { ok: true, caption: ctx.body.caption };
  }

  @ApiDoc({ summary: "上传原始二进制流" })
  @Post("/blob", RawBinarySchema)
  uploadBlob() {
    return { ok: true };
  }

  @ApiDoc({ summary: "接收纯文本 Webhook", bodyContentType: "text/plain" })
  @Post("/webhook", WebhookSchema)
  webhook(ctx: RouteContext<typeof WebhookSchema>) {
    return { length: ctx.body.length };
  }
}
```
