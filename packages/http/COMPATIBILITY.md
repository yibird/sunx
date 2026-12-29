# @sunxjs/http 兼容性说明

**状态：pre-1.0。当前不承诺 semver。** 本文定义 HTTP 集成包的公共契约、运行语义与明确不包含的能力。

隐式不变量、有限域穷举、属性测试与反例处理协议见 [INVARIANTS.md](./INVARIANTS.md)。

## 公共入口

只有包根入口 `packages/http/index.ts` 是公共 API。`src/` 下的 `RequestContext`、`RequestTracker`、`discoverController`、`discoverGateway`、`composeMiddleware`、`normalizeResult` 等均属于内部实现，深路径导入不受兼容性保护。

当前公共运行时导出由 `test/public-api.test.ts` 固定；新增、删除或重命名导出必须同步更新该测试和本文档。公共类型（`HttpApp`、`ListeningHttpServer`、`HttpFactory`、`HttpFactoryOptions`、`ShutdownHooksOptions`、`ErrorFilter`、`ErrorFilterClass`、`ErrorFilterOptions`、`RouteContext`、`HttpHandler`、`HttpContext`、`HttpMiddleware`、`HttpMiddlewareFn`、`HttpMiddlewareMetadata`、`StateKey`、`InjectRequestOptions`、`MultipartLimits`、`TrustedProxiesOption`、`CookieOptions`、`CookieSecret`、`ControllerFilterRule`、`ControllerIncludeRule`、`ControllerExcludeRule`、`RouteSchemas`、`RouteParams`、`RouteInfo`、`HttpModuleOptions`、`HttpModuleAsyncOptions`、`ControllerInput`、`GatewayInput`、`MiddlewareInput`、`HttpServerState`、`HttpStatus`、`HttpValidationError`、`HttpSchema`、`SchemaAdapter`、`SseEvent`、`SocketContext`、`UpgradeDecision` 等）适用同一套人工兼容性策略。

## 启动应用

- 主入口：`await HttpFactory.create(root, options)` 完成 Core `init()` 但不监听，返回 `HttpApp`。
- `HttpApp.listen(port?)` 启动并返回 `ListeningHttpServer`（`HttpServer` + `app` + 幂等 `close()`）；重复调用时不传端口或传实际监听端口会返回同一实例。仅当首次启动请求端口为 `0` 时，重复传 `0` 才复用系统分配的端口；指定不同端口会抛出 `HttpDefinitionError`，不会重新绑定。端口优先级：`listen(port)` > `HttpFactory` 的 `port` > `HttpModule` 的 `server.port`。
- `HttpApp` 本身是 Core `Application`，额外提供 `server`、`use(...)`、`inject(...)`、`publish(...)`、`enableShutdownHooks()`、`drain()`、`[Symbol.asyncDispose]()` 与幂等的 `close()`（先 stop 再 close）。
- `shutdownHooks: true` 在 create 时立即安装 SIGINT/SIGTERM；`enableShutdownHooks({ signals, onAfterClose })` 或直接传入 `signals` 数组可自定义信号与关闭后收尾钩子。`close()` 会移除监听器并执行一次 `onAfterClose`。
- `app.inject(input)` / `server.fetch(input)` 支持零端口内存请求分发，未监听时懒编译路由并复用完整路由匹配、中间件、校验与 `ErrorFilter` 管线。
- Root 必须导入 `HttpModule.forRoot()` / `forRootAsync()`；create/listen 失败时会关闭应用再抛出原始错误。`HttpFactory.create()` 是 `@sunxjs/http` 的唯一标准启动入口。
- `HttpModule.forRoot({ server: { reusePort }, logRoutes? })` 支持布尔值 `reusePort` 透传给 `Bun.serve`；启动监听后默认打印每条已注册的 HTTP / SSE / WebSocket 路由（`logRoutes: true`，可在 `HttpModuleOptions.logRoutes` 或 `HttpFactoryOptions.logRoutes` 中设为 `false` 关闭）以及包含 `"Sunx"` 框架名的监听日志（`event: "http.server.listening"`）。`HttpFactory.create()` 在非测试环境且未配置自定义 Logger 时默认启用带 `[Sunx]` 前缀的控制台 Logger（传 `logger: false` 可关闭）。
- 仍支持手动 `createApp` + `init/start/close`，用于需要完全自定义生命周期控制的场景。

## 模块接入

- HTTP 以普通 Core Module 接入：`HttpModule.forRoot()` / `forRootAsync()` 返回 `DynamicModule`，Provider 是 `HttpServer`，在 `onApplicationReady` 开始监听、`onApplicationShutdown` 停止。`forRootAsync()` 在调用期即校验 `options`、`useFactory`、`imports` 与 `inject`。
- **默认自动发现**：未声明 `controllers`、`gateways` 或 `modules` 时，扫描应用图中所有带 `@Controller` / `@WebSocket` 的 class Provider 并自动注册。
- `prefix` 为所有已发现的 HTTP 路由自动拼接归一化全局前缀（如 `"/api/v1"`）。
- `modules: [module]` 把扫描范围限制在列出的模块；声明 `controllers` 或 `gateways` 后进入精确模式，不再自动扫描。
- `controllers`、`gateways` 可以直接传 token 或完整条目；`middleware` 支持 DI token、完整条目、直接的 `HttpMiddleware` 实例对象及纯函数 `(ctx, next) => Response`；条目 `module` 可省略，由唯一 class Provider 声明推断。工厂/`useValue`/alias 或多模块 class 声明冲突时必须显式提供 `module`。
- `@Middleware(...)` 可同时装饰 `@Controller` 类与路由方法，不关闭自动发现，按「全局 → Controller → 方法」顺序执行；`app.use(...)` / `server.use(...)` 在路由编译前追加全局中间件。
- 目标模块必须出现在应用依赖图中（根模块直接/间接导入，或写进 `HttpModuleOptions.imports`）。
- Controller/Gateway 实例通过 `MODULES.module(definition).resolve(...)` 解析，因此必须由该模块提供，**不要求**导出给其他模块；业务代码不应把 `MODULES` 当 Service Locator 使用。
- Controller 支持类装饰器 `@Controller` 与函数式 `defineController` 两种写法，且必须至少声明一条路由；Gateway 必须使用 `@WebSocket` 并至少声明一个事件处理器。缺失、重复或路径冲突属于启动期 `HttpDefinitionError`。

## TypeScript 调用约束（pre-1.0 迁移）

- `HttpMiddleware` / `HttpMiddlewareFn` 默认使用普通模式，`next()` 返回 `Promise<Response>`。`sync: true` 使用 `<true>`，动态标记使用 `<boolean>`，两者都要处理 `Response | Promise<Response>`，可直接返回 `next()` 或 `await next()`。混合模式的对象数组使用 `readonly RegisteredMiddleware[]`，包含函数或 DI 条目的注册列表使用 `readonly MiddlewareInput[]`。严格模式下回调不能要求未检查的必填 Context 扩展。
- 用 `defineRouteSchemas(...)` 或 `satisfies RouteSchemas` 保留具体 Schema。宽化为 `RouteSchemas` 后可能需要收窄；条件配置的源包含未校验的原始类型，条件 body 可缺席。已声明的 Schema 成功输出 `undefined` 时，顶层和 `valid` 都保留该值；原始值请读 `rawParams` / `searchParams` / `requestHeaders`。
- 路由注册拒绝未知选项和冲突路径；函数式 `metadata` 字面量逐项按 `MetadataKey<T>` 校验。提取元组时保留具体键和值，避免提前宽化为 `MetadataEntry[]`。
- `StateKey<T>` 为不变品牌类型，阻止通过 `ctx.set<unknown>(typedKey, ...)` 显式宽化绕过值类型校验；`ctx.state`（`ContextStateMap`）对 `StateKey<T>` 强类型校验 `get`/`set`，同时保留普通未品牌 `symbol` 键的自由访问。
- `defineController` 的 `setup` 回调在编译期与运行期均拒绝 `async` 函数及返回 `PromiseLike` 的回调（异步逻辑应写在具体路由处理器内）；`HttpFactory.create()` 直接传入模块对象字面量时同样执行 Core 的 `CheckedModuleInput` 编译期校验。
- 普通路由同步与异步返回值均需满足 `RouteResult`。如需返回布尔值或数字本身，请用 `ctx.json(value)`。路由显式指定 `responseMode: "validate"` 时，按有效状态码对应的 Standard Schema **输入** 类型检查普通返回值；转换后的输出交给运行时序列化。没有类型化输入的 Adapter、未映射状态、仅模块级配置和 `strip` / `none` 不增加此限制。显式 `Response`、SSE 和无正文状态保留原有处理。

## 路由与请求

- `@Controller(prefix)` 会补前导 `/`、去掉尾部 `/`；方法路径与前缀合并后折叠重复 `/`、去掉尾部 `/`（根路径保持 `/`）。`@Controller` 与 `defineController` 均支持 `includes` 与 `excludes`（规则仅支持处理器方法名或以 `/` 开头的相对子路径；两者均为空或 `[]` 时不处理，同时非空时遵循 `tsconfig.json` 模式：先按 `includes` 圈定候选路由，再按 `excludes` 从中剔除）。请求路径不折叠斜杠，也不剥离尾部斜杠。`inject()` 和 TCP 共用 HTTP 匹配器，优先显式方法，`HEAD` 未命中时回退 `GET` 并省略响应体。WebSocket 升级仍由 Bun 处理。
- 路由元数据由 `createMetadataKey` / `SetMetadata` 写入；方法级键覆盖类级键，可通过 `ctx.route.metadata` 读取。`ctx.route` 在启动期冻结。
- 默认成功状态：POST 201，其它 200；`RouteSchemas.status` 可覆盖。`null`/`undefined` 为 204（显式 `status` 时使用该值）。`responseHeaders` 只作用于非 `Response` 结果。
- 返回值：显式 `Response` 原样透传；`SseStream` 转为 SSE 响应；字符串为 `text/plain`；对象为 JSON。框架序列化普通结果时，`204`、`205`、`304` 保留状态和自定义响应头，不生成正文，也不执行响应 Schema。
- `defineController(optionsOrPrefix, (r, ...deps) => { ... })` 以函数式构建 Controller（支持无依赖简写与 `inject` 依赖推导、`middleware`、`includes`、`excludes`、`metadata`、`decorators` 与 `r.sse`），返回值可直接放入模块 `providers` 并写入与 `@Controller` 完全一致的路由元数据。

## 输入校验

- 路由声明直接作为 `@Get`/`@Post`/... 的第二个参数（或单参数 `{ path, ... }`）：`{ path?, params?, query?, headers?, body?, response?, responseMode?, status?, responseHeaders?, timeout?, preserveRawBody?, limits? }`。输入/输出源可以是 Standard Schema v1 兼容 schema，或 `createSchemaAdapter` 创建的 Adapter；装饰器执行时拒绝其他对象，并给出迁移错误提示。
- `response` 支持单 `HttpSchema`（作用于当前路由默认或显式指定的可带正文状态）或状态码映射表 `{ 200: SchemaA, 201: SchemaB }`。运行期策略由 `HttpModuleOptions.responseMode`（全局默认 `"strip"`）与 `RouteSchemas.responseMode`（单路由覆盖）共同控制：`"strip"` 按提取的 JSON Schema 预编译单趟白名单序列化器，自动剥离未声明敏感字段并直出 JSON；`"validate"` 先执行完整运行期响应校验（失败抛 `500` 且 `expose: false`），再按白名单序列化；`"none"` 仅用于 OpenAPI 生成，运行期零介入。
- 函数式控制器合并字面量前缀（字符串或 `path`/`prefix` 选项）与子路由的参数和通配符，链式注册保留前缀，静态尾段不会额外开放任意键。动态 `string` 保留索引，显式 `params` Schema 优先。只有 `middleware` 等元数据的路由选项不会使路径类型退化。
- 单条路由显式设置 `responseMode: "validate"` 时，普通同步或异步返回值按 Standard Schema 转换前的输入类型检查。对状态映射，先选显式 `status`，省略或明确为 `undefined` 时 POST 选 201，其余方法选 200；不会把文档中所有状态的返回结构合并成联合类型。独立处理器可用 `HttpHandler<S, Path, "POST">` 指定默认方法以检查 201；第三个类型参数可省略，原有 `HttpHandler<S, Path>` 不会猜测注册方法，仍可从 `S.status` 选择映射。方法类型不会更改实际注册方式。
- 启动时检查整张响应映射的声明格式，保留完整 `RouteInfo.response` 供 OpenAPI 使用。普通返回值只为路由的显式或默认状态准备运行时序列化与校验，不调用其他状态的输出转换器。不能依赖转换器的执行次数来实现业务副作用。`strip` 命中可投影的 Schema 时，其他状态上缺少 JSON Schema 的 Adapter 不再触发校验路径：显式 200 返回 `null` 或 `undefined` 时正文为空，与单 Schema 一致，不再分别产生 JSON `null` 或 500。
- 状态映射未命中、无法静态确定状态或映射项、仅全局设置模式、`strip`/`none`、输入不可推导的适配器不因此收窄。显式 `Response` 和无正文语义不变：省略状态时 `null`/`undefined` 可转为 204；显式指定 200 等带正文状态时，空值也必须符合对应 Schema 输入。这是类型层面的收紧，不是新增运行期校验。
- 框架不包含验证器，也不依赖任何验证器包。Zod、Valibot、ArkType 等通过 Standard Schema 自动接入；用户自行安装。
- 校验结果是处理器参数的顶层字段：`RouteContext<S, Path>` 的条件字段 `params` / `query` / `headers` / `body`。未声明的源保持原始形式（`params` 来自路径模板、`query` 是 `URLSearchParams`、`headers` 是 `Headers`、没有 `body`）；原始请求通过 `RouteContext.req` 读取。默认直接消费请求体，需保留原始体时启用 `preserveRawBody: true`；multipart 上传可通过 `limits` 约束 `maxFileSize` / `maxFiles` / `allowedMimeTypes`（超限返回 413/415）。中间件接收 `HttpContext`，始终看到校验前的原始值。
- query 转普通对象：单值字符串、重复键数组；headers 键小写。未声明的输入源不读取、不解析。
- 校验发生在中间件之后、处理器之前。失败返回 `400 HttpValidationError`，默认响应 `details.issues` 包含 `{ source, path?, message }`。Adapter 的业务校验失败必须返回 issues，不应抛错。
- JSON Schema 是可选元数据：Adapter 的 `jsonSchema` 或 Standard Schema `~standard.jsonSchema` 会进入 `RouteInfo.jsonSchema`；转换失败只省略元数据。纯 JSON Schema 对象不会被自动执行。
- TypeBox 通过 `@sunxjs/http/typebox` 子路径提供适配器；`@sinclair/typebox` 是可选 peer dependency，只有使用该子路径时才需要安装。

## 请求超时

- `HttpModuleOptions.timeout`：全局接口超时，**单位毫秒**，未配置时默认 `0`（无超时）。
- `@Controller(..., { timeout })` / `defineController({ timeout }, ...)`：控制器级超时，作用于该控制器下所有路由；优先级高于全局超时。
- `RouteSchemas.timeout`：按路由覆盖控制器/全局超时；`0` 表示该路由不超时（优先级：路由 > 控制器 > 全局 > 无超时）。
- 超时返回 `504 { statusCode: 504, message: "Request timed out" }`，同时中止 `input.signal` / `ctx.signal`。SSE 路由与 WebSocket 连接不受请求超时影响。
- 负数或非有限值在装饰器执行时抛 `HttpDefinitionError`。超时后处理器可能继续运行，但其响应会被丢弃；需要协作取消的处理器应监听 `input.signal`。
- 实现上 `<1000ms` 使用精确 `setTimeout`，`>= 1000ms` 复用 250ms 共享超时轮（按 tick 分桶，deadline 不会被提前触发）；两条路径的 504 行为与取消语义一致，超时轮为空闲时会释放其定时器。

## 优雅关闭

- `app.stop()` 触发 HTTP drain：状态进入 `draining`，新请求默认收到 `503`（`connection: close`、`retry-after: 1`），满足 `shutdown.allowDuringDrain(request) === true` 或全局中间件 `drainExemptPaths`（如 `@sunxjs/http-health` 的 liveness 路径）的请求仍放行；在途请求继续完成，随后关闭 Bun 服务器、SSE 流和 WebSocket。
- `shutdown.drainDelay`（毫秒）默认 `0`，用于 readiness/LB 把实例摘流后再停止监听；`shutdown.timeout`（毫秒）默认 `10000`，是本层等待在途请求/连接的上限。
- 超时以 `HttpShutdownTimeoutError` 报告，强制关闭剩余连接并中止 `ctx.signal`；`app.stop()` 汇总为 `AggregateError`。Core `ApplicationOptions.closeTimeout` 是外层总时限，两者关系为：HTTP 内层先尽力收敛，Core 外层兜底。
- 服务器 `state` 依次为 `idle → starting → listening → draining → stopped`；`url` / `port` 在停止后清空。`HttpServer` 与 `HttpApp` 均实现 `[Symbol.asyncDispose]()`。

## 错误处理

- `HttpStatus` 导出 IANA HTTP 状态码注册表中的标准代码（名称大写，如 `HttpStatus.NOT_FOUND`），类型为只读对象；413/422 保留 `PAYLOAD_TOO_LARGE` / `UNPROCESSABLE_ENTITY` 别名。`HttpStatusText` 提供标准 reason phrase；`HttpError` 省略 message 时使用该表，未注册状态仍回退到通用文本。
- `HttpError(status, message?, options?)` 只接受 400–599 的整数状态；`details` 合并进响应，`headers` 合并进响应头，`expose: false` 时响应只返回标准状态文本。另提供 `BadRequestError`、`UnauthorizedError`、`ForbiddenError`、`NotFoundError`、`ConflictError`、`UnprocessableEntityError`、`TooManyRequestsError`、`InternalServerError`（默认 `expose: false`）、`ServiceUnavailableError` 快捷子类。
- `ErrorFilter` 是唯一的错误扩展点：继承它并重写 `handleError(error, ctx)`；默认实现输出 `{ statusCode, message, details? }`（传 `{ includeCode: true }` 且 `HttpError` 显式设置了 `code` 时附加 `code`），抛出 `Response` 直接透传，未知错误记录日志后返回通用 500，可通过 `super.handleError(error, ctx)` 复用。
- `ErrorFilter` 在中间件链最内层终端内执行，保证错误日志携带外层追踪上下文且错误响应保留外层中间件响应头；外层仍保留安全兜底捕获中间件自身抛错。未匹配请求（404 / `OPTIONS` 预检）在存在全局中间件或自定义 `onError` 时走同一全局中间件与 `ErrorFilter` 管线。
- `HttpModuleOptions.onError` 只接受继承 `ErrorFilter` 的类，不提供对象 mapper。类必须注册为唯一 class Provider，HttpServer 在启动期从容器解析，因此支持注入 Logger/Config 等依赖；未注册或多模块声明会导致启动失败。
- 过滤器自身抛错时回退到通用 500，不会影响连接。`HttpError.headers` 保留原始 Bun 输入；`error.toHeaders()` 每次返回独立可写的 Web `Headers`，无输入则返回空集合。
- `HttpModuleOptions.onSettled(event: HttpSettledEvent)` 是可选的只读观察点。每次 HTTP 分发最多通知一次，取最终响应与客户端提前中止两者中先发生的结果。`method` 为请求方法，`path` 不含查询串，`route` 是命中模板或 `undefined`，`requestId` 取响应 `X-Request-Id`。无响应时 `status` 为 `null`，`aborted` 表示请求信号已取消；框架超时以实际映射后的状态为准。`durationMs` 从进入分派执行到该结果，不包含网络传输、流尾或后续资源清理。适用于注入、原生及回退 HTTP，非 WebSocket 升级。事件冻结，不等待观察者返回的 Promise。
- 中间件与处理器抛出的错误走同一映射；已写入的 Cookie 会合并进成功、错误与 504 响应。

## Cookie 与内置 Session

- `ctx.cookies` 懒解析请求 `Cookie`（提供 `get`、`getAll`、`has`、`entries`），`set`/`setSigned`/`delete` 延迟到最终响应合并为多条 `Set-Cookie`。`CookieJar.apply(response)` 无待写项时原样返回；有待写项且响应头可写时原地追加并返回同一个 `Response`。响应头不可写时复制头部，用原响应的状态、`statusText` 和正文构造新响应。调用方应使用返回值，避免跨请求复用可写的响应实例。
- `setSigned(name, value, secret, options?)` / `getSigned(name, secret)` 使用 HMAC-SHA256 对 `${name}=${value}` 签名并用 `timingSafeEqual` 恒定时间验签；base64url 摘要只接受规范编码（末字符未使用位必须为 0），拒绝同一摘要的非规范变体；`secret` 支持密钥数组（第 1 个签名、全部参与验签）以支持零停机密钥轮换。
- 会拒绝浏览器必然丢弃或危险的属性组合：`__Secure-` 必须 `secure`；`__Host-` 必须 `secure`、`path: "/"` 且无 `domain`；`sameSite: "none"` 必须 `secure`。违规写入抛 `HttpDefinitionError`。
- `ctx.session`（及泛型辅助函数 `getSession<T>(ctx)`）与 `CookieJar` 同为 `@sunxjs/http` 核心内置能力（非外部中间件）：默认采用惰性有界 `MemorySessionStore`，未访问 `ctx.session` 的请求零分配、零管线开销；可通过 `HttpModuleOptions.session`（`boolean | SessionOptions`）配置签名 `secret`、自定义同步/异步 `SessionStore`、`rolling`、`saveUninitialized`、`cookie` 与 `skip`，支持 `regenerate()`、`destroy()`、Flash 消息以及异常响应自动提交。

## SSE

- `SseStream` 使用标准 `text/event-stream` 帧；`id` / `event` / `retry` / 多行 `data` 均有固定格式；构造时发送一条初始注释，空心跳帧复用常量 `Uint8Array`。
- `heartbeat` 默认 `15000`，`0` 关闭；`close()` 幂等并中止 `signal`；`onClose` 在关闭时同步回调，已关闭时通过微任务回调。
- `SseStream.from(iterable)` 使用单槽位取消机制避免长连接 `Promise.race` 泄漏，在迭代结束、关闭或抛错时可靠清理；`@Sse` 处理器可返回 `SseStream`、`AsyncIterable` 或 `Response`。SSE 请求作用域延迟到流关闭时释放。

## WebSocket 端点

- `@WebSocket(path)` + `@OnUpgrade` / `@OnOpen` / `@OnMessage` / `@OnClose` / `@OnPing` / `@OnPong`；同一种事件只能声明一次。`Gateway` 保留为 `@WebSocket` 的弃用别名。
- `OnUpgrade` 返回 `true`/`undefined` 继续升级，返回 `{ allow: true, data }` 将只读数据透传至 `SocketContext.data`，返回 `Response` 直接响应，返回 `false`/`{ allow: false }` 得到 403；抛错得到 500。
- `HttpServer.publish()` / `HttpApp.publish()` 透传底层 Bun topic 广播。
- 每个连接拥有独立的 `data`、`state`、`signal` 与模块可见的 `scope`；连接关闭时作用域释放。Gateway 路径不得与已有 HTTP 路由冲突。
- 文本消息为 `string`，二进制为 `Uint8Array`。

## 中间件协议与扩展边界

- 省略 `sync` 或设为 `false` 时，`next()` 返回 `Promise<Response>`。依赖 `.then()` 的中间件可显式标注 `HttpMiddleware<false>` 或 `HttpMiddlewareFn<false>`。
- 启用 `sync: true` 时，使用 `HttpMiddleware<true>` 或 `HttpMiddlewareFn<true>`，并通过 `await next()` 或 `instanceof Response` 处理同步与异步下游。泛型仅声明类型，实际执行模式由 `sync` 属性决定。动态开关使用 `<boolean>`，不能假定下游一定返回 Promise。

- `HttpMiddleware` 与 `HttpMiddlewareFn` 提供声明式公共元数据：`name`、`pathPrefix`、`matchMethods`、`matchPaths`、`drainExemptPaths`、`captureTransportBodyLength`（开启后预先快照 `Content-Length` 至 `ctx.transportBodyLength`）与 `sync`（声明兼容同步 `Response` 返回值以保留零 `Promise` 快速路径）；并导出 `defineContextProperty`、`HttpSyncNext` 及请求体交接钩子 `setParsedBody` / `setRawBody`。
- 官方 16 个 HTTP 中间件独立拆分为按需安装的零依赖包（位于仓库 `middlewares/*`）：`@sunxjs/http-cors`、`@sunxjs/http-csrf`、`@sunxjs/http-helmet`、`@sunxjs/http-rate-limit`、`@sunxjs/http-body-limit`、`@sunxjs/http-etag`、`@sunxjs/http-cache`、`@sunxjs/http-basic-auth`、`@sunxjs/http-health`、`@sunxjs/http-timing`、`@sunxjs/http-static`、`@sunxjs/http-msgpack`、`@sunxjs/http-compress`、`@sunxjs/http-ip-filter`、`@sunxjs/http-webhook`、`@sunxjs/http-proxy`。
- 压缩、幂等（`@sunxjs/idempotency`）、OpenAPI（`@sunxjs/openapi`）、OpenTelemetry（`@sunxjs/observability`）、结构化日志（`@sunxjs/logger`）、静态文件、HTTP 客户端和跨服务 relay 同样作为独立包通过中间件、路由元数据（`createMetadataKey` / `SetMetadata`）、类型化状态键（`createStateKey`）、`ctx.onAbort` 或 Core 生命周期接入。
