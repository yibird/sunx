# 交互式文档 UI 渲染器

`@sunxjs/openapi` 内置 **Scalar** 与 **Swagger UI** 两个可插拔渲染器，均隔离在独立子路径（`@sunxjs/openapi/scalar`、`@sunxjs/openapi/swagger`）中，未引入时不会进入应用构建产物。

---

## 1. 静态资源模式对比（`assets`）

两个渲染器均支持三种资源加载模式，默认采用最安全的**自托管同源模式**：

| `assets` 配置 | 依赖要求 | 说明 |
|---|---|---|
| `"package"`（默认） | 需安装对应可选 peer（`@scalar/api-reference` 或 `swagger-ui-dist`） | 从本地 `node_modules` 提供同源静态资产，内网/离线环境 100% 可用，不请求外网 CDN；默认关闭 Scalar 在线字体与 Swagger 第三方 `validatorUrl` |
| `"cdn"` | **零安装** | 使用内置固定版本 CDN 地址，适合快速原型与公网演示 |
| `{ scripts, styles?, favicon? }` | 自定义托管 | 指向你自己的企业内网 CDN 或静态文件地址 |

---

## 2. Scalar 渲染器（`@sunxjs/openapi/scalar`）

```ts
import { OpenApiModule } from "@sunxjs/openapi";
import { ScalarRenderer } from "@sunxjs/openapi/scalar";

// 方式 A：自托管同源模式（默认，需先执行 bun add @scalar/api-reference）
const selfHostedScalar = new ScalarRenderer({
  theme: "deepSpace",            // 12 套内置主题：default / moon / purple / deepSpace 等
  layout: "modern",              // "modern" | "classic"
  darkMode: true,                // 默认暗色模式
  persistAuth: true,             // 刷新页面保留调试输入的认证凭据
  documentDownloadType: "both",  // 允许用户下载 "json" | "yaml" | "both" | "none"
});

// 方式 B：零安装 CDN 模式
const cdnScalar = new ScalarRenderer({ assets: "cdn" });

export const openApi = OpenApiModule.forRoot({
  title: "Commerce API",
  version: "1.4.0",
  renderer: selfHostedScalar,
});
```

---

## 3. Swagger UI 渲染器（`@sunxjs/openapi/swagger`）

```ts
import { OpenApiModule } from "@sunxjs/openapi";
import { SwaggerRenderer } from "@sunxjs/openapi/swagger";

// 自托管同源模式（默认，需先执行 bun add swagger-ui-dist）
const swagger = new SwaggerRenderer({
  docExpansion: "list",        // "list"（仅展开标签）| "full"（全部展开）| "none"（全部折叠）
  deepLinking: true,           // 支持 URL 锚点直达具体接口
  displayRequestDuration: true, // Try it out 时显示请求耗时
  filter: true,                // 开启顶部接口搜索过滤框
  persistAuthorization: true,  // 刷新页面保留 Authorize 凭据
  // validatorUrl 默认 null，已禁用第三方在线校验以保护内网隐私
});

export const openApi = OpenApiModule.forRoot({
  title: "Commerce API",
  version: "1.4.0",
  renderer: swagger,
});
```

---

## 4. `ETag` / `304` 缓存与容错降级

`OpenApiExplorer` 在文档生成完成后即分别计算 JSON 与渲染 HTML 的 SHA-256 `ETag`（格式 `"sha256-..."`），响应自动携带 `ETag` 与 `Cache-Control: no-cache`：

- 客户端携带匹配的 `If-None-Match`（兼容弱 ETag `W/` 与 `*`）时直接返回 `304 Not Modified`；
- 若渲染器发生异常（如忘记安装自托管 peer 依赖），`/docs` 页面会返回**经宿主机路径脱敏的 `500` 降级提示页**，同时 `/openapi.json` 端点不受任何影响、始终保持可用。

---

## 5. 自定义 `DocsRenderer` 与契约测试（`@sunxjs/openapi/testing`）

只需实现 `DocsRenderer` 接口的 `page(document, options)` 与 `asset(name)` 两个方法，即可集成 Redoc、Stoplight Elements 或自研文档页面（可复用包内导出的 `renderShell`、`embedJson`、`readDocument` 与 `PackageAssets`）：

```ts
import { renderShell, type DocsRenderer, type OpenApiDocument, type PageOptions } from "@sunxjs/openapi";

export class MinimalCustomRenderer implements DocsRenderer {
  async page(document: OpenApiDocument, options: PageOptions): Promise<string> {
    return renderShell({
      title: document.info.title,
      document,
      mountId: "my-docs-root",
      scripts: [`${options.mountedAt}/app.js`],
    });
  }

  async asset(name: string): Promise<Response> {
    if (name === "app.js") {
      return new Response("console.log('custom docs ready');", {
        headers: { "content-type": "text/javascript; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }
}
```

在 `bun test` 中用 `verifyDocsRendererContract()` 一键验证页面 HTML 合法性、已知资产返回 200 及未知资产返回 404：

```ts
import { test } from "bun:test";
import { verifyDocsRendererContract } from "@sunxjs/openapi/testing";
import { MinimalCustomRenderer } from "./custom-renderer.ts";

test("custom renderer satisfies @sunxjs/openapi contract", async () => {
  await verifyDocsRendererContract(new MinimalCustomRenderer(), {
    assets: ["app.js"],
  });
});
```
