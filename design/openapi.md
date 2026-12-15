# @sunxjs/openapi 设计文档

> 版本：1.0
> 状态：设计稿
> 包名：`@sunxjs/openapi`
> 运行时基线：Bun 1.4.4
> 调研对象：`@dunx/openapi@3.10.3`（`d:/workspace/web/dunx/packages/openapi`）
> 目标：从 Sunx 路由已有的校验 Schema 生成 OpenAPI 3.1 / 3.2 文档，并提供可插拔的文档 UI（Scalar、Swagger UI 或自定义 Renderer）

---

## 1. 摘要

`@sunxjs/openapi` 不重新描述 API。它读取 `@sunxjs/http` 在启动前就能拿到的路由与校验信息，生成 OpenAPI 3.1 文档，并把文档通过一个普通的 Controller 暴露出去。

核心取舍：

1. **请求侧以运行时校验 Schema 为唯一事实来源**，不再维护第二份 DTO 注解。
2. **响应侧不假装有运行时信息**。成功状态取自 `RouteSchemas.status`，响应体只在显式声明 `@ApiResponse` 时记录；绝不按请求校验响应。
3. **生成是同步的、一次性的**。不依赖容器、不依赖服务器启动、不加载任何渲染器依赖；警告在 `app.init()` 前后即可读取。
4. **Controller 列表显式传入**。Sunx 没有也不应该有"扫描全图 Controller"的第二套注册机制；把同一份 `controllers` 常量同时交给 `HttpModule` 和 `OpenApiModule`，是当前架构下成本最低、漂移最少的方案。
5. **Renderer 是可选层**。默认只提供 `/openapi.json`；只有导入 `@sunxjs/openapi/scalar` 或 `@sunxjs/openapi/swagger` 子路径（自托管时再安装对应 peer）才会产生 HTML 页面。每个 Renderer 都支持"自托管资源"和"CDN 资源"两种模式，分别覆盖生产安全与零安装试用。
6. **文档路由也是普通路由**。它被显式注册、被全局中间件包裹、可以用 `authorize` 统一保护，并通过元数据从生成的文档中排除。

本文详细分析 dunx/openapi 的设计、可借鉴点和 Sunx 不适用的部分，并给出公共 API、生成规则、Renderer 契约、HTTP 改动、使用成本、测试策略与实施阶段。

---

## 2. dunx/openapi 分析

### 2.1 包与 API 概览

dunx/openapi 是一个约 7.2k 行（含测试）的独立包，主要能力：

| 能力 | 说明 |
|---|---|
| `OpenApiModule.forRoot` | 包装根模块，扫描模块图并生成文档；挂载 JSON 和可选的文档页 |
| `OpenApiModule.forRootAsync` | 通过工厂读取配置，挂载路径使用 path thunk 延迟求值 |
| `describeRoutes` | 从模块图读取路由，不实例化 Controller |
| `generateDocument` | 路由到 OpenAPI 3.1 文档 |
| `@ApiDoc` | 类/方法级 summary、description、tags、deprecated |
| `@ApiHidden` | 真实存在的路由，但不进入文档 |
| `OpenApiExplorer` | 持有文档、JSON、ETag、渲染页面缓存 |
| `DocsRenderer` | 页面与静态资源的抽象 |
| `SwaggerRenderer` / `ScalarRenderer` | 自托管可选 peer，两个子路径独立导入 |
| `PackageAssets` / `renderShell` | 自定义 Renderer 的公共辅助 |
| `authorize` | 文档、页面、资源共用的访问控制 |
| 版本化文档 | header / media-type 版本化时每个版本一份文档 |
| `DocumentContributor` | 合并 Better Auth 等外部库的文档片段 |
| CLI | `bunx dunx-openapi` 无容器、无服务器地写出文档 |

### 2.2 它解决的核心问题

1. **文档不漂移**：请求体、query、params 的 Schema 就是路由实际校验的对象，不是另一份注解。
2. **页面可选**：不挂 Renderer 时只提供 JSON；页面和资源只在首次请求时解析，避免启动期加载几百 MB 的依赖。
3. **多 UI 可切换**：同一份文档可以挂 Swagger UI 或 Scalar，不需要改生成逻辑。
4. **生产可用**：资产同源、有 allow-list、带版本查询和 immutable 缓存；默认不访问 CDN；Swagger 的 `validatorUrl` 默认关闭；Scalar 的在线字体默认关闭。
5. **可扩展**：`DocsRenderer` 两个方法即可接入任意文档 UI；`renderShell` 和 `PackageAssets` 处理共同的 HTML 与静态资源问题。
6. **可诊断**：无法转换的 Schema 降级为宽松 Schema 并收集 warning，不让整份文档或应用启动失败。

### 2.3 实现要点（源码观察）

- `OpenApiModule.forRoot` 导入调用者传入的 `root`，同时导出 `OpenApiExplorer`；文档在异步工厂里生成，因此 `warnings` 在 `HttpFactory.create()` 返回后立即可读。
- `describeRoutes(root)` 遍历模块图，用 `Object.create(Controller.prototype)` 得到"惰性实例"，再调用 `discoverRoutes` 读取路由元数据；不执行构造函数，也不调用 handler。
- `generateDocument` 读取：
  - `options.body/query/params` 的 Standard Schema；
  - `options.status`；
  - `options.response`（dunx 的 RouteOptions 支持响应 Schema）；
  - 路由 meta（`@Public`、`@Roles`、`@ApiDoc` 等）。
- Schema 转换按 Standard Schema 的 `vendor` 分派，只实现了 zod：动态 `import('zod')`，调用 `z.toJSONSchema(schema, { io: 'input' | 'output', unrepresentable: 'any' })`；其他 vendor 降级为宽松 Schema 并给出 warning。
- `$defs` 被提升到 `components/schemas`，`#/$defs/X` 重写为 `#/components/schemas/X`；`.meta({ id })` 决定组件名；自引用 Schema 强制提升。
- 文档按路径的 code unit 排序、按固定 method 顺序输出，保证不同机器字节级一致。
- 每个声明了校验 Schema 的路由都会记录框架自己的 400 `ValidationError`。
- 文档页嵌入 JSON（`<script type="application/json">`），不请求 `/openapi.json`；资产以同源兄弟路径提供，带包版本查询参数。
- `PackageAssets` 在**允许列表之后**才解析包路径，任意不在列表中的文件名直接 404；`Bun.resolveSync('<pkg>/package.json', import.meta.dir)` 定位消费者安装的包。
- 页面渲染结果按挂载前缀缓存；`OpenApiExplorer` 对 JSON、ETag、页面分别缓存。
- 文档路由自身被 `@ApiHidden()` 排除。
- `authorize` 对 JSON、页面、资源统一生效；拒绝返回 404；返回 `Response` 则原样发送，支持登录跳转。

### 2.4 值得借鉴的设计

| 设计 | 价值 | Sunx 采用方式 |
|---|---|---|
| 请求 Schema 即文档源 | 消除漂移，零重复注解 | 直接复用 `RouteInfo.jsonSchema` |
| Renderer 抽象 | 多 UI、自定义 UI | 保留，并增加 CDN 资源模式 |
| 子路径 + 可选 peer | 页面依赖可选，主包零负担 | 保留 |
| 文档路由隐藏 | 生成的客户端不会出现 `getOpenapiJson()` | 保留 |
| 惰性页面与资产解析 | 不用页面就不加载 peer | 保留，且生成本身同步 |
| 嵌入文档而非二次请求 | 少一次往返，页面与 JSON 权限解耦 | 保留 |
| 资产 allow-list + 版本查询 + immutable | 安全、可缓存、升级自动失效 | 保留 |
| 宽松降级 + warning | 一个坏 Schema 不毁掉整份文档 | 保留 |
| 确定性输出 | 可 diff、ETag 稳定 | 保留 |
| 400 ValidationError 组件 | 文档记录框架真实错误体 | 保留，改用 Sunx 的错误体形状 |
| `authorize` + 404 | 不泄露文档是否存在 | 保留 |
| `renderShell` / `PackageAssets` | 自定义 Renderer 成本低 | 保留 |
| `@ApiDoc` 类/方法按字段合并 | 常用注解组合不重复 | 保留，用两个元数据键实现 |

### 2.5 成本与不适用之处

1. **`root` 模块图扫描绑定 dunx Core 能力**
   dunx 有 `collectModules`、`readControllers`、`inertInstance`；Sunx Core 只提供模块与 DI，Controller 由 `HttpModuleOptions.controllers` 显式列出。为 OpenAPI 反向引入全新的模块扫描/Controller 注册方式，会形成第二套注册模型，成本远大于收益。

2. **`forRootAsync` 与 path thunk**
   dunx 的文档 Controller 用 path thunk 延迟读取挂载路径；Sunx 的 `@Get` 只接受字符串。把路径做成异步无法在类定义时求值。Sunx 的配置应当在模块接线时确定，v1 不引入异步配置。

3. **只支持 zod 的 Schema 转换**
   dunx 需要动态加载 zod，其他 vendor 一律宽松。Sunx 的 `@sunxjs/http` 已经把 Standard JSON Schema 当作标准能力：`~standard.jsonSchema.input({ target: 'draft-2020-12' })` 是同步的、与厂商无关的。再写一套 zod 专用逻辑既重复又增加可选依赖。

4. **`@Public` / `@Roles` 推断安全信息**
   这依赖 dunx 自带的认证模块。Sunx 尚无认证包；凭空读取不存在的元数据只会制造错误文档。v1 只提供显式的 `authorize` 和日后可扩展的文档组件，不做安全推断。

5. **版本化文档、贡献者片段、tag groups、OpenAPI 3.2**
   这些是 dunx 成熟后的增强能力。Sunx 没有路由版本化；v1 不支持多版本文档，也不引入外部片段合并。

6. **Swagger 的 `RawJs` 函数源码**
   把函数源码拼进页面给自定义排序/拦截器提供了能力，但也带来注入面与静默失效风险。v1 只支持 JSON 可序列化选项；确需函数时通过自定义 Renderer 自己实现。

7. **构建文档 Controller 时使用继承**
   dunx 先建一个 JSON-only 基类，再派生出带页面的子类。Sunx 的 `discoverController` 只读取 `Object.getOwnPropertyNames(prototype)`，且类级元数据不沿继承链合并；这套写法在 Sunx 不成立。Sunx 为每种形态直接构建一个完整类。

8. **页面缓存以"全局前缀 + 版本"为键**
   Sunx 没有全局前缀与路由版本化，缓存键退化为单份文档即可，没必要保留这层抽象。

9. **Scalar 安装体量大**
   dunx 文档给出的数字是 276 MB / 279 个包（gzip 后 1.05 MiB），Swagger UI 约 12 MB / 2 个包（gzip 后 447 KiB）。如果只提供自托管，零安装用户会被迫承担这个体积。Sunx 增加显式 CDN 模式作为零安装路径。

### 2.6 对 Sunx 的启示

| 类别 | 结论 |
|---|---|
| 保留 | 请求 Schema 即文档源、Renderer 契约、隐藏文档路由、嵌入文档、资产 allow-list、确定性输出、warning 降级、ETag/304 |
| 适配 | 用显式 `controllers` 替代模块扫描；用 Standard JSON Schema 替代 zod 专用转换；同步生成替代异步 zod 加载 |
| 增强 | 自托管 + CDN 双资源模式；组件 / renderer 子路径；仅响应侧使用显式注解 |
| 仍不做 | 模块图自动扫描、路由版本化、自动安全方案推断、RawJs、OpenAPI 3.0 |
| P2 已补充 | `forRootAsync`、tag groups、OpenAPI 3.2、显式安全方案、外部贡献者、YAML、CLI |

---

## 3. 模块定位

### 3.1 目标

- 从 `@sunxjs/http` 的路由元数据生成 OpenAPI 3.1 文档。
- 请求参数与请求体优先使用路由已有校验 Schema 的 JSON Schema 投影。
- 文档生成同步、无容器、无服务器、无渲染器依赖。
- 提供 `/openapi.json`；文档页面由可选 Renderer 提供。
- 同时支持 Scalar、Swagger UI 和自定义 Renderer。
- 自托管资源与 CDN 资源都是显式选项，默认自托管、绝不隐式访问第三方。
- 无法转换的 Schema 不阻断启动，产生可定位的 warning。
- 文档路由可统一鉴权、可从文档中排除、可被全局中间件识别。
- 生成结果确定性、可 diff、可缓存、可离线使用。
- 与 Core / HTTP 的生命周期、模块、Logger 约定一致。

### 3.2 非目标

以下能力仍不属于核心目标：

- 自动扫描模块图或全局 Provider。
- 动态挂载路径：`forRootAsync` 已支持异步配置，但路径/Controller/Renderer 仍在接线期确定。
- 路由版本化和多版本文档。
- WebSocket / Gateway 文档；OpenAPI 没有升级协议的标准表示。
- 自动安全方案推断（`@Roles` / `@Public`）；只支持显式方案。
- OpenAPI 3.0 输出。
- Swagger UI 函数型配置（`RawJs`）。
- 浏览器端文档编辑器、Mock 服务器、合约测试。
- 把 OpenAPI 变成运行时校验的第二条链路。

P2 已补充：`forRootAsync`、tag groups、OpenAPI 3.2、显式安全方案、外部文档贡献者、YAML 输出与 CLI。`specVersion`、`securitySchemes`、`security`、`contribute` 等字段见第 6 节与第 19 节。

### 3.3 设计原则

1. **单一事实来源**：请求侧形状只来自运行时 Schema；响应侧只来自显式文档注解。
2. **显式接线**：Controller 列表、文档路由、Renderer 都在接线处可见；不做隐式扫描。
3. **同步生成，惰性页面**：启动阶段只生成文档与字符串；页面和静态资源在首次请求时解析。
4. **可选依赖**：不需要页面就不安装任何 UI 包；缺少 peer 只影响页面请求。
5. **自托管优先**：默认不访问 CDN；CDN 必须显式选择。
6. **优雅降级**：Schema 有问题产生 warning，不让应用无法启动。
7. **确定性**：路径、方法、标签、组件全部固定排序；输出字节稳定。
8. **最小 HTTP 改动**：只新增只读的路由描述能力与少量 `RouteInfo` 字段，不改变路由、校验、响应语义。
9. **诚实文档**：不记录无法知道的响应体，不伪造安全方案，不描述 WebSocket。

### 3.4 与 Core / HTTP 的集成约束

| 现有事实 | 对 OpenAPI 的影响 |
|---|---|
| Controller 通过 `HttpModuleOptions.controllers` 显式注册 | OpenAPI 必须拿到同一份 `ControllerEntry` 列表，不能扫描 |
| `discoverController` 是 `@sunxjs/http` 内部实现 | 需要新增公开、只读的 `describeController` |
| `RouteInfo` 已暴露 method/path/controller/handler/module/metadata/sse/jsonSchema | 文档生成直接消费它，无需读取原始 Schema |
| `RouteInfo` 没有成功状态码 | 新增可选 `status`，取自 `RouteSchemas.status` |
| `RouteInfo.jsonSchema` 只包含成功转换的源 | 新增可选 `jsonSchemaMissing`，区分"未声明 Schema"与"声明但无法转换" |
| `StandardJsonSchemaConverter.input/output` 是同步的 | 文档生成可以完全同步，无需异步工厂 |
| `HttpModule` 只导出 `HttpServer` | OpenAPI 不依赖 `HttpServer`，避免模块可见性接线问题 |
| Core 没有全局模块 | OpenAPI 模块必须在应用依赖图中；文档 Controller 也必须显式注册 |
| 类级元数据不沿原型链继承；路由发现只看自有原型方法 | 文档 Controller 按形态单独构建，不使用继承 |
| Core 有 `LOGGER`、`SetMetadata`、`createMetadataKey` | 警告走 Logger，文档元数据走现有机制，不新增元数据框架 |
| Sunx 没有全局前缀 / 路由版本化 | 文档路径就是配置的绝对路径；只需单份文档缓存 |
| Bun 1.4 支持 `Bun.resolveSync`、`Bun.file`、`Bun.escapeHTML` | 资产解析与 HTML 转义使用 Bun 原生能力 |

---

## 4. 总体方案

### 4.1 一条数据链路

```text
ControllerEntry[]
      │
      │  @sunxjs/http 新增的 describeController()（只读元数据，不实例化）
      ▼
RouteInfo[]  ───────────────────────────────────────────────┐
      │                                                      │
      │  generateDocument()（同步）                           │
      ▼                                                      │
{ document, warnings }                                       │
      │                                                      │
      ├─▶ OpenApiExplorer（文档 / JSON / ETag / 页面缓存）    │
      │                                                      │
      └─▶ OpenApiModule.forRoot() ──▶ { module, controllers }
                                            │
                                            ├─ 模块：提供 OpenApiExplorer 与文档 Controller
                                            └─ controllers：交给 HttpModule 注册文档路由
```

### 4.2 为什么是显式 `controllers`

考虑过三种数据来源：

| 方案 | 做法 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| A. 模块图扫描 | 像 dunx 一样遍历模块，找出所有 Controller | 用户只 import 一个模块 | Sunx 没有该机制；需新增 Controller 注册模型；与 `HttpModuleOptions.controllers` 形成双源 | 拒绝 |
| B. 运行时路由表 | OpenAPI 依赖 `HttpServer`，在 bootstrap 后读取 `server.routes` | 与真实路由表完全一致 | OpenAPI 模块与 HttpModule 的可见性接线复杂；生成发生在服务器启动后；无法做无服务器生成；文档路由注册问题依旧存在 | 暂不采用 |
| C. 显式 Controller 列表 | OpenAPI 与 HttpModule 共享同一份 `ControllerEntry[]` | 同步生成；无容器；无 HTTP 模块耦合；可离线生成；符合 Sunx 显式注册哲学 | 调用者需要把同一份列表传给两个模块 | **采用** |

方案 C 的漂移风险用一个约定控制：**先声明唯一的 `controllers` 常量，再分别交给两个模块**。

```ts
const controllers = [
  { controller: UsersController, module: usersModule },
  { controller: OrdersController, module: ordersModule },
] as const satisfies readonly OpenApiControllerEntry[];

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
});

const http = HttpModule.forRoot({
  controllers: [...controllers, ...openApi.controllers],
});

const app = createApp({
  name: "Root",
  imports: [usersModule, ordersModule, http, openApi.module],
});
```

这不是零成本的。它要求用户理解"OpenAPI 文档描述的是它收到的 controllers"，而不是"服务器上的一切"。这与 Sunx 对 Schedule 的设计一致：**谁被调度/谁被文档化必须写清楚，不靠隐式扫描**。

方案 B 可以作为 P2 的可选增强：在应用启动后，用 `HttpServer.routes` 做一次一致性校验，发现遗漏时给出 warning。但第一版不引入该依赖。

### 4.3 接线方式

`OpenApiModule.forRoot` 返回一个 `OpenApiSetup`，而不是裸 `DynamicModule`：

```ts
export interface OpenApiSetup {
  /** 放入应用根模块 imports 的动态模块。 */
  readonly module: DynamicModule;
  /** 追加到 HttpModuleOptions.controllers 的文档路由。 */
  readonly controllers: readonly ControllerEntry[];
}
```

原因：

- OpenAPI 的文档路由和用户路由一样，必须经过唯一的 HTTP 注册点。
- Sunx 的 `HttpModule` 不读取模块内部的 Controller，因此无法像 dunx 那样把文档路由藏进根模块里。
- 返回结构化对象比往 `DynamicModule` 上挂额外字段更清晰；用户也不会误以为 `OpenApiModule.forRoot()` 本身可以直接替代 `HttpModule`。

内部结构大致如下：

```ts
const OPENAPI_BASE_MODULE = defineModule({ name: "OpenApiModule" });

export function forRoot(options: OpenApiOptions): OpenApiSetup {
  const config = resolveOptions(options);
  const generated = generateDocument(config);
  const explorer = new OpenApiExplorer(generated, config);
  const DocsController = buildDocsController(config);

  const module: DynamicModule = {
    module: OPENAPI_BASE_MODULE,
    providers: [
      { provide: OpenApiExplorer, useValue: explorer },
      {
        provide: DocsController,
        useClass: DocsController,
        inject: [OpenApiExplorer],
        eager: false,
      },
      warningReporter,
    ],
    exports: [OpenApiExplorer],
  };

  return {
    module,
    controllers: [{ controller: DocsController, module }],
  };
}
```

最小接线（JSON-only）只需要增加三处：创建 OpenAPI、追加文档 Controller、导入 OpenAPI 模块。

### 4.4 生成时机与生命周期

| 阶段 | 行为 |
|---|---|
| `OpenApiModule.forRoot()` | 校验配置；`describeController` 每条 Controller；同步生成文档；构建 `OpenApiExplorer`；构建文档 Controller |
| 应用 `init()` | 依赖图编译；`OpenApiExplorer` 作为 value provider 可用；警告报告器注入 `LOGGER` |
| 应用 `start()` | `HttpServer` 注册文档路由；警告报告器在 bootstrap 阶段输出一次日志 |
| 首次请求 `/openapi.json` | 返回缓存的 JSON 字符串与 ETag；只做字符串读取与条件请求判断 |
| 首次请求 `/docs` | 调用 Renderer 生成 HTML；解析自托管资产（若选择 package 模式）；缓存页面的 Promise |
| 后续请求 | 直接使用缓存；资产按 allow-list 从磁盘读取 |

生成阶段不需要 `HttpServer`、不需要容器、不需要 `@sunxjs/transform` preload，也不会执行任何 Controller 构造函数或 handler。

---

## 5. 包结构与依赖

```text
packages/
└── open-api/
    ├── index.ts                       # 稳定导出面
    ├── package.json
    ├── tsconfig.json
    ├── src/
    │   ├── module.ts                  # OpenApiModule.forRoot()
    │   ├── options.ts                 # 配置类型、默认值、路径校验
    │   ├── controller.ts              # 动态构建文档 Controller
    │   ├── explorer.ts                # 文档、JSON、ETag、页面缓存
    │   ├── errors.ts
    │   ├── decorators.ts              # @ApiDoc / @ApiHidden / @ApiResponse
    │   ├── metadata.ts                # 元数据键与读取、类/方法合并、文档路由标记
    │   ├── renderer.ts                # DocsRenderer / PageOptions / RendererAssets
    │   ├── shell.ts                   # renderShell / readDocument / 警告条
    │   ├── assets.ts                  # PackageAssets / AssetPackage
    │   ├── yaml.ts                    # 无依赖块状 YAML 输出
    │   ├── cli.ts                     # sunx-openapi CLI
    │   ├── types.ts                   # OpenAPI 3.1 / 3.2 子集类型
    │   ├── generate/
    │   │   ├── document.ts            # 入口：路由 → 文档、排序、tags、裁剪
    │   │   ├── operations.ts          # 单条路由 → Operation（参数/响应/400/SSE）
    │   │   ├── schemas.ts             # $defs / $ref / components 归一化
    │   │   ├── refs.ts                # ref 收集、重写、可达性、悬空检查
    │   │   └── warnings.ts            # 去重 warning 收集器
    │   └── renderers/
    │       ├── assets.ts              # package / CDN / 自定义资源解析
    │       ├── scalar/
    │       │   ├── index.ts
    │       │   ├── renderer.ts
    │       │   ├── html.ts
    │       │   ├── options.ts
    │       │   └── assets.ts
    │       └── swagger/
    │           ├── index.ts
    │           ├── renderer.ts
    │           ├── html.ts
    │           ├── options.ts
    │           └── assets.ts
    └── test/
        ├── generate.test.ts
        ├── generate-advanced.test.ts
        ├── module.test.ts           # 模块接线、HTTP、ETag、authorize
        ├── async.test.ts            # forRootAsync、异步 Explorer
        ├── spec.test.ts             # tag groups、3.2、安全方案
        ├── contributors.test.ts     # 外部文档贡献者
        ├── yaml.test.ts             # YAML round-trip
        ├── cli.test.ts              # CLI JSON/YAML/错误路径
        └── renderer.test.ts         # Shell、Scalar、Swagger、PackageAssets
```

实施时合并了部分设计草案中的文件：参数、响应、标签与排序逻辑集中在 `generate/document.ts` 与 `generate/operations.ts`，避免为单次使用的辅助函数增加文件层级。

依赖关系：

```text
@sunxjs/openapi
  ├── @sunxjs/core
  ├── @sunxjs/http
  └── Bun Runtime

可选 peer（仅在挂载对应 Renderer 时需要）
  ├── @scalar/api-reference
  └── swagger-ui-dist
```

约束：

- 核心包不依赖任何第三方运行时库。
- 顶层 `index.ts` 不导入任何 Renderer 子路径，也不导入 peer 包。
- Renderer 子路径只被各自的 `index.ts` 导入；核心导入图不包含它们。
- 不在请求路径中做 Schema 转换。
- 根 `package.json` 需要把 `packages/open-api` 加入 `workspaces`、`typecheck`、`test`、`test:coverage`、`build`。
- `package.json` 的 `exports` 建议：

```json
{
  ".": "./index.ts",
  "./scalar": "./src/renderers/scalar/index.ts",
  "./swagger": "./src/renderers/swagger/index.ts"
}
```

peer 元数据：

```json
{
  "peerDependencies": {
    "@scalar/api-reference": "^1.68.0",
    "swagger-ui-dist": "^5.32.14",
    "typescript": "^7"
  },
  "peerDependenciesMeta": {
    "@scalar/api-reference": { "optional": true },
    "swagger-ui-dist": { "optional": true }
  },
  "dependencies": {
    "@sunxjs/core": "workspace:*",
    "@sunxjs/http": "workspace:*"
  }
}
```

测试依赖建议只包含 `swagger-ui-dist`（体积可接受，用于验证真实包解析与 allow-list）。Scalar 自托管路径用通用资产测试覆盖；CDN 路径不需要安装包。这样仓库不会因为一个文档 UI 多出几百 MB 的开发依赖。

---

## 6. 公共 API

### 6.1 快速使用

**只提供 JSON：**

```ts
import { createApp } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { OpenApiModule } from "@sunxjs/openapi";

const controllers = [
  { controller: UsersController, module: usersModule },
] as const;

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  description: "Generated from the schemas the routes already validate.",
  controllers,
});

const http = HttpModule.forRoot({
  controllers: [...controllers, ...openApi.controllers],
});

const app = createApp({
  name: "Root",
  imports: [usersModule, http, openApi.module],
});

await app.init();
await app.start();

// GET /openapi.json
```

**Scalar 页面（零安装 CDN 模式）：**

```ts
import { ScalarRenderer } from "@sunxjs/openapi/scalar";

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  renderer: new ScalarRenderer({ assets: "cdn" }),
});

// GET /docs            页面
// GET /openapi.json    文档
// GET /docs/*          资产路由；CDN 模式浏览器不会请求它
```

**Swagger UI 页面（自托管）：**

```ts
import { SwaggerRenderer } from "@sunxjs/openapi/swagger";

const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  renderer: new SwaggerRenderer({ docExpansion: "list" }),
});
```

安装对应的 peer：

```sh
bun add swagger-ui-dist
# 或
bun add @scalar/api-reference
```

**无服务器生成文件：**

```ts
import { generateDocument } from "@sunxjs/openapi";

const { document, warnings } = generateDocument({
  title: "Payments",
  version: "1.4.0",
  controllers,
});

for (const warning of warnings) console.warn(warning);
await Bun.write("openapi.json", JSON.stringify(document, null, 2));
```

### 6.2 配置

```ts
import type { ControllerEntry } from "@sunxjs/http";

/** 与 @Controller 装饰器接受的目标一致；文档化只支持类 token。 */
export type ControllerClass = abstract new (...args: never[]) => object;

/** 文档化只支持类 token：需要读取原型与类元数据。 */
export type OpenApiControllerEntry = ControllerEntry & {
  readonly controller: ControllerClass;
};

export interface OpenApiOptions {
  readonly title: string;
  readonly version: string;
  readonly description?: string;
  readonly servers?: readonly ServerObject[];

  /** 参与文档化的 Controller；应与 HttpModule 共用同一份常量。 */
  readonly controllers: readonly OpenApiControllerEntry[];

  /** 文档页面路径，默认 "/docs"。没有 renderer 时不使用。 */
  readonly path?: string;

  /** JSON 文档路径，默认 "/openapi.json"。 */
  readonly jsonPath?: string;

  /** 文档 UI。缺省只提供 JSON。 */
  readonly renderer?: DocsRenderer;

  /** 文档、页面和页面资源的统一访问控制。 */
  readonly authorize?: DocsAuthorize;
}
```

`OpenApiOptions` 继承 `DocumentInfo`，因此还支持 P2 的 `specVersion`、`tagGroups`、`security`、`securitySchemes` 与 `contribute`（见第 19 节）。`OpenApiModule.forRootAsync` 的静态/异步字段划分也见第 19 节。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `title` | 必填 | `info.title`，不可为空 |
| `version` | 必填 | `info.version`，不可为空 |
| `description` | 无 | `info.description` |
| `servers` | 无 | `servers[]`，仅非空时输出 |
| `controllers` | 必填 | 文档化的路由来源，只接受 Controller 类 |
| `path` | `/docs` | 页面挂载路径 |
| `jsonPath` | `/openapi.json` | JSON 挂载路径 |
| `renderer` | 无 | 无页面，只有 JSON |
| `authorize` | 无 | 默认公开 |

配置校验：

- `title` / `version` 必须是非空字符串。
- `path` / `jsonPath` 必须是绝对路径，不能以 `/` 结尾（根路径 `/` 除外）。
- 二者不能相同。
- 有 `renderer` 时，`jsonPath` 不能位于 `path/` 之下，否则会被 `path/*` 资产路由吞掉。
- `path` 不能是 `/`，否则资产通配符会覆盖整个应用。
- `controllers` 中的 Controller token 必须是类（`describeController` 的限制）；`OpenApiControllerEntry` 在类型层表达这一约束，运行时仍会校验并给出可操作错误。
- 同一 `METHOD path` 出现两次时立即抛出 `OpenApiDefinitionError`，不等待 HTTP 服务器报路由冲突。
- 文档路由（JSON、页面、资产通配）与用户路由完全冲突时，同样在 `forRoot` 阶段抛出 `OpenApiDefinitionError`。
- 有 `renderer` 时，`path` 及其子路径保留给文档页面与资产：任何用户路由路径等于 `path` 或以 `${path}/` 开头都视为冲突并报错，避免被 `path/*` 资产路由遮蔽。
- `renderer` 必须实现 `page` / `asset`。
- `authorize` 必须是函数。

**`forRootAsync`（P2）**：

- `path`、`jsonPath`、`renderer` 与 `controllers` 仍写在静态 options 上：文档路径必须能在类定义时写入装饰器。
- 工厂只返回文档信息、`authorize`、`securitySchemes`、`tagGroups`、`contribute` 等可延迟字段。
- 依赖模块通过 `imports` 显式导入，且必须导出对应 Token。
- 文档在 `app.init()` 阶段生成；警告在 init 后通过 `OpenApiExplorer` 可读。
- 函数与依赖数量在 `forRootAsync` 调用时做静态校验；工厂返回值的形状在 init 时校验。

### 6.3 装饰器

所有文档装饰器都基于 `@sunxjs/http` 的 `createMetadataKey` + `SetMetadata`，不新增元数据通道。

#### `@ApiDoc`

```ts
export interface ApiDocMeta {
  readonly summary?: string;
  readonly description?: string;
  /** 覆盖由 Controller 类名推导出的标签。空数组表示显式不设置标签。 */
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
}

@ApiDoc({ tags: ["users"], description: "User management" })
@Controller("/users")
class UsersController {
  @ApiDoc({ summary: "Find one user" })
  @Get("/:id")
  find(input: Input<{}, "/:id">) { /* ... */ }
}
```

类级和方法级**按字段合并**，方法级优先：

- 类级 `tags` + 方法级 `summary` 是最常见的组合，不应该因为方法上写了 `@ApiDoc` 就丢掉类级标签。
- 实现方式：类和方法的文档元数据写入两个不同的键（`API_DOC_CLASS`、`API_DOC_METHOD`）。`RouteInfo.metadata` 会同时保留两个键，读取时再按字段合并。
- 这不要求修改 `@sunxjs/http` 的元数据合并规则。

#### `@ApiHidden`

```ts
@ApiHidden()
@Controller("/internal")
class InternalController { /* ... */ }
```

- 可放在类上，隐藏该类全部路由；也可放在方法上，隐藏单条路由。
- 只影响文档，不影响路由表、鉴权或中间件。
- 文档 Controller 自身使用该装饰器，因此不会出现在生成的文档里。

#### `@ApiResponse`

请求侧 Schema 已经由校验声明；响应侧没有任何运行时信息，因此只在显式声明时记录。

```ts
@ApiResponse({
  200: { description: "The user", schema: PublicUser },
  404: { description: "User not found" },
})
@Get("/:id")
find(/* ... */) { /* ... */ }
```

```ts
export interface ApiResponseMeta {
  readonly description?: string;
  /** Standard Schema、SchemaAdapter 或手写 JSON Schema。 */
  readonly schema?: HttpSchema | JsonSchema;
  /** 默认 application/json。 */
  readonly contentType?: string;
}

export type ApiResponsesMeta = Readonly<Record<number, ApiResponseMeta>>;

export const ApiResponse = (responses: ApiResponsesMeta) => /* class/method 装饰器 */;
```

规则：

- 键必须是 100 到 599 的整数；生成阶段发现非法值时报 `OpenApiDefinitionError`，并在消息中包含 Controller/handler。
- 未提供 `description` 时使用 `HttpStatusText` 的标准短语。
- 类级和方法级按状态码合并；方法级同状态码覆盖类级。
- `schema` 为 Standard Schema 时使用 `~standard.jsonSchema.output({ target: "draft-2020-12" })`。
- 为 `SchemaAdapter` 时使用它自带的 `jsonSchema`；适配器没有方向概念，文档应说明它可能反映输入侧语义。
- 为手写 JSON Schema 时直接使用，支持 `$id` 提升为组件。
- 响应 Schema **从不参与运行时校验**。
- `1xx`、`204`、`304` 不允许声明 `schema`；如声明则视为配置错误。
- 成功状态默认来自 `RouteInfo.status`，缺省为 200。`@ApiResponse` 声明的状态码会覆盖同状态码的默认描述。

#### `@ApiSecurity`

`@ApiSecurity({ bearer: [] })` 声明 operation 的安全要求；`@ApiSecurity()` 显式输出 `security: []`；不写则继承文档默认。方法级覆盖类级。引用未知 scheme 时生成失败。详细规则与 scheme 类型见第 19 节。

#### `isOpenApiDocsRoute`

```ts
import { isOpenApiDocsRoute } from "@sunxjs/openapi";

class AuthMiddleware implements HttpMiddleware {
  async handle(ctx: HttpContext, next: HttpNext) {
    if (isOpenApiDocsRoute(ctx.route)) return next();
    // 其他路由的正常鉴权
    return next();
  }
}
```

文档路由是普通路由，会被全局中间件包裹。若应用有全站鉴权中间件，可用该助手让文档路由跳过它，再由 `authorize` 单独控制访问。

### 6.4 `OpenApiExplorer`

```ts
export class OpenApiExplorer {
  /** 生成后的文档。只读；不要修改。 */
  readonly document: OpenApiDocument;

  /** 所有降级/配置警告；按生成顺序去重。 */
  readonly warnings: readonly string[];

  /** 已序列化的紧凑 JSON。 */
  readonly json: string;

  /** 基于 JSON 字节的强 ETag。 */
  readonly etag: string;

  /** 生成页面；没有 renderer 时抛错。首次调用后缓存 Promise。 */
  page(): Promise<string>;

  /** 提供一个允许列表中的资产；其他名字返回 404。 */
  asset(name: string): Promise<Response>;
}
```

- 由 `OpenApiModule.forRoot()` 创建为 value provider，并模块导出。
- 应用根模块导入 `openApi.module` 后，可在 `app.init()` 之后通过 `app.get(OpenApiExplorer)` 读取警告。
- 页面缓存存储的是 Promise，而不是结果，避免首次并发请求重复渲染。
- 渲染失败会从缓存中移除，下一次请求可以重试。

### 6.5 错误类型

```ts
export class OpenApiError extends Error {}
export class OpenApiDefinitionError extends OpenApiError {}
```

- `OpenApiDefinitionError`：路径非法、重复路由、`@ApiResponse` 非法状态码、Controller token 不是类、renderer 配置非法。
- `OpenApiError`：运行时错误，例如没有 renderer 却调用 `page()`、peer 包找不到。
- 生成过程中的 Schema 问题不抛错，进入 `warnings`。

---

## 7. 文档生成

### 7.1 路由到 Operation

对每个 `RouteInfo`：

| RouteInfo | Operation |
|---|---|
| `method` | `get/post/put/patch/delete/head/options` |
| `path` | OpenAPI 路径模板 |
| `controller` | 默认 tag；`@ApiDoc.tags` 可覆盖 |
| `handler` | `operationId` 后缀 |
| `metadata` | `@ApiDoc`、`@ApiHidden`、`@ApiResponse` |
| `jsonSchema` | params/query/headers/body |
| `jsonSchemaMissing` | 无法转换的输入源，产生 warning |
| `status` | 成功响应状态码 |
| `sse` | 按 SSE 响应记录 |

`operationId` 规则：

```text
`${controllerName}_${handlerName}`
```

- 同一 operationId 出现多次时，按路由排序追加确定性的 `_2`、`_3`，并记录 warning。
- 不使用模块名，避免 ID 过长；模块名仍保留在 `RouteInfo` 中用于诊断。

标签规则：

- 默认取 Controller 类名并去掉末尾的 `Controller`。
- 结果为空时使用原始类名；仍为空时使用 `"API"`。
- `@ApiDoc.tags` 存在时使用它（空数组表示显式不设置标签）。
- 文档顶层 `tags` 从最终 operations 反推，只声明真正使用的标签，按名称排序。

一个最小输出示例（节选）：

```json
{
  "openapi": "3.1.0",
  "info": { "title": "Payments", "version": "1.4.0" },
  "tags": [{ "name": "Users" }],
  "paths": {
    "/users/{id}": {
      "get": {
        "operationId": "UsersController_find",
        "tags": ["Users"],
        "parameters": [
          { "name": "id", "in": "path", "required": true, "schema": { "type": "string" } },
          { "name": "verbose", "in": "query", "required": false, "schema": { "type": "boolean" } }
        ],
        "responses": {
          "200": { "description": "OK" },
          "400": {
            "description": "A declared schema rejected the request",
            "content": {
              "application/json": {
                "schema": { "$ref": "#/components/schemas/ValidationError" }
              }
            }
          }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "ValidationError": {
        "type": "object",
        "description": "The full definition is shown in section 7.4."
      }
    }
  }
}
```

### 7.2 路径与参数

**路径模板**：

- `/users/:id` → `/users/{id}`。
- `/*` 通配段 → `/{wildcard}`；多个通配段按顺序命名为 `wildcard`、`wildcard2`。
- 路径参数完全由路径模板驱动，不依赖 Schema。OpenAPI 要求每个 path 参数都出现在模板中；Schema 中存在但路径中没有的属性不会成为 path 参数。
- 路径参数始终 `required: true`。
- 若 `params` JSON Schema 有对应属性，使用其子 Schema；否则使用 `{ type: "string" }`。

**Query / Header 参数**：

- 展开根对象 Schema 的 `properties` 和 `required`，一个属性一个参数。
- 根 Schema 是 `$ref` 时先解析到定义；参数不能被 `$ref` 整体引用。
- 根不是对象（没有 `properties`）时：warning，跳过该源。
- 根使用 `allOf` / `oneOf` / `anyOf` 组合时：v1 不展开，warning；这属于已知限制。
- Header 参数跳过 OpenAPI 明确忽略的名字：`accept`、`content-type`、`authorization`。如声明则记录 warning。
- 参数 `description` 从属性 Schema 的 `description` 复制一份到参数对象，便于 UI 展示；Schema 本身保留。

**请求体**：

- 有 `body` JSON Schema 时记录 `requestBody`，`required: true`，媒体类型 `application/json`。
- 根是命名 Schema（`$id` 或根 `$ref` 到 `$defs`）时提升为组件并用 `$ref`。
- 未命名的根内联。
- `body` 声明的 Schema 无法转换为 JSON Schema 时，使用一个宽松 Schema（带 `description` 说明"运行时校验存在，但当前验证器未提供 JSON Schema"），并输出 warning；不省略整个请求体。
- v1 不记录表单、文本、二进制请求体；Sunx 运行时支持这些解码方式，但路由配置没有声明媒体类型。需要时用自定义扩展或后续 `@ApiRequestBody`。

### 7.3 成功响应

- 成功状态：`RouteInfo.status ?? 200`。
- `204` / `304` 等无内容状态不生成 `content`。
- 默认成功响应只有 `description`，来自 `HttpStatusText`；不猜测响应体。
- 这是刻意取舍：请求侧有运行时 Schema，响应侧没有。凭空生成响应体会产生看似有用、实际错误文档。
- 需要响应体时使用 `@ApiResponse`。
- `@Sse` 路由：
  - 成功状态 200；
  - `content["text/event-stream"]`，Schema 记为 `{ "type": "string" }`；
  - operation 上增加 `x-sse: true`；
  - 不描述帧格式，避免超出 OpenAPI 能力。

### 7.4 400 ValidationError

只要路由声明了任一输入源 Schema，就记录框架真实的 400 响应：

```ts
const VALIDATION_ERROR = "ValidationError";

const validationErrorSchema: JsonSchema = {
  type: "object",
  description:
    "A declared params, query, headers or body schema rejected the request. Always a 400.",
  properties: {
    statusCode: { type: "integer", const: 400 },
    message: { type: "string" },
    details: {
      type: "object",
      properties: {
        issues: {
          type: "array",
          items: {
            type: "object",
            properties: {
              source: {
                type: "string",
                enum: ["params", "query", "headers", "body"],
              },
              path: {
                type: "array",
                items: {
                  anyOf: [
                    { type: "string" },
                    { type: "number" },
                    {
                      type: "object",
                      properties: { key: {} },
                      required: ["key"],
                    },
                  ],
                },
              },
              message: { type: "string" },
            },
            required: ["source", "message"],
          },
        },
      },
      required: ["issues"],
    },
  },
  required: ["statusCode", "message", "details"],
};
```

- 与 `@sunxjs/http` 的默认错误映射一致：`{ statusCode, message, details: { issues } }`。
- 声明了 Schema 但 JSON Schema 不可用时，仍然记录 400，因为运行时确实会校验。
- 用户通过 `@ApiResponse` 声明 400 时，用户定义优先；自动 400 不重复添加。
- 其他框架错误（401/403/409/500 等）不自动记录；避免给每条路由堆噪声。用户可在 `@ApiResponse` 中显式声明。

### 7.5 排序与确定性

生成结果必须字节稳定：

- 路径按 code unit 排序，不使用 `localeCompare`（不同机器的 ICU/区域设置会改变顺序）。
- 同路径下方法按 `GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS` 固定顺序。
- 顶层 `tags` 按名称 code unit 排序。
- `components/schemas` 按名称 code unit 排序。
- 响应状态码按数值升序（JS 对象的整数键天然如此，但生成时显式排序）。
- warning 去重并保持首次出现顺序。

JSON 路由返回紧凑 JSON；CLI 或外部工具可以自行格式化。ETag 基于实际发送的字节。

### 7.6 隐藏与元数据合并

- `@ApiHidden` 读取合并后的路由元数据；类级或方法级为 `true` 都隐藏。
- 隐藏路由不进入 operations，也不贡献顶层 tags。
- `@ApiDoc` 的类/方法按字段合并。
- `@ApiResponse` 的类/方法按状态码合并。
- 文档 Controller 自身同时带 `@ApiHidden()` 和 `OpenApiDocs` 标记；前者排除，后者供中间件识别。

### 7.7 警告

warning 是字符串，包含 Controller、handler 和输入源，便于定位：

```text
UsersController_find: query is declared but its validator did not provide JSON Schema; query parameters are omitted.
UsersController_find: body is declared but its validator did not provide JSON Schema; the body is documented as permissive.
Two different schemas are both named "User". The first one won. Give one of them a different .meta({ id }).
Unresolved $ref(s) in the generated document: #/components/schemas/Missing
```

规则：

- Schema 转换失败 → warning，继续生成。
- 路径/查询根不是对象 → warning，跳过该源。
- 命名组件冲突 → 保留第一个，warning。
- `$ref` 悬空 → warning。
- operationId 冲突 → 确定性后缀，warning。
- 所有 Controller 都被隐藏/列表为空 → warning，生成空 paths 文档。
- 配置错误（路径、重复路由、非法状态码）→ 抛 `OpenApiDefinitionError`，不降级。

模块内安装一个警告报告器，在 bootstrap 阶段通过内建 `LOGGER` 输出一次；`OpenApiExplorer.warnings` 始终可读。

---

## 8. Schema 处理

### 8.1 Standard JSON Schema 是唯一入口

`@sunxjs/http` 已经在 `inputJsonSchemaReport` 中完成了：

- SchemaAdapter：读取 `adapter.jsonSchema`。
- Standard Schema：调用 `schema["~standard"].jsonSchema.input({ target: "draft-2020-12" })`。
- 转换失败：省略该源。

说明：SchemaAdapter 的 `jsonSchema` 可能由验证器按其他 JSON Schema draft 生成。OpenAPI 3.1 使用 2020-12；常见关键字兼容，但生成器只做 `$schema`/`$defs`/`$ref` 层面的归一化，不承诺把任意 draft 转成 2020-12。

因此 `@sunxjs/openapi` **不需要知道 zod / Valibot / ArkType 的厂商名，也不需要动态导入任何验证器**。它只消费 `RouteInfo.jsonSchema`。这是相对 dunx 最大的成本下降：

| 方面 | dunx | Sunx |
|---|---|---|
| 转换入口 | 按 vendor 分派 | `RouteInfo.jsonSchema` |
| 依赖 | 可选 peer `zod` | 无 |
| 同步性 | 异步动态导入 | 同步 |
| 厂商覆盖 | 仅 zod | 所有提供 Standard JSON Schema 的验证器 |
| 失败处理 | warning + 宽松 Schema | warning + 宽松/省略 |

zod 4.6 的实测输出（`~standard.jsonSchema.input`）：

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$ref": "#/$defs/CreateUser",
  "$defs": {
    "CreateUser": {
      "type": "object",
      "properties": {
        "name": { "type": "string" },
        "tags": {
          "default": [],
          "type": "array",
          "items": { "$ref": "#/$defs/Tag" }
        }
      },
      "required": ["name"]
    },
    "Tag": {
      "type": "object",
      "properties": { "label": { "type": "string" } },
      "required": ["label"]
    }
  }
}
```

设计必须处理这种"根是 `$ref`，命名定义在 `$defs`"的形态。

### 8.2 `$defs`、`$ref` 与 components

对每个参与文档的 Schema（请求或响应）：

1. 去掉根级 `$schema`。
2. 若存在 `$defs` / `definitions`：
   - 递归处理每个定义；
   - 把定义提升到 `components/schemas/<name>`；
   - 将 `#/$defs/<name>`、`#/definitions/<name>` 重写为 `#/components/schemas/<name>`；
   - 从根上移除 `$defs` / `definitions`。
3. 若根是纯 `$ref`（只含 `$ref` 和已移除的 `$defs`），解析到对应定义：
   - 请求体：保留为指向组件的 `$ref`；
   - query/params/headers：解析后展开属性；
   - 响应 Schema：保留为 `$ref`。
4. 若根带有简单名称的 `$id`（例如 `"User"`，不含 URI scheme）：
   - 提升为组件并移除 `$id`；
   - 根替换为 `$ref`。
5. 循环/自引用：
   - 根内出现 `$ref: "#"` 表示"当前 Schema"，一旦被提升为组件就必须重写为该组件的 `$ref`，否则在组件内部会指向错误位置；
   - 循环 Schema 始终提升为组件，即使没有 `$id`；
   - query/params 的循环根无法展开为参数，warning 并跳过。
6. 其他外部 `$ref`（例如指向远程 URI 或未内嵌的 `$id`）不尝试解析，原样保留；生成结束后参与悬空检查，必要时 warning。
7. 组件名冲突：
   - 深度相等 → 复用同一个组件；
   - 不相等 → 保留第一个，warning。
8. 组件名必须匹配 `^[A-Za-z0-9._-]+$`。`$defs` 的键不合法时记录 warning 并生成确定性的安全名称（例如 `Component_1`），确保引用一起重写。
9. 组件名没有 `title` 时补 `title: <组件名>`。Swagger UI / Scalar 用 `title` 标注嵌套模型；没有它，`array<User>` 会显示为 `array<object>`。
10. 生成后从文档根追踪可达组件；只裁剪本生成器创建的、不可达的组件。
11. 最后执行一次悬空 `$ref` 检查；任何不指向存在的 `components/schemas` 的引用进入 warning。

body 的命名示例：

```json
{
  "requestBody": {
    "required": true,
    "content": {
      "application/json": {
        "schema": { "$ref": "#/components/schemas/CreateUser" }
      }
    }
  }
}
```

query 的命名 Schema 会被展开为多个 parameter，组件通常不会产生；如果该 Schema 是递归的，无法展开，warning 并跳过。

### 8.3 方向

- 请求侧使用 `input` 方向：带默认值的字段可选，对象不强制 `additionalProperties: false`。
- 响应侧 `@ApiResponse` 使用 `output` 方向：带默认值的字段在输出中总是存在，对象可能带 `additionalProperties: false`。
- 同一个 Schema 同时出现在请求和响应时，会得到两份可能不同的 JSON Schema。如果它们都试图使用同一个组件名，保留第一个并 warning；这是 OpenAPI 单组件模型的固有限制，文档必须说明。
- 不对响应做任何运行时校验。

### 8.4 不支持的 Schema

- 不提供 Standard JSON Schema 的验证器：请求侧记录 warning；body 用宽松 Schema；query/params 省略。
- 根不是对象的 query/params：warning，省略。
- 组合关键字（根级 `allOf` 等）：v1 不展开，warning；Schema 本身仍可用于请求体。
- 外部 `$ref`：原样保留，悬空检查 warning。
- 同一个组件名对应不同定义：保留第一个，warning。

---

## 9. Renderer 设计

### 9.1 契约

```ts
export interface PageOptions {
  /** JSON 文档地址；页面 `<noscript>` 会链接它。 */
  readonly jsonHref: string;
  /** 页面挂载路径；资产地址基于它。 */
  readonly mountedAt: string;
  /** 生成阶段的警告；内置 shell 会展示。 */
  readonly warnings: readonly string[];
}

export interface DocsRenderer {
  /** 整个 HTML 页面。文档对象已经生成，不需要再请求 JSON。 */
  page(document: OpenApiDocument, options: PageOptions): string | Promise<string>;

  /** 一个页面链接的资源。不在允许列表中的名字返回 404。 */
  asset(name: string): Response | Promise<Response>;
}
```

- 使用接口而不是抽象类：自定义 Renderer 不承担继承成本，结构化实现即可。
- 页面返回 `string` 或 `Promise<string>`：Scalar/Swagger 需要异步解析包，纯静态 Renderer 可以同步。
- 文档嵌入页面，页面不请求 `/openapi.json`。这样即使 JSON 路由有额外鉴权，页面仍能工作；也少一次往返。
- Renderer 不负责鉴权、ETag、缓存；这些属于文档 Controller / Explorer。

### 9.2 Shell、嵌入文档与转义

公共 `renderShell` 负责所有 Renderer 共同的 HTML 骨架：

```ts
export interface ShellParts {
  readonly mountId: string;
  readonly styles?: readonly string[];
  readonly scripts: readonly string[];
  readonly boot: string;
  readonly css?: string;
  readonly title?: string;
  readonly icon?: string | false;
  readonly jsonHref: string;
  readonly warnings?: readonly string[];
}

export const renderShell: (document: OpenApiDocument, parts: ShellParts) => string;
export const readDocument: (name: string) => string;
export const DOCUMENT_ELEMENT_ID = "sunx-openapi-document";
```

要求：

- 页面 `<title>` 缺省为 `${document.info.title} ${document.info.version}`；Renderer 的 `title` 可覆盖。
- 文档放入 `<script type="application/json">`，而不是内联 JS 对象。
- 使用一个 `embedJson` 等价实现转义 `<`（至少把 `</script>` 变为 `\u003c/script>`），防止自定义 CSS、描述或 Schema 关闭脚本块。
- 标题、图标 URL、链接 URL 使用 `Bun.escapeHTML`。
- 默认 package 模式下，样式和脚本是同源 `<link>` / `<script src>`，不是内联源码；CDN 模式下它们是显式配置的外部地址。除 boot 脚本外没有内联脚本。
- `<noscript>` 链接 JSON 文档。
- 警告以 `<details>` 展示，内容全部转义；警告条不含脚本。
- 不默认访问任何第三方字体或 CDN。

### 9.3 资源：`PackageAssets`

```ts
export interface AssetPackage {
  readonly name: string;
  readonly directory?: string;
  readonly files: Readonly<Record<string, string>>; // 文件名 → Content-Type
}

export class PackageAssets {
  static resolve(pkg: AssetPackage): Promise<PackageAssets>;
  static serve(pkg: AssetPackage, name: string): Promise<Response>;
  readonly version: string;
  href(mounted: string, name: string): string;
  pathOf(name: string): string;
}
```

- 用 `Bun.resolveSync(`${pkg.name}/package.json`, import.meta.dir)` 定位消费者安装的包。
- 读取包版本，用于查询参数 `?v=<version>`。
- 资产响应头：`cache-control: public, max-age=31536000, immutable` 和明确 `content-type`。
- **先检查允许列表，再解析包**：不在列表中的名字即使包不存在也直接 404，不泄露安装状态。
- 使用 `Object.hasOwn` 而不是普通查表，避免 `toString` 之类的原型键。
- 解析失败的错误消息包含具体安装命令，例如：

```text
@scalar/api-reference did not resolve from @sunxjs/openapi.
It is an optional peer dependency: bun add @scalar/api-reference
```

- 包解析缓存以包名为键，缓存 Promise；失败时移除缓存，允许安装后重试。
- 不允许目录遍历；允许列表是完整文件名（可以包含子路径），只读取列表中存在的文件。

### 9.4 资源模式：package / CDN / 自定义

```ts
export type RendererAssets =
  | "package"   // 使用消费者安装的 peer；默认
  | "cdn"       // 使用内置的固定版本 CDN 地址
  | {
      readonly scripts: readonly string[];
      readonly styles?: readonly string[];
      readonly favicon?: string;
    };
```

- `"package"`：安全、离线、同源；需要安装 peer。缺失时只有页面请求失败。
- `"cdn"`：零安装；使用包内置的**固定版本** URL，不使用 `latest`；页面会访问第三方域名，必须在文档中明确说明。
- 自定义对象：用户自己提供脚本/样式地址（可以指向自己的静态服务器或 CDN）；`asset()` 始终返回 404。
- 默认 `"package"`：生产文档不应静默依赖外部网络。
- 快速开始和本地试用可以使用 `"cdn"`，成本最低。
- `"cdn"` 与自定义地址模式下，`asset()` 对所有名字返回 404：浏览器直接从外部地址加载，不会请求本服务的资产路由。
- CDN 模式需要应用 CSP 允许对应域名；内置 Renderer 不替用户放宽 CSP。
- CDN URL 常量随 peer 版本维护；升级 peer 时同步更新，避免"文档写 5.x、页面加载 4.x"。

### 9.5 ScalarRenderer

```ts
import { ScalarRenderer } from "@sunxjs/openapi/scalar";

new ScalarRenderer({
  assets: "package",          // 或 "cdn"
  theme: "purple",
  layout: "modern",
  darkMode: true,
  hideModels: false,
  withDefaultFonts: false,    // 默认 false
});
```

- 资源包：`@scalar/api-reference` 的 standalone 构建。
  - `dist/browser/standalone.js`：`text/javascript; charset=utf-8`
  - `dist/browser/standalone.js.map`：`application/json; charset=utf-8`
- 使用 standalone，而不是 ESM 构建：ESM 构建会懒加载大量 chunk，单条资产路由无法覆盖。
- 页面：一个挂载点 + `Scalar.createApiReference("#app", { ...options, content: spec })`。
- Scalar 的 `content` 在 options 之后赋值，调用者不能把页面指向另一份文档。
- 默认关闭 `withDefaultFonts`，避免访问 `fonts.scalar.com`。
- 浅封装常用选项（主题、布局、暗色、隐藏模型/下载/测试按钮、默认展开标签、持久化认证、自定义 CSS），避免复制 Scalar 全部配置面。其余选项可通过受控的 `extra` 提供，要求 JSON 可序列化；函数型配置不在 v1 支持。
- 成本提示：自托管安装体积大（dunx 文档实测约 276 MB / 279 个包）；对体积敏感的应用建议使用 `"cdn"` 或 Swagger UI。

### 9.6 SwaggerRenderer

```ts
import { SwaggerRenderer } from "@sunxjs/openapi/swagger";

new SwaggerRenderer({
  assets: "package",          // 或 "cdn"
  docExpansion: "list",
  deepLinking: true,
  validatorUrl: null,         // 默认 null
});
```

- 资源包：`swagger-ui-dist`
  - `swagger-ui-bundle.js`
  - `swagger-ui.css`
  - `swagger-ui.css.map`（样式表引用它，避免 devtools 404）
  - `favicon-32x32.png`
- 页面：`SwaggerUIBundle({ dom_id, spec, layout: "BaseLayout", presets: [SwaggerUIBundle.presets.apis], ... })`。
- 使用 `BaseLayout`，避免加载独立的 ~1 MiB preset；BaseLayout 已足够展示文档。
- `presets` 固定为 `[SwaggerUIBundle.presets.apis]`，不允许调用者替换成尚未加载的 preset。
- **`validatorUrl` 默认 `null`**：Swagger UI 上游默认会把文档发送到 `validator.swagger.io`，这不应是框架的默认行为。
- `deepLinking` 默认 `true`，方便分享具体 operation 链接。
- 常用选项：`docExpansion`、`filter`、`displayOperationId`、`tryItOutEnabled`、`persistAuthorization`、`defaultModelsExpandDepth`、`syntaxHighlight`。
- 不提供函数型配置（`requestInterceptor`、`operationsSorter` 函数等）；需要时用自定义 Renderer。
- 成本提示：约 12 MB / 2 个包，gzip 后约 447 KiB；相比 Scalar 更适合默认自托管。

### 9.7 自定义 Renderer

自定义 Renderer 只需要两个方法和两个辅助工具：

```ts
import {
  type AssetPackage,
  type DocsRenderer,
  type OpenApiDocument,
  type PageOptions,
  PackageAssets,
  renderShell,
  readDocument,
} from "@sunxjs/openapi";

const ASSETS: AssetPackage = {
  name: "my-explorer",
  directory: "dist",
  files: { "explorer.js": "text/javascript; charset=utf-8" },
};

export class MyRenderer implements DocsRenderer {
  async page(document: OpenApiDocument, options: PageOptions): Promise<string> {
    const assets = await PackageAssets.resolve(ASSETS);
    return renderShell(document, {
      mountId: "explorer",
      jsonHref: options.jsonHref,
      warnings: options.warnings,
      scripts: [assets.href(options.mountedAt, "explorer.js")],
      boot: `${readDocument("spec")}Explorer.mount("#explorer", spec);`,
    });
  }

  asset(name: string): Promise<Response> {
    return PackageAssets.serve(ASSETS, name);
  }
}
```

- 自定义 Renderer 可以选择 CDN；框架不强制同源，但文档应提醒 CSP 与供应链风险。
- `renderShell` 不内置任何第三方脚本。
- 允许列表之外的名字必须 404。

---

## 10. 文档路由、缓存与访问控制

### 10.1 路由形状

| 路由 | 条件 | 说明 |
|---|---|---|
| `GET <jsonPath>` | 总是 | 紧凑 JSON + ETag + 304 |
| `GET <path>` | 有 renderer | HTML 页面 |
| `GET <path>/*` | 有 renderer | 页面资源；CDN 模式通常不会被浏览器请求 |

- 文档 Controller 使用 `@Controller("")`，路径就是配置的绝对路径。
- 类上同时使用 `@ApiHidden()` 和 `OpenApiDocs` 标记。
- v1 只注册 `GET` 路由；不为文档路由额外声明 `HEAD`。是否由 Bun 处理 HEAD 由 Bun 路由行为决定，文档不依赖这一点。
- 有 renderer 和没有 renderer 是两种 Controller 形态：JSON-only 不声明页面和资产路由，而不是让它们返回 404。每种形态直接构建完整类，不使用继承（Sunx 的路由发现只读取自有原型方法，类元数据也不沿继承链合并）。
- 文档路由会经过 `HttpModuleOptions.middleware` 配置的全局中间件；`openApi.controllers` 返回的条目默认不带 Controller 级中间件。需要时用户可以自行展开该条目并补 `middleware`。这是 Sunx 统一的请求链路，不绕开。
- 文档 Controller 的构造参数由 Provider 的显式 `inject` 提供，因此不依赖 `@sunxjs/transform` preload。文档 Controller 的 Provider 使用 `eager: false`，未注册为 HTTP Controller 时不会被实例化。

实现形态示意：

```ts
const buildDocsController = (config: ResolvedConfig) => {
  if (config.renderer === undefined) {
    @ApiHidden()
    @OpenApiDocs()
    @Controller("")
    class JsonOnlyController {
      constructor(private readonly explorer: OpenApiExplorer) {}

      @Get(config.jsonPath)
      json(ctx: HttpContext): Promise<Response> {
        return this.explorer.respondJson(ctx.request);
      }
    }
    return JsonOnlyController;
  }

  @ApiHidden()
  @OpenApiDocs()
  @Controller("")
  class DocsController {
    constructor(private readonly explorer: OpenApiExplorer) {}

    @Get(config.jsonPath)
    json(ctx: HttpContext): Promise<Response> {
      return this.explorer.respondJson(ctx.request);
    }

    @Get(config.path)
    page(ctx: HttpContext): Promise<Response> {
      return this.explorer.respondPage(ctx.request);
    }

    @Get(`${config.path}/*`)
    asset(ctx: HttpContext): Promise<Response> {
      return this.explorer.respondAsset(ctx.request);
    }
  }
  return DocsController;
};
```

模块中的 Provider 必须显式声明 `inject: [OpenApiExplorer]`。`respondJson` / `respondPage` / `respondAsset` 是包内部的响应构造方法（不是公共 API）：它们处理 `authorize`、ETag、404 和 HTML，路由方法只负责把请求交给它们。公共 API 仍以 6.4 节列出的 `document` / `json` / `warnings` / `etag` / `page()` / `asset()` 为准。

### 10.2 ETag 与 304

- JSON 只生成一次，使用 `Bun.CryptoHasher("sha256")` 计算强 ETag：`"sha256-<hex>"`。
- `If-None-Match` 匹配（含逗号分隔、`W/` 前缀比较）时返回 `304`，无响应体。
- 响应头：

```text
content-type: application/json; charset=utf-8
etag: "sha256-..."
cache-control: no-cache
```

- 不建议用弱 ETag：文档字节就是发送字节，强验证器更准确。
- 如果应用中间件压缩或改写响应，需要自行移除或重算 ETag；框架不在请求路径中再次处理。
- 页面响应：`content-type: text/html; charset=utf-8`，`cache-control: no-cache`。
- 页面首次生成后缓存 HTML；v1 不额外计算页面 ETag（P2 可加）。
- 资产响应：allow-list 中明确的 `content-type`，`cache-control: public, max-age=31536000, immutable`，不参与 ETag；不在列表中的名字返回 404。

### 10.3 `authorize`

```ts
export type DocsAuthorize = (
  request: Request,
) => boolean | Response | Promise<boolean | Response>;
```

- 对 JSON、页面、资产统一生效。
- `true` 放行；`Response` 原样返回（支持 302 登录跳转）；其他值（包括 `undefined`）按拒绝处理。
- 拒绝返回 404，与未知路径一致，避免泄露文档是否存在。
- 参数是原始 `Request`，不依赖任何认证模块；可以读取 Cookie / Header。
- 页面的脚本和样式请求也会带上 Cookie，因此基于 Cookie 的鉴权对页面资源有效；基于查询参数或仅基于请求头的鉴权不适用于资源请求，文档必须提示。
- 若 `authorize` 对资产请求返回 HTML 登录重定向，浏览器会把 HTML 当作脚本/样式加载，页面会坏掉。优先使用 Cookie，或对非 HTML 的资产请求返回 404。
- 默认公开。是否公开是产品决策，框架不根据环境自动禁用。

```ts
const openApi = OpenApiModule.forRoot({
  title: "Payments",
  version: "1.4.0",
  controllers,
  authorize: async (req) => {
    if (req.headers.get("x-docs-token") === Bun.env.DOCS_TOKEN) return true;
    if (req.headers.get("accept")?.includes("text/html")) {
      return new Response(null, { status: 302, headers: { location: "/sign-in" } });
    }
    return false;
  },
});
```

### 10.4 全局中间件与 CSP

- 文档路由是普通路由，全站鉴权中间件会先于 `authorize` 执行。
- 如果中间件需要放行文档路由，使用 `isOpenApiDocsRoute(ctx.route)`。
- 文档页面包含一个内联 boot 脚本；应用若设置严格 CSP，需要允许该内联脚本（hash/nonce）以及 Renderer 的脚本/样式来源。
- 内置 Renderer 不设置 CSP；不替用户猜测 `connect-src`（try-it-out 可能访问配置的服务器）。
- Scalar 的 `withDefaultFonts` 默认 `false`；Swagger 的 `validatorUrl` 默认 `null`，以减少第三方请求。

### 10.5 缺少 peer 时的行为

- `OpenApiModule.forRoot()` 不解析任何 peer。
- `/openapi.json` 始终可用。
- 首次请求页面时解析 peer：
  - 缺失 → 返回 500 HTML，包含安装命令和当前配置的 `assets` 模式；
  - JSON 路由不受影响；
  - 资源路由在缺失时返回 404（页面没有加载任何资源）。
- 这样不会因为一个 UI 依赖让整个应用无法启动。

---

## 11. 使用成本分析

### 11.1 最小接入

| 场景 | 额外代码 | 额外依赖 |
|---|---|---|
| 只要 JSON | 创建 OpenApi、追加文档 Controller、导入模块 | 无 |
| Scalar 页面（CDN） | `renderer: new ScalarRenderer({ assets: "cdn" })` | 无 |
| Scalar 页面（自托管） | 同上，`assets` 缺省 | `@scalar/api-reference`（体积大） |
| Swagger 页面（自托管） | `renderer: new SwaggerRenderer()` | `swagger-ui-dist`（约 12 MB） |
| 自定义 Renderer | 实现 `page` + `asset` | 由用户决定 |

最小接入是 3 处新增：`OpenApiModule.forRoot(...)`、`...openApi.controllers`、`openApi.module`。这是显式注册的代价，换取的是：

- 不需要容器或服务器就能生成文档；
- 不需要修改 `@sunxjs/http` 的 Controller 注册模型；
- 不引入模块图扫描；
- 可以在 CI 中直接生成 `openapi.json`。

漂移是唯一的长期风险。控制方式：

1. 只保留一份 `controllers` 常量；
2. 用 `satisfies readonly OpenApiControllerEntry[]` 让类型检查覆盖；
3. 测试中比较生成文档与 `HttpServer.routes`（可选，见 P2）；
4. 代码评审时检查 `HttpModule.forRoot({ controllers })` 是否包含文档化列表。

### 11.2 依赖成本

- 核心包不引入任何第三方运行时依赖。
- 验证器不是依赖：使用 Standard JSON Schema，不需要安装 zod。
- Renderer peer 是可选的，并且按子路径隔离：
  - 只导入 `@sunxjs/openapi` → 不加载任何 UI；
  - 只导入 `@sunxjs/openapi/scalar` → 不加载 Swagger；
  - 没有页面请求 → 不解析 peer 文件。
- CDN 模式为零安装路径，但需要网络；生产环境应优先自托管。
- 不把 Scalar 加入仓库开发依赖，避免贡献者被 276 MB 的安装拖慢；用通用资产测试覆盖。

### 11.3 运行成本

- 生成：一次，`O(路由数 × Schema 大小)`；发生在模块接线段，不在请求路径。
- `@sunxjs/http` 在路由发现时也会调用 Standard JSON Schema 转换一次；总成本是两次同步转换，无外部 I/O。
- JSON 请求：读取缓存字符串 + ETag 比较，接近零成本。
- 页面请求：首次渲染 + 解析资产；之后返回缓存 HTML。
- 资产请求：`Bun.file` 读取 + 固定响应头；immutable 缓存把大部分请求留在浏览器。
- 内存：文档对象 + 紧凑 JSON 字符串 + 页面 HTML；页面为懒生成，未访问不占用。

### 11.4 失败成本

| 故障 | 影响 | 处理 |
|---|---|---|
| 某个 Schema 无 JSON Schema | 该源缺失或宽松 | warning，继续生成 |
| 组件名冲突 | 保留第一个 | warning |
| 悬空 `$ref` | 文档中显示为空 | warning |
| 缺少 Renderer peer | 页面 500 | JSON 不受影响 |
| Renderer 页面抛错 | 页面 500 | 错误缓存清空，可重试 |
| 配置错误（路径/重复路由） | 应用无法初始化 | 立即、明确的 `OpenApiDefinitionError` |
| 文档化列表与真实列表不一致 | 文档不完整 | 唯一长期风险；用共享常量和测试控制 |

### 11.5 与其他方案对比

| 方案 | 请求 Schema 来源 | 响应 Schema | 页面依赖 | 主要成本 |
|---|---|---|---|---|
| NestJS Swagger | 额外装饰器 / CLI 插件 | 额外装饰器 | 内置/peer | 重复注解、反射、构建期插件 |
| Fastify Swagger | 路由 JSON Schema | 路由 JSON Schema | peer | Schema 必须写成 JSON Schema |
| dunx/openapi | 路由 Standard Schema | 路由 response | 可选自托管 peer | 绑定 dunx 模块扫描与 zod |
| **Sunx 设计** | **路由 Standard Schema 的 JSON 投影** | **显式 `@ApiResponse`** | **可选 package/CDN** | **显式 controllers 列表** |

Sunx 与 Fastify 的共同点是"校验用的 Schema 就是文档源"；不同点是 Sunx 接受 Standard Schema 生态，并把文档生成放在独立可选包中，核心 HTTP 不感知 OpenAPI。

---

## 12. 对 `@sunxjs/http` 的最小改动

OpenAPI 需要三处只读能力。全部是增量，不改变运行时语义。

### 12.1 新增 `describeController`

```ts
// @sunxjs/http

export interface DescribeControllerOptions {
  /** 用于诊断的模块名；不参与依赖解析。 */
  readonly moduleName?: string;
}

/**
 * 读取 Controller 的路由元数据，不实例化 Controller，不调用 handler，也不要求模块在应用图中。
 * 只接受类 token；工厂 / 符号 / 字符串 token 无法可靠读取原型。
 */
export function describeController(
  controller: InjectionToken<object>,
  options?: DescribeControllerOptions,
): readonly RouteInfo[];
```

实现要点：

```ts
export function describeController(
  controller: InjectionToken<object>,
  options: DescribeControllerOptions = {},
): readonly RouteInfo[] {
  if (typeof controller !== "function" || typeof controller.prototype !== "object") {
    throw new HttpDefinitionError(
      "describeController() requires a controller class token; " +
        `"${String(controller)}" is not a class.`,
    );
  }
  const instance = Object.create(controller.prototype) as object;
  return discoverController(instance, {
    controllerName: controller.name || "<anonymous>",
    moduleName: options.moduleName ?? "<anonymous>",
  }).map((route) => route.info);
}
```

- 复用现有 `discoverController`，确保与 `HttpServer` 完全同一套发现规则。
- `Object.create(prototype)` 不执行构造函数；类级和路由元数据仍然通过 `controller.constructor` 读取。
- 返回冻结的 `RouteInfo[]`；不暴露 handler 闭包。
- 用于 OpenAPI、测试、CLI、工具链；不是运行时请求路径。

### 12.2 `RouteInfo.status`

```ts
export interface RouteInfo {
  // ...
  /** RouteSchemas.status；缺省时 POST 201、其它 200、空值 204。 */
  readonly status?: number;
}
```

在 `discoverController` 中：

```ts
...(route.options?.status === undefined ? {} : { status: route.options.status }),
```

OpenAPI 使用它作为默认成功响应状态；没有它就只能猜 200，且无法记录 `status: 204` 的无内容响应。

### 12.3 `RouteInfo.jsonSchemaMissing`

```ts
// SchemaSource 已在本包导出的类型中存在

export interface RouteInfo {
  // ...
  /** 声明了 Schema，但验证器未提供 JSON Schema 的输入源。 */
  readonly jsonSchemaMissing?: readonly SchemaSource[];
}
```

- 区分"没有声明 Schema"与"声明了但无法转换"。
- 计算方式：对已声明的源检查 `jsonSchemaOf(...)` 是否为 `undefined`。
- OpenAPI 据此产生准确 warning；否则只能静默缺失。
- 路由发现直接使用新增的 `inputJsonSchemaReport`；不再保留未使用的 `inputJsonSchemas` 包装，避免死代码与覆盖率下降。

### 12.4 不改什么

明确不修改：

- `RouteSchemas` 不增加响应 Schema 字段（响应契约继续由 `@ApiResponse` 表达）。
- 不为 OpenAPI 增加全局前缀、版本化、`@Public`/`@Roles` 或认证元数据。
- 不改变 `HttpServer` 的启动顺序、路由表或错误映射。
- 不导出内部 `discoverController` 或 handler。
- 不把 OpenAPI 依赖引入 `@sunxjs/http`。

---

## 13. 测试策略

### 13.1 单元测试

- 路径模板：`:id`、`/*`、多通配段、根路径。
- 参数展开：params、query、headers、required、描述复制、受限 header 跳过。
- 响应：默认 200、`status: 204`、`@ApiResponse` 覆盖、400 自动记录、非法状态码。
- Schema 规范化：`$defs` 提升、根 `$ref`、`$id`、自引用、命名冲突、悬空 `$ref`、组件裁剪、title 填充。
- 方向：input/output 的 required/default 差异。
- 确定性：相同输入产生字节相同 JSON；路径/方法/标签/组件顺序固定。
- 元数据：`@ApiDoc` 类/方法按字段合并；`@ApiHidden`；`@ApiResponse` 按状态合并。
- ETag 与 `If-None-Match`：匹配、`*`、弱前缀、304 无 body。
- 配置校验：非法路径、重复路由、`jsonPath` 位于 `path` 下、空 controllers。
- `describeController`：不执行构造函数；返回 status、jsonSchema、jsonSchemaMissing；非类 token 报错。

### 13.2 集成测试

- 创建真实模块、Controller 和 `HttpModule`；追加 `openApi.controllers`；启动应用；请求 `/openapi.json` 和 `/docs`。
- 验证文档路由自身被隐藏。
- 验证全局中间件可以识别 `isOpenApiDocsRoute`。
- 验证 `authorize` 对 JSON/页面/资产统一生效，拒绝返回 404，Response 原样返回。
- 验证缺少 renderer peer 时 JSON 正常、页面 500 且消息包含安装命令。
- 验证 CDN 模式 HTML 只包含配置的 CDN URL，没有本地资产请求。
- 验证 package 模式 allow-list：允许文件 200，其他文件 404，路径穿越 404。
- 用通用 `AssetPackage` fixture 或假 `DocsRenderer` 验证 package 模式的 shell 结构；不把 Scalar 安装为开发依赖。
- Scalar CDN 模式直接验证生成的 HTML 字符串，不需要安装包。
- 验证 Swagger UI 真实包解析（若作为开发依赖安装）。
- 验证 `describeController` 与 `HttpServer.routes` 对同一 Controller 产生相同 method/path/status/jsonSchema。

### 13.3 渲染器与安全测试

- HTML 中 `</script>` 注入被转义。
- 标题、favicon、jsonHref 的 HTML 转义。
- 警告文本转义。
- Scalar `withDefaultFonts` 默认 false；Swagger `validatorUrl` 默认 null。
- package 模式不出现任何外部 `http(s)://` 资源。
- CDN 模式只出现显式配置的域名。
- 资源响应带 immutable cache-control 和正确 content-type。

### 13.4 覆盖率与脚本

- 与 `@sunxjs/http` 一致，行/函数覆盖率目标 ≥ 90%。
- 根脚本增加：

```json
{
  "workspaces": ["packages/open-api"],
  "scripts": {
    "typecheck": "... && bun check -p packages/open-api",
    "test": "... && bun --cwd packages/open-api test",
    "test:coverage": "... && bun --cwd packages/open-api test:coverage",
    "build": "... && bun build ./packages/open-api/index.ts ..."
  }
}
```

- 测试不访问网络；CDN 只做字符串断言。
- 测试不依赖 `@sunxjs/transform` preload；文档生成不执行构造函数。如果某个集成测试通过构造函数注入控制器，再单独加 preload。

---

## 14. 实施阶段

### P0：可用的文档与页面

- `@sunxjs/http`：`describeController`、`RouteInfo.status`、`RouteInfo.jsonSchemaMissing`。
- `@sunxjs/openapi`：
  - 配置与路径校验；
  - `OpenApiModule.forRoot` 返回 `{ module, controllers }`；
  - 同步 `generateDocument`；
  - 路径、参数、请求体、成功响应、400、标签、排序；
  - `@ApiDoc`、`@ApiHidden`、`@ApiResponse`（含类/方法合并、output 方向、204 校验）；
  - `OpenApiExplorer`（JSON/ETag/页面缓存）；
  - 文档 Controller（JSON，或 JSON + 页面 + 资产）；
  - Scalar / Swagger Renderer 的 package 与 CDN 模式；
  - `authorize`；`isOpenApiDocsRoute`；
  - 警告报告器；
  - 单元与集成测试。

### P1：完善

- 响应组件的命名、ref 提升与冲突诊断完善。
- 组件冲突、悬空 ref、根组合 Schema 的 warning 完善。
- 页面警告条与错误页。
- 自定义 Renderer 文档与示例。
- `danglingRefs` 或组件诊断工具导出。
- 无服务器生成示例 / 可选 CLI。
- 真实 Swagger UI 包测试；Scalar 资产 fixture 测试。

### P2：已实现

- `forRootAsync`：异步文档信息、`authorize`、安全配置与贡献者；路径/Controller/Renderer 保持静态。
- tag groups：3.1 `x-tagGroups`、3.2 Tag `parent`、重复/循环校验与未分组 warning。
- 安全方案：`securitySchemes`、文档默认 `security`、`@ApiSecurity`、scheme 引用校验。
- 外部文档贡献者：`DocumentFragment`、函数、`DocumentSource`；同步 `generateDocument` 与异步 `generateDocumentAsync`。
- YAML：无依赖块状 YAML 序列化 `toYaml`。
- CLI：`sunx-openapi`，支持 JSON/YAML、stdout、文件输出、命名导出与异步贡献者。
- `OpenApiModule.forRoot` 在存在 `contribute` 时自动切换到异步 Explorer。

### 后续可选

- `HttpServer.routes` 一致性 canary。
- 路由过滤 `include` / `exclude`。
- 响应内容类型、表单/二进制请求体。
- 页面 ETag、CSP helper、SRI。

---

## 15. 第一版验收标准

1. 只安装 `@sunxjs/openapi` 时，`/openapi.json` 可用，且不会加载 Scalar / Swagger。
2. 传入的每条非隐藏路由都出现在文档中；对同一份 controllers，method/path 与 `HttpServer.routes` 一致（测试断言）。
3. `:id`、`/*` 路径参数正确转换；query 参数按属性展开。
4. `body` / `query` / `params` 的 JSON Schema 来自路由校验声明，不要求额外注解。
5. 声明了 Schema 的路由自动带有 400 `ValidationError`，结构与 `@sunxjs/http` 默认错误体一致。
6. `RouteSchemas.status` 正确反映为成功响应状态；204 无 content。
7. `@ApiDoc` 类/方法按字段合并；`@ApiHidden` 正确排除；文档路由自身不可见。
8. `@ApiResponse` 可声明状态码、描述、Standard Schema 或 JSON Schema；使用 output 方向；非法状态码报错。
9. 无法转换的 Schema 产生 warning，不阻断启动；`OpenApiExplorer.warnings` 可读。
10. `jsonPath` 支持 ETag 和 304；JSON 字节稳定。
11. Scalar 页面在 `assets: "cdn"` 下零安装可用；在 `assets: "package"` 下从消费者安装的包提供同源资产。
12. Swagger 页面同理；`validatorUrl` 默认 null；使用 BaseLayout。
13. 资产只提供允许列表文件；不存在的文件 404；响应带 immutable 缓存头和版本查询。
14. `authorize` 对 JSON、页面、资产统一生效；拒绝 404；Response 原样发送。
15. 缺少 peer 时页面返回可操作的 500，JSON 不受影响。
16. `generateDocument` 可在无容器、无服务器、无 transform preload 的脚本中生成文档。
17. `describeController` 不执行构造函数，与 `HttpServer` 使用同一套发现规则。
18. 路径/重复路由配置错误在 `forRoot` 阶段抛出 `OpenApiDefinitionError`。
19. 输出确定性：相同输入在不同机器上字节一致。
20. typecheck、test、test:coverage、build 全部通过；覆盖率 ≥ 90%。

---

## 16. 关键决策与 dunx 对比

| 决策 | dunx | Sunx 设计 |
|---|---|---|
| 路由来源 | 模块图扫描 | 显式 `controllers`，与 `HttpModule` 共享 |
| 生成时机 | 异步工厂，容器创建期 | 同步 `forRoot`，无容器 |
| Schema 转换 | zod 专用 + 动态加载 | Standard JSON Schema，厂商无关 |
| 依赖 | zod 可选 peer | 无 schema 转换依赖 |
| 响应 Schema | `RouteOptions.response` + 运行时类型约束 | 文档专用 `@ApiResponse`，不参与运行时 |
| 安全信息 | `@Public` / `@Roles` 推断 | 不推断；`authorize` 控制访问 |
| 文档路由注册 | 模块内部自动挂载 | 显式追加 `openApi.controllers` |
| 挂载路径 | `forRoot` 配置 + path thunk | `forRoot` 配置，静态装饰器 |
| Renderer 资源 | 仅自托管 | package 默认 + CDN 显式 + 自定义 |
| 页面文档 | 嵌入 | 嵌入 |
| 文档路由隐藏 | `@ApiHidden` | 相同 |
| 资产缓存 | immutable + 版本查询 | 相同 |
| ETag | 有 | 有（JSON） |
| 警告 | 有 | 有 |
| 版本化 | 支持 | 不支持（Sunx 无路由版本化） |
| 异步配置 | `forRootAsync` + path thunk | `forRootAsync`；路径/Controller/Renderer 静态 |
| 贡献者片段 | 支持，可异步 | 支持 fragment/函数/DocumentSource，同步与异步入口 |
| tag groups | 支持 3.1/3.2 | 支持 3.1 `x-tagGroups` / 3.2 `parent` |
| OpenAPI 3.2 | 支持 | 支持 |
| 安全方案 | `@Public` / `@Roles` 推断 | 显式 `securitySchemes` + `@ApiSecurity` |
| YAML | CLI 输出 JSON | `toYaml` + CLI `--format yaml` |
| RawJs | 支持 | 不支持 |
| CLI | 根模块扫描自动发现 | 入口显式导出 controllers 配置 |

---

## 17. 风险与开放问题

1. **Controller 列表漂移**
   这是显式注册的最大风险。缓解：共享常量、类型约束、测试对比、代码评审。P2 可加入 `HttpServer.routes` canary。

2. **Scalar 自托管体积**
   对 CI 和部署体积有实际影响。缓解：CDN 模式；Swagger UI 作为更轻的自托管选择；不把 Scalar 加入核心开发依赖。

3. **CDN 供应链与隐私**
   CDN 模式是零安装路径，但会让浏览器访问第三方。缓解：默认 package；CDN 明确 opt-in；固定版本 URL；文档说明 CSP 与 SRI（SRI 可 P2 支持）。

4. **响应体默认不记录**
   对于习惯"文档应有响应模型"的用户，这看起来像缺失。理由：Sunx 没有可用的响应运行时 Schema，猜测比缺失更糟。`@ApiResponse` 提供了低成本补充。

5. **安全方案只显式声明**
   `securitySchemes` 与 `@ApiSecurity` 已支持，但不会从认证实现或路由元数据自动推断。`authorize` 只保护文档自身，不描述业务 API 的安全要求。

6. **OpenAPI 3.1 与 Swagger UI**
   Swagger UI 对 3.1 的支持仍在演进；复杂 JSON Schema 关键字可能显示不完整。Scalar 对 3.1 支持更好。文档应说明这一差异。

7. **组合 Schema 的 query/params**
   根级 `allOf` 等无法展开为参数；v1 选择 warning 跳过，而不是生成错误参数。

8. **中间件与 CSP**
   文档页面可能被全站中间件阻断，或受 CSP 限制。`isOpenApiDocsRoute` 和 CSP 文档是必要的缓解；不自动绕过中间件。

9. **文档路由重复注册**
   同一应用多次调用 `OpenApiModule.forRoot` 会产生重复的文档路由。第一版明确"一个应用一个 OpenAPI 模块"，由 `HttpServer` 的路由冲突检查兜底。

10. **`status` 与实际返回不一致**
    `RouteInfo.status` 来自 `RouteSchemas.status`，不是 handler 返回值推断。返回 `null` 且未声明 `status: 204` 的路由会被文档记录为 200。必须在文档中说明，推荐"有固定无内容响应就声明 status"。

11. **Standard JSON Schema 覆盖度**
    并非所有验证器都实现 `~standard.jsonSchema`。无法转换的源会产生 warning；这是诚实的降级，不是静默错误。

---

## 18. AI Agent 实施约束

实现时必须遵守：

1. 先阅读 `@sunxjs/core` 与 `@sunxjs/http` 的实际 API，不假设不存在的模块扫描、全局模块、路由版本化或认证元数据。
2. 只按本文档约定的三处增量修改 `@sunxjs/http`；不得顺手重构 HTTP 包。
3. 不引入第二套 DI、元数据、路由发现或生命周期系统；文档元数据使用 `createMetadataKey` + `SetMetadata`。
4. `OpenApiModule` 只消费显式 `controllers`，不扫描 `MODULES` 或模块图。
5. 文档生成必须同步、纯函数式；不得在生成中执行 Controller 构造函数、handler 或任何 I/O。
6. 请求路径中不得做 Schema 转换；JSON 和页面必须缓存。
7. 顶层 `@sunxjs/openapi` 不得导入 Renderer 子路径或 peer 包；peer 只在页面/资产请求时解析。
8. 默认不得访问 CDN；CDN 必须由用户显式选择。
9. 不得使用 `eval`、`Function` 或任意字符串代码；不实现 `RawJs`。
10. 不得在 HTML 中直接拼接未转义的标题、URL、Schema、warning 或自定义 CSS；至少转义 `<` 和 HTML 文本。
11. 资产必须走 allow-list；不得按请求路径直接拼磁盘路径。
12. 无法转换的 Schema 不得导致启动失败；配置错误必须明确失败。
13. 输出必须确定性：路径、方法、标签、组件、响应状态码均固定排序。
14. 不描述 WebSocket；SSE 按 `text/event-stream` 记录。
15. 不伪造响应体；安全方案只能显式声明，不自动推断。响应内容只在 `@ApiResponse` 中记录。
16. 不宣称文档是运行时校验；响应 Schema 仅用于文档。
17. 所有公共 API、配置、错误语义必须有类型、示例和测试。
18. 每个阶段先补测试，再实现；完成后运行 typecheck、test、test:coverage、build。
19. 验证 Bun 1.4.4 的能力；不要在核心实现中依赖 Node 专用 API。
20. 如果现有代码与本文档不一致，先列出差异并提出最小调整，不得擅自大规模改造 Core/HTTP。

---

## 19. P2 实现补充

### 19.1 新增配置

`DocumentInfo` 新增：

```ts
interface DocumentInfo {
  // ...
  readonly specVersion?: "3.1.0" | "3.2.0";
  readonly tagGroups?: readonly TagGroup[];
  readonly security?: readonly SecurityRequirement[];
  readonly securitySchemes?: Readonly<Record<string, SecuritySchemeObject>>;
  readonly contribute?: readonly DocumentContributor[];
}
```

`OpenApiModule.forRootAsync`：

```ts
OpenApiModule.forRootAsync({
  controllers,                 // 静态
  path, jsonPath, renderer,    // 静态
  imports, inject,             // 依赖可见性
  useFactory: async (deps) => ({
    title, version, description, servers,
    specVersion, tagGroups, security, securitySchemes,
    authorize, contribute,
  }),
});
```

- 文档在 init 阶段生成；静态路径/Controller/Renderer 让文档 Controller 仍能在类定义时写入路由。
- 工厂依赖模块必须导出对应 Token；`inject` 数量在接线期校验。
- `forRoot` 含 `contribute` 时也使用异步 Explorer；无贡献者时仍同步生成。

### 19.2 生成语义

- **Tag groups**：
  - 3.1：`x-tagGroups`；group description 丢弃；存在 groups 时未分组 tag 产生 warning。
  - 3.2：每个 tag 输出 `parent`；group 名本身是 tag，group description 写在该 tag 上。
  - 同一 tag 属于两个 group、重复 group 名、3.2 group 环均在配置阶段失败。
- **安全方案**：
  - 文档默认 `security` 与 `@ApiSecurity` 均输出到 operation/document。
  - `@ApiSecurity()` 输出 `security: []`；方法级覆盖类级；不写继承默认。
  - 最终 scheme 集合包含配置与外部贡献；引用未知 scheme 时生成失败。
  - 支持 `http` / `apiKey` / `oauth2` / `openIdConnect` / `mutualTLS`；对 apiKey、http、oauth2、openIdConnect 的必要字段做启动期校验。
- **外部贡献者**：
  - `DocumentFragment` 支持 `paths`、`schemas`、`tags`、`securitySchemes`。
  - 支持同步/异步函数与 `DocumentSource`；同步 `generateDocument` 遇 Promise 抛出可操作错误，异步入口为 `generateDocumentAsync`。
  - 已生成的 path/schema/scheme 优先；冲突进入 warning。
  - 贡献的 schema 不参与裁剪；生成的 schema 只按最终文档可达性裁剪。
  - 贡献 path 必须以 `/` 开头；最终 paths/方法/组件/securitySchemes 全部重新排序。
- **YAML**：
  - `toYaml()` 输出块状 YAML 1.2，只覆盖 JSON 兼容值；不引入第三方依赖。
  - 字符串按需 JSON 双引号转义；数字/日期/布尔样字符串与数字键会被引用，避免类型漂移。
  - 测试使用 `Bun.YAML.parse()` 做 round-trip。
- **CLI**：
  - `sunx-openapi <entry>`；入口导出 `openapi`、`default` 或 `--export` 指定项。
  - 配置包含 `controllers`；不创建容器/服务器。
  - `--format json|yaml`、`--yaml`/`--json`、`--out`、`--stdout`、`--export`。
  - 默认根据 `--out` 扩展名推断格式；异步贡献者在 CLI 中通过 `generateDocumentAsync` 等待。
  - package.json 提供 `bin.sunx-openapi`，根构建包含 `src/cli.ts`。

### 19.3 仍不实现

- 路由版本化与多版本文档；Sunx HTTP 没有版本路由模型。
- 动态挂载路径（`forRootAsync` 的路径仍静态）。
- WebSocket/Gateway 文档。
- 自动安全方案推断。
- OpenAPI 3.0、Swagger UI 函数型 `RawJs`。
- 页面 ETag、CSP helper、SRI、路由 include/exclude。
- 内置认证实现；安全方案仅描述，不执行认证。

### 19.4 验证

- 新增 `async.test.ts`、`spec.test.ts`、`contributors.test.ts`、`yaml.test.ts`、`cli.test.ts`。
- `@sunxjs/openapi` 测试数 75，覆盖率约 98.8%（functions / lines）。
- 根 `typecheck`、`test`、`test:coverage`、`build` 全部通过。

---

## 20. 参考资料

- dunx/openapi 源码：`d:/workspace/web/dunx/packages/openapi`
- dunx/openapi 指南：`d:/workspace/web/dunx/docs/guide/10-openapi.md`
- Sunx HTTP：`d:/workspace/web/sunx/packages/http`
- Sunx Core：`d:/workspace/web/sunx/packages/core`
- Sunx 设计文档：`design/core.md`、`design/schedule.md`
- OpenAPI Specification 3.1.0 / 3.2.0
- Standard Schema v1 与 Standard JSON Schema
- Scalar API Reference standalone build
- Swagger UI configuration reference
- Bun 文档：`Bun.resolveSync`、`Bun.file`、`Bun.escapeHTML`、`Bun.serve` 路由、`Bun.YAML.parse`
