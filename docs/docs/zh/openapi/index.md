# 快速开始

`@sunxjs/openapi` 直接从 `@sunxjs/http` 路由已声明的校验 Schema（Zod / Valibot / ArkType / TypeBox / 自定义 `SchemaAdapter`）生成 **OpenAPI 3.1 / 3.2** 规范文档，并提供可插拔的 Scalar / Swagger UI 页面渲染器与离线 CLI 工具。

- **单一真相来源**：请求侧直接复用 `@sunxjs/http` 路由校验 Schema，零重复定义；响应侧文档化默认状态码、`RouteInfo.response`（与运行时 `"strip"`/`"validate"` 序列化共用）、受保护路由自动生成的 `401`/`403`、自动 `400` `ValidationError` 以及显式 `@ApiResponse`（`@ApiResponse` 本身仅用于文档生成，不侵入运行时序列化）。
- **响应状态映射契约**：路由显式启用 `responseMode: "validate"` 时，处理器类型按固定路由状态选对应 Schema；默认 POST 201、其它方法 200。文档中的 400 错误模型不是成功返回备选。无法静态确定状态或映射 Schema 时保留宽返回类型。
- **标准 `DynamicModule` 接入**：`OpenApiModule.forRoot()` 与 `OpenApiModule.forRootAsync()` 直接返回 `@sunxjs/core` `DynamicModule`，直接放进根模块 `imports` 即可。

---

## 对齐实际响应

如果路由既有输入校验，又声明了业务 400 响应 Schema，生成器会用 `anyOf` 同时描述业务响应和 `ValidationError`。显式 `@ApiResponse` 中的 400 会覆盖这两种自动声明。

路由 `response` 会参与生成文档，自动响应的 204、205、304 不带 `content`。显式 `ApiResponse` 不能为这些状态声明正文。如果 `ErrorFilter` 改写了 400，或处理器直接返回下载用的 `Response`，请用 `ApiResponse` 显式注明错误结构或下载媒体类型。生成器无法从过滤器或文件内容反推它们。

仓库中的 `evaluation/http/users.ts` 是可运行的认证、上传和下载示例。按 `evaluation/http/REPORT.md` 末尾的命令安装独立依赖后，运行 `bun test --cwd evaluation/http ./users.test.ts`，同时核对注入与回环 HTTP 的响应和文档。

## 安装

```bash
bun add @sunxjs/core @sunxjs/http @sunxjs/openapi

# 按需安装自托管 UI 渲染器资源包（使用 assets: "cdn" 时无需安装）
bun add @scalar/api-reference   # Scalar UI
bun add swagger-ui-dist         # Swagger UI
```

---

## 1. 零样板接入（`OpenApiModule.forRoot` 全图自动发现）

当省略 `controllers` 与 `modules` 且未设置 `autoDiscover: false` 时，`OpenApiModule` 会在 `app.init()` 阶段通过 `MODULES.classProviders()` **自动发现全应用图中的全部 `@Controller`**（自动排除文档 Controller 自身），与 `HttpModule.forRoot()` 行为完全一致：

```ts
import { createApp, defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { OpenApiExplorer, OpenApiModule } from "@sunxjs/openapi";
import { ScalarRenderer } from "@sunxjs/openapi/scalar";
import { UsersModule } from "./modules/users/module.ts";
import { OrdersModule } from "./modules/orders/module.ts";

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [
      UsersModule,
      OrdersModule,

      // ① HTTP 服务：全局前缀 /api/v1，默认自动发现全部 @Controller（含 OpenAPI 文档路由）
      HttpModule.forRoot({
        prefix: "/api/v1",
        server: { port: 3000 },
      }),

      // ② OpenAPI 动态模块：直接放入 imports，无需手动拼接 controllers
      OpenApiModule.forRoot({
        title: "Commerce API",
        version: "1.4.0",
        description: "由 @sunxjs/http 路由自动生成的 OpenAPI 3.1 文档",
        prefix: "/api/v1",                      // 与 HttpModule.prefix 对齐，自动拼接到所有路径
        path: "/docs",                          // 文档 UI 页面挂载路径（默认 "/docs"）
        jsonPath: "/openapi.json",              // JSON 规范挂载路径（默认 "/openapi.json"）
        renderer: new ScalarRenderer({ assets: "cdn" }), // 不传 renderer 时仅暴露 JSON 端点
      }),
    ],
  }),
);

await app.init();
await app.start();

// 读取运行时 OpenApiExplorer（可检查生成警告或以编程方式获取文档对象）
const explorer = app.get(OpenApiExplorer);
if (explorer.warnings.length > 0) {
  console.warn("OpenAPI warnings:", explorer.warnings);
}
// 访问：
//   GET http://localhost:3000/api/v1/openapi.json
//   GET http://localhost:3000/api/v1/docs
```

### 与 `HttpModule` 显式 `modules` 范围配合

如果你的 `HttpModule` 使用了显式 `modules` 范围限定（关闭全图自动扫描），只需把 `openApi` 模块实例一并加入 `HttpModule.forRoot({ modules: [...] })` 即可挂载文档路由：

```ts
const openApi = OpenApiModule.forRoot({
  title: "Commerce API",
  version: "1.4.0",
  modules: [UsersModule, OrdersModule], // 仅文档化这两个业务模块（默认递归遍历其嵌套 imports）
});

const rootModule = defineModule({
  name: "RootModule",
  imports: [
    UsersModule,
    OrdersModule,
    openApi,
    HttpModule.forRoot({
      modules: [UsersModule, OrdersModule, openApi], // 显式包含 openApi 以挂载 /openapi.json 与 /docs
      server: { port: 3000 },
    }),
  ],
});
```

---

## 2. 异步配置（`OpenApiModule.forRootAsync`）

当标题、版本、`prefix`、`authorize` 令牌或外部文档贡献者需要从 `@sunxjs/core` DI 容器（如 `Config`）读取时，使用 `OpenApiModule.forRootAsync`：

```ts
import { Config, createApp, defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { OpenApiModule } from "@sunxjs/openapi";
import { ScalarRenderer } from "@sunxjs/openapi/scalar";

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [
      UsersModule,
      HttpModule.forRoot({ prefix: "/api/v1", server: { port: 3000 } }),
      OpenApiModule.forRootAsync({
        // 挂载路径与渲染器在接线期静态确定
        path: "/docs",
        jsonPath: "/openapi.json",
        renderer: new ScalarRenderer(),
        // 从容器注入 Config（或自定义业务模块导出的 Token）
        inject: [Config],
        useFactory: async (config: Config<AppConfig>) => ({
          title: config.get("app.name"),
          version: config.get("app.version"),
          prefix: config.get("http.prefix"), // 可覆盖静态 prefix；未提供时自动对齐可见 HttpServer.prefix
          authorize: (req) => req.headers.get("x-docs-token") === config.get("docs.token"),
        }),
      }),
    ],
  }),
);
```

---

## 3. `OpenApiOptions` 完整配置参考

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `title` | `string` | **必填** | `info.title`，非空字符串 |
| `version` | `string` | **必填** | `info.version`，非空字符串 |
| `description` | `string` | — | `info.description`（支持 Markdown） |
| `specVersion` | `"3.1.0" \| "3.2.0"` | `"3.1.0"` | OpenAPI 规范版本（影响 `tagGroups` 输出格式） |
| `prefix` | `string` | 对齐 `HttpServer.prefix` 或无前缀 | 全局路由前缀（自动规范化多余斜杠） |
| `path` | `string` | `"/docs"` | 文档 UI 页面与静态资源根路径（仅配置 `renderer` 时挂载） |
| `jsonPath` | `string` | `"/openapi.json"` | OpenAPI JSON 规范端点路径（不可位于 `path` 子路径下） |
| `controllers` | `readonly OpenApiControllerInput[]` | `[]` | 显式指定要文档化的 Controller 类列表 |
| `modules` | `readonly ModuleInput[]` | `[]` | 显式限定文档化的模块子图（支持 `defineModule`、`@Module` 类、`DynamicModule`） |
| `recursive` | `boolean` | `true` | 传入 `modules` 时是否递归扫描嵌套 `imports`（内置去重与防循环依赖） |
| `autoDiscover` | `boolean` | 未传 `controllers`/`modules` 时为 `true` | 是否在 `app.init()` 阶段扫描全应用全部 `@Controller` |
| `renderer` | `DocsRenderer` | `undefined`（仅 JSON） | UI 渲染器（`ScalarRenderer` / `SwaggerRenderer` / 自定义） |
| `authorize` | `DocsAuthorize` | `undefined`（公开） | 对 JSON、UI 页面与静态资产统一生效的访问控制函数 |
| `servers` | `readonly ServerObject[]` | — | 顶层 `servers` 列表 |
| `tags` / `tagGroups` | `readonly TagObject[]` / `readonly TagGroup[]` | — | 顶层标签说明与分组结构 |
| `securitySchemes` / `security` | `Record<string, SecuritySchemeObject>` / `SecurityRequirement[]` | — | 安全方案定义与文档默认安全要求 |
| `contribute` | `readonly DocumentContributor[]` | `[]` | 合并外部非 Controller 端点的同步/异步贡献者 |

---

## 章节导航

- [装饰器与内容类型推导](./decorators-and-schemas) — `@ApiDoc`、`@ApiResponse`、`@ApiHidden` 与 4 级 `bodyContentType` 自动推导。
- [安全方案、Tag 分组与文档扩展](./security-tags-and-contributors) — `@ApiSecurity`、`tagGroups`（3.1 vs 3.2）、`authorize` 与 `contribute`。
- [交互式文档 UI 渲染器](./renderers) — `ScalarRenderer`、`SwaggerRenderer`、`ETag` 缓存与自定义 `DocsRenderer`。
- [无服务器生成、YAML 与 CLI](./standalone-and-cli) — `generateDocument`、`toYaml`、`sunx-openapi` CLI 与错误类说明。
