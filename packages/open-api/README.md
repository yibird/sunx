# @sunxjs/openapi

从 Sunx 路由已有的校验 Schema 生成 OpenAPI 3.1 / 3.2 文档，并提供可插拔的文档 UI（Scalar、Swagger UI 或自定义 Renderer）。

请求侧以运行时 Schema 为唯一来源；响应侧自动读取路由的 `response`（单个 Schema 或状态码映射），有输入校验且声明业务 400 时用 `anyOf` 同时描述业务响应和 `ValidationError`。可用 `@ApiResponse` 按状态码补充或覆盖。1xx、204、205、304 仅生成说明，不能用 `@ApiResponse` 为其声明响应体 Schema。生成器不执行运行时响应校验。

生成器本体同步；异步贡献者与 `forRootAsync` 使用异步入口，不需要容器、服务器或 `@sunxjs/transform` preload。

可运行示例见 [`examples/basic.ts`](./examples/basic.ts)：

```sh
bun --cwd packages/open-api example
```

## 接入

`OpenApiModule.forRoot()` 直接返回 `@sunxjs/core` `DynamicModule`，可直接放入根模块 `imports`，并在省略 `controllers` / `modules` 时自动发现全应用图中的全部 `@Controller`（与 `HttpModule.forRoot()` 对齐）：

```ts
import { createApp } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { OpenApiModule } from "@sunxjs/openapi";

const app = createApp({
  name: "Root",
  imports: [
    usersModule,
    HttpModule.forRoot({ prefix: "/api/v1", server: { port: 3000 } }),
    OpenApiModule.forRoot({
      title: "Payments",
      version: "1.4.0",
      prefix: "/api/v1", // 与 HttpModuleOptions.prefix 对齐，缺省无前缀
    }),
  ],
});

// GET /api/v1/openapi.json
```

- **默认全图自动发现**：未提供 `controllers` 与 `modules` 且未设置 `autoDiscover: false` 时，自动扫描 `MODULES.classProviders()` 中的全部 `@Controller` class Provider，并自动排除文档 Controller 自身；设置 `autoDiscover: false` 可关闭隐式发现。
- **递归 `modules` 范围限定**：传入 `modules: [rootFeature]` 时仅文档化该子图，默认递归遍历嵌套 `imports`（支持 `defineModule`、`@Module` 类与 `DynamicModule`，自动去重并防循环引用）；需要仅扫描顶层模块时传 `recursive: false`。
- **与 `HttpModule` 显式模块范围配合**：若你的 `HttpModule` 通过 `modules: [...]` 限定了扫描范围，将 `openApi` 模块实例一并加入 `HttpModule.forRoot({ modules: [usersModule, openApi] })` 即可挂载文档路由。

生成警告可通过 `app.get(OpenApiExplorer).warnings` 读取；应用启动时也会通过 Core Logger 输出一次（`package: "openapi"`、`event: "openapi.warning"`）。配置与定义错误抛出类型化异常 `OpenApiDefinitionError`（继承自 `OpenApiError`）。

## 异步配置

`OpenApiModule.forRootAsync()` 复用 `@sunxjs/core` 的 `AsyncModuleConfig`，可直接放入 `imports`；挂载路径、`controllers`、`modules` 与 `renderer` 在接线期确定，标题、版本、安全配置、贡献者、`authorize` 与可选 `prefix` 可以来自容器：

```ts
const app = createApp({
  name: "Root",
  imports: [
    usersModule,
    HttpModule.forRoot({ server: { port: 3000 } }),
    OpenApiModule.forRootAsync({
      imports: [configModule],       // 依赖模块必须导出对应 Token
      inject: [AppConfig],
      useFactory: async (config: AppConfig) => ({
        title: config.name,
        version: config.version,
        prefix: config.apiPrefix,
        authorize: (req) => req.headers.get("x-docs-token") === config.docsToken,
        contribute: [new AuthDocs(config)],
      }),
    }),
  ],
});
```

- 文档在 `app.init()` 阶段生成，警告在 init 后通过 `OpenApiExplorer` 可读。
- 省略 `controllers` 与 `modules` 且未设置 `autoDiscover: false` 时同样启用全应用自动发现。
- `useFactory` 的 `inject` 数量必须覆盖必选参数。

## 文档页面

Scalar（零安装 CDN 模式）：

```ts
import { ScalarRenderer } from "@sunxjs/openapi/scalar";

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  renderer: new ScalarRenderer({ assets: "cdn" }),
});
```

Scalar 自托管：`bun add @scalar/api-reference`，然后省略 `assets`（默认 `"package"`）。

Swagger UI（自托管）：

```sh
bun add swagger-ui-dist
```

```ts
import { SwaggerRenderer } from "@sunxjs/openapi/swagger";

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  renderer: new SwaggerRenderer({ docExpansion: "list" }),
});
```

- `assets: "package"`（默认）从消费者安装的可选 peer 提供同源资产；缺少 peer 只影响页面请求，JSON 始终可用。
- `assets: "cdn"` 使用内置固定版本地址，零安装，但会让浏览器访问第三方域名。
- 也可以传入 `{ scripts, styles?, favicon? }` 使用自己的静态资源。
- Scalar 的在线字体默认关闭；Swagger 的 `validatorUrl` 默认 `null`。
- 自定义 Renderer 只需实现 `DocsRenderer` 的 `page()` 与 `asset()`，可复用 `renderShell`、`readDocument` 和 `PackageAssets`。

### Renderer 契约测试

第三方 Renderer 可以用 `@sunxjs/openapi/testing` 验证最小契约（页面是完整 HTML、已知资源返回 200、未知资源返回 404）：

```ts
import { verifyDocsRendererContract } from "@sunxjs/openapi/testing";

test("my renderer contract", async () => {
  await verifyDocsRendererContract(new MyRenderer(), {
    assets: ["app.css", "app.js"], // 你的 Renderer 能提供的资源名
  });
});
```

## Tag groups 与 OpenAPI 3.2

```ts
const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  specVersion: "3.2.0",                 // 默认 3.1.0
  tagGroups: [
    { name: "System", description: "System APIs", tags: ["Users", "Health"] },
  ],
});
```

- 3.1 输出 `x-tagGroups`；group description 不输出。Scalar/Redoc 在存在 groups 时会隐藏未分组的 tag，生成器会给出 warning。
- 3.2 在每个 Tag 上输出 `parent`，group 自身也是一个 tag，group description 写在该 tag 上；不输出 `x-tagGroups`。
- 同一个 tag 不能属于两个 group；3.2 下 group 之间不能形成环。
- group 成员即使暂时没有路由也会出现在顶层 tags 中。

## 安全方案

```ts
import { ApiSecurity } from "@sunxjs/openapi";

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  security: [{ bearer: [] }],           // 文档默认
  securitySchemes: {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
  },
});

@ApiSecurity({ bearer: [] })
@Controller("/admin")
class AdminController {
  @Get("/") protected() { /* ... */ }

  @ApiSecurity()                        // 显式无认证
  @Get("/health") health() { /* ... */ }

  @ApiSecurity({ bearer: ["admin"] }, { apiKey: [] })  // OR
  @Get("/metrics") metrics() { /* ... */ }
}
```

- 方法级 `@ApiSecurity` 覆盖类级；`@ApiSecurity()` 输出 `security: []`；不写则继承文档默认。
- 引用的 scheme 必须存在于 `securitySchemes`（可以来自外部贡献者），否则生成失败。
- 支持的 scheme 类型：`http`、`apiKey`、`oauth2`、`openIdConnect`、`mutualTLS`。

## 外部文档贡献者

路由发现看不到的端点可以合并进来：

```ts
import { DocumentSource, generateDocument, generateDocumentAsync } from "@sunxjs/openapi";

const fragment = {
  paths: {
    "/auth/sign-in": {
      post: { operationId: "authSignIn", responses: { "200": { description: "OK" } } },
    },
  },
  schemas: { AuthSession: { type: "object", properties: { token: { type: "string" } } } },
  tags: [{ name: "Auth", description: "Authentication" }],
  securitySchemes: {
    cookie: { type: "apiKey", name: "session", in: "cookie" },
  },
};

generateDocument({ title: "API", version: "1", controllers, contribute: [fragment] });

class AuthDocs extends DocumentSource {
  async contribute() {
    return anotherFragment;
  }
}

const { document } = await generateDocumentAsync({
  title: "API",
  version: "1",
  controllers,
  contribute: [new AuthDocs()],
});
```

- `DocumentContributor` 可以是 fragment、同步/异步函数或 `DocumentSource`。
- 同步 `generateDocument()` 遇到 Promise 会报错，提示使用 `generateDocumentAsync()` 或 `forRootAsync`。
- `OpenApiModule.forRoot` 检测到 `contribute` 时会使用异步 Explorer；警告在 `app.init()` 后可读。
- 已声明的路由、已生成的 Schema 与已配置的 security scheme 始终优先；冲突产生 warning。
- 贡献的 Schema 不会被裁剪；贡献的 path 必须以 `/` 开头。
- `forRootAsync` 的工厂结果可以包含 `contribute`，因此贡献者可以使用注入依赖。

## 装饰器

```ts
import { ApiDoc, ApiHidden, ApiResponse, ApiSecurity } from "@sunxjs/openapi";

@ApiDoc({ tags: ["users"], description: "User management" })
@Controller("/users")
class UsersController {
  @ApiDoc({ summary: "Find one user" })
  @Get("/:id", { params: UserId, query: FindQuery })
  find() { /* ... */ }

  @ApiResponse({
    201: { description: "Created", schema: PublicUser },
    404: { description: "Not found" },
  })
  @Post("/", { body: CreateUser }) // POST 默认 201
  create() { /* ... */ }

  @ApiDoc({ bodyContentType: "multipart/form-data", summary: "Upload avatar" })
  @Post("/avatar", { body: AvatarUpload })
  uploadAvatar() { /* ... */ }

  @ApiHidden()
  @Get("/internal")
  internal() { /* ... */ }
}
```

- `@ApiDoc` 类/方法按字段合并；`bodyContentType` 可显式指定请求体媒体类型（如 `multipart/form-data`、`application/x-www-form-urlencoded`、`text/plain`、`application/octet-stream`）。未显式指定时，生成器还会自动识别带 `contentMediaType` 的根 Schema、根二进制 Schema（`application/octet-stream`）及含 `format: "binary"` / `contentEncoding: "binary"` 文件字段的对象 Schema（`multipart/form-data`），其余默认 `application/json`。
- `@ApiHidden` 只从文档中排除，路由仍然存在。
- `@ApiResponse` 的 Schema 使用 `output` 方向转换；它只用于文档，不做运行时校验。
- `@ApiSecurity` 见上一节。
- 文档路由自身被隐藏，可用 `isOpenApiDocsRoute(route)` 让全站中间件识别。

## 无服务器生成与 YAML

```ts
import { generateDocument, toYaml } from "@sunxjs/openapi";

const { document, warnings } = await generateDocumentAsync({
  title: "Payments",
  version: "1.4.0",
  controllers,
  contribute: [someAsyncSource],
});

for (const warning of warnings) console.warn(warning);
await Bun.write("openapi.json", JSON.stringify(document, null, 2));
await Bun.write("openapi.yaml", toYaml(document));
```

`toYaml` 输出块状 YAML 1.2，不引入第三方依赖。

## CLI

```sh
bunx sunx-openapi ./src/openapi.config.ts
bunx sunx-openapi ./src/openapi.config.ts --stdout --format yaml
bunx sunx-openapi ./src/openapi.config.ts --out docs/openapi.yaml
bunx sunx-openapi ./src/openapi.config.ts --export=config --stdout
```

入口文件导出 `openapi`、`default` 或 `--export` 指定的配置：

```ts
export const openapi = {
  title: "Payments",
  version: "1.4.0",
  controllers,
  tagGroups: [{ name: "System", tags: ["Users"] }],
  contribute: [async () => authFragment],
} satisfies GenerateDocumentOptions;
```

- 不需要容器或服务器；Controller 只读元数据。
- 默认输出 `openapi.json`；`--out` 以 `.yaml` / `.yml` 结尾或 `--format yaml` 时输出 YAML。
- `--stdout` 不写文件；`--export` 选择命名导出。
- 贡献者可以是异步的；CLI 使用 `generateDocumentAsync`。

## 访问控制

```ts
const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  renderer: new ScalarRenderer({ assets: "cdn" }),
  authorize: async (request) => request.headers.get("x-docs-token") === Bun.env.DOCS_TOKEN,
});
```

`authorize` 对 JSON、页面和资产统一生效；`true` 放行，`Response` 原样发送，其他值返回 404。

- 默认公开。生产环境应显式配置 `authorize`，或通过全局中间件保护文档路由。
- 页面脚本与样式也会单独经过 `authorize`，优先使用 Cookie 等资源请求也会携带的凭据；仅基于查询参数或一次性请求头的鉴权会让页面资源失败。
- 文档路由也是普通路由，会经过 `HttpModuleOptions.middleware` 配置的全局中间件；可用 `isOpenApiDocsRoute(route)` 识别并放行。

## 命令

```sh
bun --cwd packages/open-api test
bun --cwd packages/open-api test:coverage
bun --cwd packages/open-api typecheck
```

完整兼容性契约见 [`COMPATIBILITY.md`](./COMPATIBILITY.md)，设计与取舍见仓库根目录 `design/openapi.md`。
