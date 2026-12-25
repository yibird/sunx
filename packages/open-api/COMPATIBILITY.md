# `@sunxjs/openapi` 兼容性说明

**状态：pre-1.0。当前不承诺 semver，公开契约按人工评审演进。** 本文定义 OpenAPI 集成包的公共 API、自动发现与生成语义，以及明确不包含的能力。

## 公共入口

以下四个入口受兼容性保护，其余 `src/` 内部深路径（如 `buildDocsController`、`buildOperation`、`collectRouteInfos`、`SchemaStore`、`Warnings`、`OpenApiDocs` 等）均属于内部实现：

- `@sunxjs/openapi`（`packages/open-api/index.ts`）：模块接入、无容器生成器、装饰器、YAML 序列化、Shell/资产辅助与错误体系；
- `@sunxjs/openapi/scalar`：Scalar 文档渲染器与选项工具；
- `@sunxjs/openapi/swagger`：Swagger UI 文档渲染器与选项工具；
- `@sunxjs/openapi/testing`：第三方 `DocsRenderer` 契约测试助手（`verifyDocsRendererContract`、`DOCS_CONTRACT_DOCUMENT`）。

全部公共运行时导出由 `test/public-api.test.ts` 固定，无默认导出（`default`）；新增、删除或重命名导出须同步更新该测试与本文档。公共类型（`OpenApiOptions`、`OpenApiAsyncOptions`、`OpenApiAsyncResult`、`ResolvedDeps`、`GenerateDocumentOptions`、`ApiDocMeta`、`ApiResponseMeta`、`ApiResponsesMeta`、`DocsAuthorize`、`DocsRenderer`、`PageOptions`、`DocumentInfo`、`DocumentContributor`、`DocumentFragment`、`OpenApiDocument` 等）适用同一套人工评审策略。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（原生 `Bun.CryptoHasher`、`Bun.escapeHTML`、`Bun.deepEquals` 等）。
- 仅依赖 `@sunxjs/core` 与 `@sunxjs/http`；`@scalar/api-reference` 与 `swagger-ui-dist` 均为可选 peer dependency，仅在选用 `"package"` 自托管资源模式时需要安装。
- 不依赖 `@sunxjs/transform` preload，也不要求在无容器生成/CLI 场景下启动 HTTP 服务器或创建 DI 容器。

## 模块接入与自动发现

- **标准 `DynamicModule` 接入**：`OpenApiModule.forRoot()` 与 `OpenApiModule.forRootAsync()` 直接返回 `@sunxjs/core` `DynamicModule`，可直接放入 `imports: [OpenApiModule.forRoot(...)]` / `imports: [OpenApiModule.forRootAsync(...)]`；当 `HttpModule` 使用显式 `modules` 范围时，将该动态模块加入 `HttpModule.forRoot({ modules: [..., openApi] })` 即可挂载文档路由。
- **异步配置对齐 Core**：`OpenApiAsyncOptions<D>` 直接继承 `@sunxjs/core` 的 `AsyncModuleConfig<OpenApiAsyncResult, D>`，导出的 `ResolvedDeps<D>` 为 `ResolvedDependencies<D>` 的兼容别名。
- **默认全图自动发现**：当 `OpenApiModule.forRoot()` / `forRootAsync()` 既未提供 `controllers` 也未提供 `modules`，且未设置 `autoDiscover: false` 时，在 `app.init()` 阶段通过 `@sunxjs/core` 的 `MODULES.classProviders()` 自动发现全应用图中的全部 `@Controller` class Provider（与 `HttpModule.forRoot()` 对齐），并自动排除文档 Controller 自身。
- **递归 `modules` 扫描**：传入 `modules` 时默认递归遍历嵌套 `imports` 依赖子图（兼容 `defineModule`、`@Module` 类与 `DynamicModule`），内置去重与循环依赖保护；设置 `recursive: false` 可退回仅扫描顶层列出的模块。
- **全局路由前缀 `prefix`**：支持与 `HttpModuleOptions.prefix` 同语义的 `prefix` 选项（以及 `forRootAsync` 工厂返回值中的 `prefix`），自动归一化并拼接到生成的 OpenAPI 路径与文档挂载冲突校验中；当模块可见作用域内存在暴露 `prefix` 的 `HttpServer` 且未显式传入 `prefix` 时自动对齐。
- **文档路由保护与冲突检测**：文档 Controller 自身始终标记 `@ApiHidden()` 与内部文档标记，可通过 `isOpenApiDocsRoute(route)` 让全局中间件识别；用户路由与 `path`（含其子路径，配置 `renderer` 时）或 `GET jsonPath` 冲突时立即抛出 `OpenApiDefinitionError`。

## 文档生成与内容类型

- 请求侧以 `@sunxjs/http` 路由校验 Schema 为唯一来源。响应侧自动记录默认状态码、路由 `response`（单个 Schema 对应成功状态码，映射按状态码生成）、输入校验失败的 400 `ValidationError`（声明输入 Schema 时）及受保护路由的 401/403。若同时自动生成业务 400 和输入校验 400，JSON 正文用 `anyOf` 保留两种结构。显式 `@ApiResponse` 仍按状态码补充或整体覆盖；生成器不执行运行时响应校验。
- **无正文响应**：1xx、204、205、304 保留状态码和 `description`，自动生成时忽略响应体 Schema，不生成 `content`。`@ApiResponse` 可为这些状态码指定说明，若声明 `schema`，生成文档时抛出 `OpenApiDefinitionError`。
- **多内容类型 `requestBody`**：按以下优先级确定 `requestBody.content` 的媒体类型，不再硬编码 `application/json`：
  1. `@ApiDoc({ bodyContentType })` 显式声明（支持类级继承与方法级覆盖，同样适用于无 JSON Schema 的验证器）；
  2. 路由元数据上的 `bodyContentType` / `bodyKind` / `limits`；
  3. JSON Schema 2020-12 / OpenAPI 3.1 自动推导：根 `contentMediaType`（如 `text/plain`、`application/x-www-form-urlencoded`）、根二进制 Schema（`type: "string"` 且 `format: "binary"` / `contentEncoding: "binary"` → `application/octet-stream`）、含二进制/文件属性的对象 Schema（含数组与组合/引用字段 → `multipart/form-data`）；
  4. 缺省回退为 `application/json`。
- 支持 OpenAPI `3.1.0`（默认）与 `3.2.0`、`tagGroups`（3.1 `x-tagGroups` / 3.2 `TagObject.parent`）、文档级与操作级 `security` / `securitySchemes`、以及同步/异步外部文档贡献者 `contribute`（`DocumentFragment` / 函数 / `DocumentSource`）。
- 确定性输出：路径、HTTP 方法、顶层 tags、组件 Schema 与安全方案均按固定顺序排列；未被引用的自动生成组件会被裁剪，外部贡献的组件 Schema 及其引用的依赖组件会被保留。

## 运行时文档服务、访问控制与错误类型

- `OpenApiExplorer` 对 JSON 与渲染页面提供 SHA-256 `ETag` 与 `If-None-Match` / `304 Not Modified`；渲染器异常时返回经宿主机路径脱敏的 500 降级页，并保持 JSON 端点可用。
- `authorize` 统一保护 JSON、页面与全部页面静态资产：`true` 放行，`Response` 原样发送，其他值统一返回 `404`。
- 启动警告可通过 `app.get(OpenApiExplorer).warnings` 读取，并在 `onApplicationBootstrap` 阶段通过 `packageLogger(logger, "openapi")` 上报（`event: "openapi.warning"`）。
- 异常分支判断应依据 `instanceof OpenApiError` / `OpenApiDefinitionError`，不要解析人类可读消息。

## 明确不包含的能力

- 不内置具体校验库（Zod / Valibot / ArkType / TypeBox），完全依赖 `@sunxjs/http` 的 Standard Schema / `SchemaAdapter` 元数据协议。
- 不对运行时 HTTP 响应体执行 Schema 校验或序列化改写。
- 不解析远程/外部 URL `$ref`。
