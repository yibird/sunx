# 安全方案、Tag 分组与文档扩展

本章介绍如何在 OpenAPI 文档中配置认证方案（`securitySchemes` + `@ApiSecurity`）、使用 OpenAPI 3.1 / 3.2 Tag 分组、保护线上文档访问权限（`authorize`），以及通过 `contribute` 合并非 Controller 外部端点。

---

## 1. 安全方案（`securitySchemes` & `@ApiSecurity`）

在 `OpenApiModule.forRoot()` 中定义全局 `securitySchemes` 和默认 `security`，再通过 `@ApiSecurity` 做类级/方法级细粒度覆盖：

```ts
import { Controller, Get } from "@sunxjs/http";
import { ApiSecurity, OpenApiModule } from "@sunxjs/openapi";

export const openApi = OpenApiModule.forRoot({
  title: "Payments API",
  version: "1.4.0",
  // 1. 注册所有允许引用的安全方案（支持 http / apiKey / oauth2 / openIdConnect / mutualTLS）
  securitySchemes: {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
  },
  // 2. 文档级默认要求 bearer 认证（所有未写 @ApiSecurity 的接口自动继承）
  security: [{ bearer: [] }],
});

@ApiSecurity({ bearer: [] })
@Controller("/admin")
export class AdminController {
  // 继承类级：{ bearer: [] }
  @Get("/overview")
  overview() {
    return { ok: true };
  }

  // 无参 @ApiSecurity()：显式声明公开端点（输出 security: []，覆盖文档与类级默认）
  @ApiSecurity()
  @Get("/health")
  health() {
    return { status: "up" };
  }

  // 多参数表示 OR（满足 bearer["admin"] 或 apiKey 其一即可）；单对象内多键表示 AND
  @ApiSecurity({ bearer: ["admin"] }, { apiKey: [] })
  @Get("/metrics")
  metrics() {
    return { ok: true };
  }
}
```

:::warning 强校验引用一致性

`@ApiSecurity` 中引用的方案名必须已在 `securitySchemes`（或外部 `contribute` 的 `securitySchemes`）中声明，否则生成阶段会立即抛出 `OpenApiDefinitionError`。

:::

---

## 2. Tag 分组与 OpenAPI 3.2（`specVersion` & `tagGroups`）

```ts
export const openApi = OpenApiModule.forRoot({
  title: "Commerce API",
  version: "2.0.0",
  specVersion: "3.2.0", // 默认 "3.1.0"；设为 "3.2.0" 启用标准 TagObject.parent 层级
  tagGroups: [
    { name: "核心业务", description: "用户与订单域接口", tags: ["Users", "Orders"] },
    { name: "系统运维", description: "健康检查与指标", tags: ["Health"] },
  ],
});
```

- **OpenAPI `3.1.0`**：输出 Scalar / Redoc 广泛支持的 `x-tagGroups` 扩展（若有路由标签未归入任何分组，生成器会记录 warning 提示）。
- **OpenAPI `3.2.0`**：在每个成员 `TagObject` 上输出标准 `parent` 字段，且分组本身作为一个顶层 Tag 输出其 `description`，不再输出 `x-tagGroups`。
- 约束：同一个 Tag 不能归属多个分组；3.2 下分组之间不可成环。

---

## 3. 文档访问控制（`authorize`）与全局中间件放行

线上环境**强烈建议**配置 `authorize` 保护文档端点。`authorize` 对 `/openapi.json`、`/docs` 页面以及页面加载的全部静态 JS/CSS 资产统一生效：

- 返回 `true`：放行；
- 返回 `Response`：原样返回（如 `401 Unauthorized` 或 `302` 跳转登录页）；
- 返回 `false` 或其他值：统一返回 `404 Not Found`（隐藏内部文档存在性）。

```ts
import { isOpenApiDocsRoute, OpenApiModule } from "@sunxjs/openapi";
import { ScalarRenderer } from "@sunxjs/openapi/scalar";
import type { HttpContext, HttpNext } from "@sunxjs/http";

export const openApi = OpenApiModule.forRoot({
  title: "Internal API",
  version: "2.0.0",
  renderer: new ScalarRenderer(),
  // 浏览器加载自托管 JS/CSS 资产时也会经过 authorize，优先使用 Cookie 或 Basic Auth
  authorize: async (request) => {
    const cookie = request.headers.get("cookie") ?? "";
    if (!cookie.includes("docs_session=")) {
      return new Response("Authentication required", { status: 401 });
    }
    return verifyDocsSession(cookie);
  },
});

// 文档路由也是标准 HTTP 路由，会经过全局业务中间件；使用 isOpenApiDocsRoute 精准跳过业务 API 鉴权
export const businessApiGuard = async (ctx: HttpContext, next: HttpNext) => {
  if (isOpenApiDocsRoute(ctx.route)) {
    return next();
  }
  return verifyBusinessApiRequest(ctx, next);
};
```

---

## 4. 外部文档贡献者（`contribute` / `DocumentSource`）

对于未通过 `@Controller` 注册的端点（例如三方认证网关、反向代理旧路由或插件挂载的端点），可通过 `contribute` 将其以静态 `DocumentFragment`、同步/异步函数或 `DocumentSource` 子类形式合并进最终文档：

```ts
import { DocumentSource, OpenApiModule, type DocumentFragment } from "@sunxjs/openapi";

class ExternalGatewayDocs extends DocumentSource {
  async contribute(): Promise<DocumentFragment> {
    return {
      paths: {
        "/oauth2/callback": {
          get: {
            operationId: "oauth2Callback",
            tags: ["Auth"],
            summary: "OAuth2 回调端点",
            responses: { "302": { description: "登录成功跳转" } },
          },
        },
      },
      schemas: {
        OAuthToken: {
          type: "object",
          properties: { accessToken: { type: "string" } },
          required: ["accessToken"],
        },
      },
      tags: [{ name: "Auth", description: "外部认证端点" }],
      securitySchemes: {
        cookieAuth: { type: "apiKey", name: "session", in: "cookie" },
      },
    };
  }
}

export const openApi = OpenApiModule.forRoot({
  title: "Commerce API",
  version: "2.0.0",
  contribute: [new ExternalGatewayDocs()],
});
```

合并规则：已声明的 `@Controller` 路由、自动生成的 Schema 与显式配置的 `securitySchemes` 始终优先（冲突产生 warning 而不覆盖）；外部贡献的 Schema 及其依赖组件不会被裁剪删除。
