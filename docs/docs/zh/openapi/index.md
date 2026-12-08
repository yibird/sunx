# OpenAPI 文档生成

`@sunx/openapi` 直接读取 `@sunx/http` 路由中已声明的运行时校验 Schema 生成确定性的 **OpenAPI 3.1.0 / 3.2.0** 文档，并提供可插拔的交互式文档 UI（内置 **Scalar** 与 **Swagger UI**，亦支持自定义 Renderer）、`ETag` 缓存、`authorize` 统一鉴权以及零容器 CLI 导出。

- **单一真相来源**：请求参数与请求体完全复用路由已有的 Standard Schema（Zod / ArkType）或 `SchemaAdapter`（TypeBox / 自定义 Adapter）的 JSON Schema；响应侧通过 `@ApiResponse` 声明且仅用于文档，不引入运行时响应校验开销。
- **不依赖 `@sunx/transform` preload**：纯无容器生成与 CLI 仅静态读取类元数据，无需启动 DI 容器或 HTTP 服务器。

## 模块接入：`forRoot` 与 `forRootAsync`

### 直接作为 `DynamicModule` 导入（默认全图自动发现）

`OpenApiModule.forRoot()` 返回的 `OpenApiSetup` 本身实现了 `@sunx/core` `DynamicModule`，可直接放入根模块的 `imports` 数组中。当省略 `controllers` 与 `modules` 且未设置 `autoDiscover: false` 时，它在 `app.init()` 阶段通过 `MODULES.classProviders()` **自动发现全应用图中的全部 `@Controller`**（自动排除文档 Controller 自身），与 `HttpModule.forRoot()` 完全对齐：

```ts
import { defineModule } from "@sunx/core";
import { HttpFactory, HttpModule } from "@sunx/http";
import { OpenApiModule } from "@sunx/openapi";
import { ScalarRenderer } from "@sunx/openapi/scalar";

const API_PREFIX = "/api/v1";

const rootModule = defineModule({
  name: "Root",
  imports: [
    usersModule,
    ordersModule,
    HttpModule.forRoot({
      prefix: API_PREFIX,
      server: { port: 3000 },
    }),
    OpenApiModule.forRoot({
      title: "Payments API",
      version: "1.4.0",
      description: "Core billing and user management service",
      prefix: API_PREFIX, // 与 HttpModuleOptions.prefix 对齐
      specVersion: "3.1.0", // 可选 "3.2.0"
      path: "/docs",
      jsonPath: "/openapi.json",
      renderer: new ScalarRenderer({ assets: "cdn", theme: "purple" }),
    }),
  ],
});

const app = await HttpFactory.create(rootModule);
const server = await app.listen();
// 文档 JSON：GET http://localhost:3000/api/v1/openapi.json
// 交互页面： GET http://localhost:3000/api/v1/docs
```

### 递归 `modules` 范围扫描与 `prefix` 对齐

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `title` / `version` | `string`（必填） | — | OpenAPI `info.title` 与 `info.version` |
| `description` / `servers` | `string` / `ServerObject[]` | `undefined` | 文档描述与服务器地址列表 |
| `specVersion` | `"3.1.0" \| "3.2.0"` | `"3.1.0"` | OpenAPI 规范版本；`3.2.0` 原生支持 `TagObject.parent` 分组 |
| `prefix` | `string` | `undefined` | 全局路由前缀（如 `"/api/v1"`），自动归一化拼接到生成路径与文档挂载冲突校验中 |
| `modules` | `readonly ModuleInput[]` | `undefined` | 仅文档化指定模块及其子图（支持 `defineModule`、`@Module` 类与 `DynamicModule`） |
| `recursive` | `boolean` | `true` | 扫描 `modules` 时是否递归遍历嵌套 `imports`（内置去重与循环依赖保护） |
| `controllers` | `readonly OpenApiControllerInput[]` | `undefined` | 显式 Controller 类或 `{ controller, module? }` 列表，可与 `modules` 组合并自动去重 |
| `autoDiscover` | `boolean` | 省略 `controllers` 和 `modules` 时为 `true` | 是否自动扫描全应用图中的所有 `@Controller` |
| `path` / `jsonPath` | `string` | `"/docs"` / `"/openapi.json"` | 交互文档页与 JSON 端点的挂载路径 |
| `renderer` | `DocsRenderer` | `undefined` | 文档 UI 渲染器；省略时仅提供 JSON 端点 |
| `authorize` | `DocsAuthorize` | `undefined` | JSON、页面与静态资产的统一访问控制钩子 |
| `security` / `securitySchemes` | `SecurityRequirement[]` / `Record<string, SecuritySchemeObject>` | `undefined` | 文档默认安全要求与安全方案定义 |
| `tagGroups` | `readonly TagGroup[]` | `[]` | 标签分组（3.1 输出 `x-tagGroups`，3.2 输出 `TagObject.parent`） |
| `contribute` | `readonly DocumentContributor[]` | `[]` | 外部文档片段、同步/异步函数或 `DocumentSource` 贡献者 |

:::info 兼容旧接线方式

`OpenApiSetup` 仍保留 `.module` 与 `.controllers` 属性。如果你的项目在 `HttpModule` 中启用了显式 `controllers` 精确模式，可将 `...openApi.controllers` 一并加入 `HttpModule.forRoot({ controllers: [..., ...openApi.controllers] })`。

:::

### 异步配置：`OpenApiModule.forRootAsync`

当文档标题、版本、API 前缀、鉴权密钥或外部文档贡献者来自配置服务或 DI 容器时，使用 `OpenApiModule.forRootAsync`（复用 Core `AsyncModuleConfig`）：

```ts
import { OpenApiModule } from "@sunx/openapi";
import { ScalarRenderer } from "@sunx/openapi/scalar";
import { AppConfig } from "./config.ts";

OpenApiModule.forRootAsync({
  inject: [AppConfig],
  path: "/docs",
  jsonPath: "/openapi.json",
  renderer: new ScalarRenderer({ assets: "cdn" }),
  useFactory: (config: AppConfig) => ({
    title: config.values.service.name,
    version: config.values.service.version,
    prefix: config.values.http.prefix,
    authorize: (req) => req.headers.get("x-docs-token") === config.values.docs.token,
    contribute: [new ExternalAuthDocs(config)],
  }),
});
```

文档在 `app.init()` 阶段生成；生成过程中的非致命警告（如验证器未提供 JSON Schema、未分组 tag）可通过 `app.get(OpenApiExplorer).warnings` 读取，并在 `onApplicationBootstrap` 阶段自动通过 Core Logger 以 `package: "openapi"`、`event: "openapi.warning"` 输出。

## 下一步

- 为路由声明摘要、响应模型、安全要求与自动内容类型推导：[装饰器与内容类型推导](/openapi/decorators-and-schemas)
- 接入 Scalar / Swagger UI、访问控制、`contribute` 扩展与无容器 CLI：[UI 渲染器、鉴权与 CLI 导出](/openapi/renderers-and-cli)
