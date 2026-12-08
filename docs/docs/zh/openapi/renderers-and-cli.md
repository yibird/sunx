# UI 渲染器、鉴权与 CLI 导出

## 内置文档 UI 渲染器：Scalar 与 Swagger UI

两个内置渲染器默认均采用 **`assets: "package"` 自托管同源模式**（不访问外部 CDN，且默认关闭 Scalar 在线字体与 Swagger 第三方 `validatorUrl`），同时也支持零安装 `assets: "cdn"` 或自定义静态资源 `{ scripts, styles?, favicon? }`。

### Scalar（`@sunx/openapi/scalar`）

```ts
import { ScalarRenderer } from "@sunx/openapi/scalar";

// 自托管模式（默认）：需安装 bun add @scalar/api-reference
const selfHostedScalar = new ScalarRenderer({
  theme: "deepSpace", // "default" | "alternate" | "moon" | "purple" | "deepSpace" 等 12 套主题
  layout: "modern",   // "modern" | "classic"
  darkMode: true,
  persistAuth: true,
  documentDownloadType: "both", // "json" | "yaml" | "both" | "none"
});

// 零安装 CDN 模式
const cdnScalar = new ScalarRenderer({
  assets: "cdn",
});
```

### Swagger UI（`@sunx/openapi/swagger`）

```ts
import { SwaggerRenderer } from "@sunx/openapi/swagger";

// 自托管模式（默认）：需安装 bun add swagger-ui-dist
const swagger = new SwaggerRenderer({
  docExpansion: "list",       // "list" | "full" | "none"
  deepLinking: true,
  displayRequestDuration: true,
  filter: true,
  persistAuthorization: true,
  // validatorUrl 默认 null（已关闭第三方在线校验）
});
```

### 第三方 Renderer 契约测试

如需实现自定义 `DocsRenderer`（实现 `page(document, options)` 与 `asset(name)`，可复用包内导出的 `renderShell`、`readDocument`、`PackageAssets`），可使用 `@sunx/openapi/testing` 一键验证契约：

```ts
import { verifyDocsRendererContract } from "@sunx/openapi/testing";

await verifyDocsRendererContract(new CustomRenderer(), {
  assets: ["app.css", "app.js"],
});
```

## 访问控制、全局中间件识别与 `ETag` / `304` 缓存

### 统一访问控制：`authorize`

文档默认公开。生产环境强烈建议配置 `authorize`，它对 `/openapi.json`、`/docs` 页面以及页面加载的全部静态资产统一生效：

- 返回 `true`：放行；
- 返回 `Response`：原样发送该响应（例如 `401` 或跳转到登录页的 `302`）；
- 返回其他值（如 `false`）：统一返回 `404 Not Found`，避免暴露内部文档端点存在性。

```ts
OpenApiModule.forRoot({
  title: "Internal API",
  version: "2.0.0",
  renderer: new ScalarRenderer(),
  authorize: async (request) => {
    const cookie = request.headers.get("cookie") ?? "";
    if (!cookie.includes("docs_session=")) {
      return new Response("Authentication required", { status: 401 });
    }
    return verifyDocsSession(cookie);
  },
});
```

:::warning 静态资产鉴权提示

当使用 `assets: "package"` 自托管页面资源时，浏览器加载 JS/CSS 也会经过 `authorize`。请优先使用 **Cookie** 或 HTTP Basic Auth 等浏览器对子资源自动携带的凭据；仅校验一次性自定义请求头会导致页面资产加载失败。

:::

### 全站中间件跳过文档路由：`isOpenApiDocsRoute`

文档端点本质上也是普通 HTTP 路由，会经过全局中间件。使用 `isOpenApiDocsRoute(ctx.route)` 可让业务鉴权或限流中间件精准识别并放行文档路由：

```ts
import { isOpenApiDocsRoute } from "@sunx/openapi";
import type { HttpContext, HttpNext } from "@sunx/http";

const apiAuthMiddleware = async (ctx: HttpContext, next: HttpNext) => {
  if (isOpenApiDocsRoute(ctx.route)) return next();
  // 执行业务 API 鉴权...
  return next();
};
```

### SHA-256 `ETag` 与 `304 Not Modified`

`OpenApiExplorer` 在生成阶段即对序列化 JSON 与渲染后的 HTML 分别计算 SHA-256 `ETag`（格式 `"sha256-..."`），响应自动附带 `ETag` 与 `Cache-Control: no-cache`。客户端携带匹配的 `If-None-Match`（兼容弱 ETag `W/` 与 `*`）时直接返回 `304 Not Modified` 无体响应。如果渲染器发生异常（如缺少可选 peer 依赖），页面路由会返回经宿主机路径脱敏的 `500` 降级提示页，同时 `/openapi.json` 保持完全可用。

## 外部文档贡献者：`contribute`

对于不通过 `@Controller` 声明的路由（例如认证网关、WebSocket 握手说明、遗留代理端点或第三方插件端点），可以通过 `contribute` 合并进最终 OpenAPI 文档。支持三种形式：

1. 静态 `DocumentFragment` 对象（`{ paths?, schemas?, tags?, securitySchemes? }`）；
2. 同步或异步工厂函数 `() => DocumentFragment | Promise<DocumentFragment>`；
3. 继承 `DocumentSource` 抽象类并实现 `contribute()` 方法。

```ts
import { DocumentSource, type DocumentFragment } from "@sunx/openapi";

class BetterAuthDocs extends DocumentSource {
  async contribute(): Promise<DocumentFragment> {
    return {
      paths: {
        "/auth/sign-in": {
          post: {
            operationId: "auth_signIn",
            tags: ["Auth"],
            summary: "Sign in with credentials",
            responses: { "200": { description: "Signed in" } },
          },
        },
      },
      schemas: {
        AuthSession: {
          type: "object",
          properties: { token: { type: "string" } },
          required: ["token"],
        },
      },
      tags: [{ name: "Auth", description: "Authentication endpoints" }],
      securitySchemes: {
        cookieAuth: { type: "apiKey", name: "session", in: "cookie" },
      },
    };
  }
}
```

合并遵循以下确定性规则：已声明的路由、生成的 Schema 与显式配置的 `securitySchemes` 始终优先（冲突记为 warning 而不覆盖）；外部贡献的组件 Schema 及其引用的依赖组件不会被不可达裁剪误删。

## 无容器编程导出与 CLI 工具

无需创建 DI 容器或启动 HTTP 服务，即可在 CI/CD 流水线中静态生成 JSON / YAML 契约文件，供 SDK 生成器或契约漂移检测使用。

### 编程式生成：`generateDocument` / `generateDocumentAsync` + `toYaml`

```ts
import { generateDocument, generateDocumentAsync, toYaml } from "@sunx/openapi";

// 同步生成（无异步 contribute 时）
const syncResult = generateDocument({
  title: "Payments API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [usersModule, ordersModule], // 默认递归扫描嵌套 imports
});

// 异步生成（支持异步 DocumentSource / 工厂贡献者）
const { document, warnings } = await generateDocumentAsync({
  title: "Payments API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [usersModule, ordersModule],
  specVersion: "3.2.0",
  tagGroups: [{ name: "Core", description: "Core APIs", tags: ["Users", "Orders"] }],
  contribute: [new BetterAuthDocs()],
});

for (const w of warnings) console.warn(w);

await Bun.write("dist/openapi.json", JSON.stringify(document, null, 2));
await Bun.write("dist/openapi.yaml", toYaml(document)); // 零依赖块状 YAML 1.2
```

### 独立 CLI：`sunx-openapi`

创建一份导出 `openapi`、`default` 或自定义命名配置的文件（也支持导出同步/异步工厂函数）：

```ts
// src/openapi.config.ts
import type { GenerateDocumentOptions } from "@sunx/openapi";
import { ordersModule, usersModule } from "./modules/index.ts";

export const openapi = {
  title: "Payments API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [usersModule, ordersModule],
  securitySchemes: {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
  },
  security: [{ bearer: [] }],
} satisfies GenerateDocumentOptions;
```

通过 `bunx sunx-openapi` 直接导出：

```sh
# 默认输出 ./openapi.json
bunx sunx-openapi ./src/openapi.config.ts

# 根据扩展名自动输出 YAML
bunx sunx-openapi ./src/openapi.config.ts --out docs/openapi.yaml

# 直接输出 YAML 到 stdout（适合管道校验或 git diff）
bunx sunx-openapi ./src/openapi.config.ts --stdout --yaml

# 指定自定义命名导出
bunx sunx-openapi ./src/openapi.config.ts --export=publicApi --format json --out public.json
```
