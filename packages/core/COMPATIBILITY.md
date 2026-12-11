# @sunx/core 兼容性说明

**状态：pre-1.0。当前不承诺 semver。** 本文定义哪些内容是公共契约、哪些只是内部实现，以及变更时需要同步维护什么。

## 公共入口

只有包根入口 `packages/core/index.ts` 是公共 API。`src/` 下的文件路径、内部类（Injector、ModuleCompiler、Registry 等）和类型均不属于公共 API，使用深路径导入不受兼容性保护。

当前公共运行时导出分组：

- Application：`createApp`、`defineModule`、`Module`、`readModuleDefinition`、`findClassProviderModules`、`indexClassProviderModules`
- DI：`createToken`、`inject`、`Injectable`
- 内建 Token / 元数据：`DEPENDENCIES_METADATA`、`MODULE_METADATA`、`LOGGER`、`EVENT_BUS`、`MODULES`、`APPLICATION_LIFECYCLE`
- 配置：`Config`、`CONFIG_EXTENSIONS`、`loadConfig`、`loadEnvConfig`
- 日志/事件：`createLogger`、`packageLogger`、`createEventBus`
- 错误：`AppError` 及各子类、`ERROR_CODES`

公共运行时导出由 `test/public-api.test.ts` 固定；新增、删除或重命名导出必须同步更新该测试和本文档。

公共类型（`Application`、`ModuleDefinition`、`ModuleInput`、`ModuleConstructor`、`ModuleClass`、`ModuleOptions`、`AsyncModuleConfig`、`ResolvedDependencies`、`ResolvedToken`、`Injected`、Provider 类型、`Logger`、`ConfigConstructor`、`ConfigEnvOptions`、`ConfigSchema`、`StandardSchemaV1`、`StandardSchemaResult`、`StandardSchemaIssue`、`ScopeContext`、`ModuleRef`（含 `get`/`resolve`/`createScope`）、`ModuleRegistry`（含 `module`/`classProviders`）、`ClassProviderDescriptor`、`ApplicationLifecycle`、生命周期接口（含 `OnApplicationReady`）、错误类型等）与运行时导出适用同一套人工兼容性策略。

类模块：`@Module({ imports?, providers?, exports? })` 装饰的类可作为 `ModuleInput` 用于 `createApp`、`imports`、`exports` 与各集成包的 `modules` 列表。模块名取类名；类引用是模块身份；静态 `imports/providers/exports` 是只读运行时视图，类型层请用 `readModuleDefinition()` 读取或直接依赖 `ModuleInput` 联合类型。`MODULE_METADATA`（`Symbol.for("sunx:module")`）是跨包识别协议。

跨包错误码、事件名与日志字段约定见仓库根目录 `design/conventions.md`。

## 稳定 Token

| Token | 运行时 key | 用途 |
|---|---|---|
| `DEPENDENCIES_METADATA` | `Symbol.for("sunx:deps")` | Transform → Core 的构造依赖协议 |
| `LOGGER` | `sunx:logger` | 当前应用 Logger，所有模块可见 |
| `EVENT_BUS` | `sunx:events` | 应用级 EventBus，所有模块可见 |
| `Config` | 类 Token（`Config` 及可选 `as` 派生类） | 当前应用 `Config<T>` 实例，所有模块可见 |
| `MODULES` | `sunx:modules` | 框架集成用模块注册表，所有模块可见；业务代码不应作为 Service Locator 使用 |
| `APPLICATION_LIFECYCLE` | `sunx:application-lifecycle` | 应用级就绪信号与 `onReady` 回调，所有模块可见 |

Token 的运行时 key 改变属于破坏性变更；`@sunx/transform` 与 Core 的元数据协议通过跨包测试锁定。

## 错误码

| 错误码 | 名称 | 场景 |
|---|---|---|
| `SWC2001` | ProviderNotFound | 找不到可见 Provider |
| `SWC2002` | ProviderRegistration | Provider 定义非法或重复注册 |
| `SWC2003` | ModuleDefinition | 模块定义/导出非法 |
| `SWC2004` | ModuleCircularDependency | 模块导入循环 |
| `SWC2005` | CircularDependency | Provider 依赖循环 |
| `SWC2006` | DependencyMetadata | Transform 元数据缺失或不兼容 |
| `SWC2007` | ProviderNotExported | Provider 存在但未导出 |
| `SWC2008` | ApplicationState | 非法应用状态转换 |
| `SWC2009` | Lifecycle | 生命周期钩子失败 |
| `SWC2010` | ApplicationStartup | Application init/start 未分类失败包装 |
| `SWC2011` | ProviderCreation | Provider 创建失败 |
| `SWC2012` | ScopeViolation | 作用域违规 |
| `SWC2014` | ShutdownTimeout | 关闭超时 |
| `SWC2015` | ProviderNotReady | 同步 `get()` 遇到未就绪实例 |
| `SWC2016` | InjectionContext | `inject()` 在构造上下文之外调用 |
| `SWC2017` | Config | 配置目录、文件、格式或环境错误 |

运行时 `ERROR_CODES` 以错误名为 key、错误码为 value，并已冻结。错误码是稳定的机器可读契约；调用方不应解析错误消息文本。错误消息会继续改进，已有错误码不会重命名或复用于其他语义。

## 元数据协议

- Key：`Symbol.for("sunx:deps")`
- 当前版本：`1`
- 结构：`{ version: 1, dependencies: DependencyDescriptor[] }`
- 每个构造参数都有显式 `index`；无法映射为运行时 Token 的参数保留为 `unresolved`，Core 不会静默忽略。
- 同一协议内的字段和语义变更必须提升版本，并同步更新 Transform/Core 兼容性测试。

## 配置约定

- 基础文件：`config.{ext}`；环境文件：`config.<environment>.{ext}`。
- 默认扩展名及顺序：`.json`、`.yaml`、`.yml`、`.js`、`.mjs`、`.cjs`、`.ts`、`.mts`、`.cts`。
- 对象深度合并，数组和标量由后加载文件替换；启用 `env` 时环境变量叠加在文件之上，`schema` 在合并完成后校验。
- 默认目录为 `process.cwd()`；环境名仅允许字母、数字、`_`、`-`。设置 `optional: true` 时允许缺失目录或零文件；启用 `env` 时允许零文件。
- `Config<T>` 提供只读 `values: T`、1~3 段编译期校验的 `get(path)` 与收窄为 `NonNullable` 的 `getOrThrow(path)`（仅对 `undefined` / `null` 抛 `ConfigError`，保留 `false`、`0`、`""`）；结合 `as: AppConfig` 子类同时注册 `Config` 与子类 Token。
- YAML 依赖 Bun 内置 `Bun.YAML`；`schema` 兼容 Standard Schema v1 及校验函数，Core 不增加第三方运行时依赖。

这些约定属于公共行为；调整默认文件名、合并规则或格式顺序需要记录为兼容性变更。

## 行为边界

- `app.get()` 只同步读取已落定的 Value/Singleton（可同步创建依赖已就绪的 lazy Singleton）；Scoped、Transient 必须通过 `scope.resolve()` 直接获取，不能直接调用 `app.resolve()` 或 `ModuleRef.resolve()`。异步 Singleton 可使用 `app.resolve()`。
- `inject()` 只在容器同步构造类实例期间可用，遵守声明模块的可见性；它是显式逃生口，不是自动属性注入，字段依赖不进入编译期依赖图。优先使用构造函数参数或 Provider 的显式 `inject`。
- 类 Provider 的构造依赖解析优先级为：Provider `inject` > 类静态 `inject` / `@Injectable(...)` > Transform 元数据。裸 `@Injectable()` 不覆盖 Transform 签名；显式传入的 Token 或手写 `static inject` 仍优先。静态声明不需要 Transform preload。
- `close()` 幂等；关闭超时不会伪装成已释放；关闭结束时非破坏性地调用可选 `logger.flush?.()`（绝不关闭外部 Logger，失败被隔离）。
- `Application` 与 `ScopeContext` 实现标准 `[Symbol.asyncDispose]()`，分别委托给 `close()` 与 `dispose()`；容器实例释放按 `dispose()` > `[Symbol.asyncDispose]()` > `[Symbol.dispose]()` 优先级至多执行一次。
- `Config`/`LOGGER`/`EVENT_BUS`/`MODULES` 为内建注入 Token，模块本地 Provider 可以遮蔽它们。
- `MODULES.module(definition)` 只供框架集成包解析模块私有 Controller/中间件、创建模块级作用域；应用编译完成前调用会抛 `ApplicationStateError`，应用关闭后不可用。
- `MODULES.classProviders()` 只供框架集成包发现 class 声明，返回冻结描述且不创建实例；应用编译完成前或关闭后调用会抛 `ApplicationStateError`。
- `APPLICATION_LIFECYCLE.onReady()` 回调按注册顺序同步执行，并且只在所有 bootstrap 钩子成功后运行；初始化/启动失败、`stop()` 或 `close()` 开始时 signal 会先同步 abort，回调抛错通过启动失败的 `LifecycleError.cause` 暴露。

## 版本与变更策略

- 1.0 之前不承诺 semver；breaking change 会在发布说明中明确列出。
- 公共运行时导出的增删、错误码变化、元数据协议变更和内建 Token key 变化，必须同时更新 `test/public-api.test.ts`、相关测试和本文档。
- 内部重构、性能优化和错误消息改进不视为破坏性变更。
- 目标运行环境为 Bun；配置 YAML 能力要求支持 `Bun.YAML` 的 Bun 版本。
