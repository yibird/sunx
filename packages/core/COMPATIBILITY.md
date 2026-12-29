# @sunxjs/core 兼容性说明

**状态：pre-1.0。当前不承诺 semver。** 本文定义哪些内容是公共契约、哪些只是内部实现，以及变更时需要同步维护什么。

## 公共入口

只有包根入口 `packages/core/index.ts` 是公共 API。`src/` 下的文件路径、内部类（Injector、ModuleCompiler、Registry 等）和类型均不属于公共 API，使用深路径导入不受兼容性保护。

`@sunxjs/core/internal` 随包发布，供同版本的 Sunx 包共享工具方法。外部应用可以解析该子路径，但其导出不属于公共 API，不承诺跨版本兼容。Core 的根入口不转发这些方法。

当前公共运行时导出分组：

- Application：`createApp`、`defineModule`、`Module`、`readModuleDefinition`、`findClassProviderModules`、`indexClassProviderModules`
- DI：`createToken`、`inject`、`Injectable`
- 内建 Token / 元数据：`DEPENDENCIES_METADATA`、`MODULE_METADATA`、`LOGGER`、`EVENT_BUS`、`MODULES`、`APPLICATION_LIFECYCLE`
- 配置：`Config`、`CONFIG_EXTENSIONS`、`loadConfig`、`loadEnvConfig`
- 日志/事件：`createLogger`、`packageLogger`、`createEventBus`
- 错误：`AppError` 及各子类

公共运行时导出由 `test/public-api.test.ts` 固定；新增、删除或重命名导出必须同步更新该测试和本文档。

公共类型（`Application`、`ModuleDefinition`、`ModuleInput`、`ModuleConstructor`、`ModuleClass`、`ModuleOptions`、`AsyncModuleConfig`、`ResolvedDependencies`、`ResolvedToken`、`Injected`、Provider 类型、`Logger`、`ConfigConstructor`、`ConfigEnvOptions`、`ConfigSchema`、`StandardSchemaV1`、`StandardSchemaResult`、`StandardSchemaIssue`、`ScopeContext`、`ModuleRef`（含 `get`/`resolve`/`createScope`）、`ModuleRegistry`（含 `module`/`classProviders`）、`ClassProviderDescriptor`、`ApplicationLifecycle`、生命周期接口（含 `OnApplicationReady`）、错误类型等）与运行时导出适用同一套人工兼容性策略。

类模块：`@Module({ imports?, providers?, exports? })` 装饰的类可作为 `ModuleInput` 用于 `createApp`、`imports`、`exports` 与各集成包的 `modules` 列表。模块名取类名；类引用是模块身份；静态 `imports/providers/exports` 是只读运行时视图，类型层请用 `readModuleDefinition()` 读取或直接依赖 `ModuleInput` 联合类型。`MODULE_METADATA`（`Symbol.for("sunx:module")`）是跨包识别协议。

跨包异常类、事件名与日志字段约定见仓库根目录 `design/conventions.md`。

## 稳定 Token

| Token | 运行时 key | 用途 |
|---|---|---|
| `DEPENDENCIES_METADATA` | `Symbol.for("sunx:deps")` | Transform → Core 的构造依赖协议 |
| `LOGGER` | `sunx:logger` | 当前应用 Logger，所有模块可见 |
| `EVENT_BUS` | `sunx:events` | 应用级 EventBus，所有模块可见 |
| `Config` | 类 Token（`Config` 及可选 `as` 派生类） | 当前应用 `Config<T>` 实例，所有模块可见 |
| `MODULES` | `sunx:modules` | 框架集成用模块注册表，所有模块可见；业务代码不应作为 Service Locator 使用 |
| `APPLICATION_LIFECYCLE` | `sunx:application-lifecycle` | 应用级就绪信号与 `onReady` 回调，所有模块可见 |

Token 的运行时 key 改变属于破坏性变更；`@sunxjs/transform` 与 Core 的元数据协议通过跨包测试锁定。

## 异常类

| 异常类 | 场景 |
|---|---|
| `AppError` | 框架错误基类（含 `init`/`start` 未分类失败包装） |
| `ProviderNotFoundError` | 找不到可见 Provider |
| `ProviderRegistrationError` | Provider 定义非法或重复注册 |
| `ModuleDefinitionError` | 模块定义/导出非法 |
| `ModuleCircularDependencyError` | 模块导入循环 |
| `CircularDependencyError` | Provider 依赖循环 |
| `DependencyMetadataError` | Transform 元数据缺失或不兼容 |
| `ProviderNotExportedError` | Provider 存在但未导出 |
| `ApplicationStateError` | 非法应用状态转换 |
| `LifecycleError` | 生命周期钩子失败 |
| `ProviderCreationError` | Provider 创建失败 |
| `ScopeViolationError` | 作用域违规 |
| `ShutdownTimeoutError` | 关闭超时 |
| `ProviderNotReadyError` | 同步 `get()` 遇到未就绪实例 |
| `InjectionContextError` | `inject()` 在构造上下文之外调用 |
| `ConfigError` | 配置目录、文件、格式或环境错误 |

调用方应使用 `instanceof` 区分异常类（或在序列化/监控场景读取 `error.name`），不应解析错误消息文本。错误消息会继续改进，已有异常类不会无故重命名或改变语义。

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
- `Config<T>` 提供只读 `values: T`、1~5 段编译期校验的 `get(path)` 与收窄为 `NonNullable` 的 `getOrThrow(path)`（仅对 `undefined` / `null` 抛 `ConfigError`，保留 `false`、`0`、`""`）；结合 `as: AppConfig` 子类同时注册 `Config` 与子类 Token。
- 引用与只读边界：`new Config(values)` 保留调用方传入的对象引用（含共享非循环 DAG 原引用）且不执行运行期深冻结（`readonly values` 为编译期只读约束，调用方传入后不得再原地修改）；`loadConfig()` 允许共享非循环（DAG）输入但按分支分别深度克隆普通对象与数组（合并或覆盖其中一支不会串改另一支或原始模块导出，`Date`/`Map` 等非普通对象保留原引用）；`new Config()`、`loadConfig()` 与 `mergeConfig()` 均通过祖先栈检测普通对象/数组循环引用并抛出 `ConfigError`。
- YAML 依赖 Bun 内置 `Bun.YAML`；`schema` 兼容 Standard Schema v1 及校验函数，Core 不增加第三方运行时依赖。

这些约定属于公共行为；调整默认文件名、合并规则或格式顺序需要记录为兼容性变更。

## 行为边界

- `app.get()` 只同步读取已落定的 Value/Singleton（可同步创建依赖已就绪的 lazy Singleton）；Scoped、Transient 必须通过 `scope.resolve()` 直接获取，不能直接调用 `app.resolve()` 或 `ModuleRef.resolve()`。异步 Singleton 可使用 `app.resolve()`。
- `inject()` 只在容器同步构造类实例期间可用，遵守声明模块的可见性；它是显式逃生口，不是自动属性注入，字段依赖不进入编译期依赖图。优先使用构造函数参数或 Provider 的显式 `inject`。
- 类 Provider 的构造依赖解析优先级为：Provider `inject` > 类静态 `inject` / `@Injectable(...)` > Transform 元数据。裸 `@Injectable()` 携带 `Symbol.for("sunx:empty-decorator-inject")` 跨副本标记而不覆盖 Transform 签名；旧版未携带该标记的 `@sunxjs/core` 副本无法与显式手写的 `static inject = []` 区分，Core 明确不放松显式空数组校验。对省略自身构造器的派生类（`Child extends Base` 隐式转发 `super(...args)`），`static inject`、裸 `@Injectable()`、Transform 元数据与 `useClass.inject` 均会沿原型链校验首个非隐式转发祖先的必需形参数量，防止必需依赖静默变为 `undefined`；显式 `constructor() { super(value); }`、默认参数构造器与无源码 `[native code]` 编译类保持兼容。静态声明不需要 Transform preload。
- `createApp()` 直接传入模块对象字面量时与 `defineModule()`、`@Module()` 共享同等编译期校验（`CheckedModuleInput`），拒绝类型化 Token 的值/类/别名/原始工厂 `inject` 参数与返回值不匹配，同时保留 `ModuleClass`、`DynamicModule`、显式泛型 `createApp<AppConfig, AppEvents>(...)` 与 `provideFactory()` 正常用法。原始工厂显式传入 `inject: undefined` 与省略 `inject` 同等走无注入约束；受 TypeScript 无法区分函数可选形参 `(arg?: T)` 与默认参数 `(arg = def)` 静态类型的限制，编译期保留合法默认值写法，运行期由 `Function.length` 对未在 `inject` 中声明的 `arg?: T` 抛出 `ProviderRegistrationError`（需改用 `{ token, optional: true }` 或显式默认值）。
- `ModuleConstructor` 保留任意构造参数签名（`abstract new (...args: never[]) => object`），使带构造参数的 `@Module` 装饰器类可正常传入 `createApp()` 与 `imports`；受 TypeScript 装饰器无法改写类静态类型的语言限制，未装饰普通类（无论是否带构造参数）无法在编译期与 `@Module` 类区分，运行期 `readModuleDefinition()` 与模块编译器会抛出包含类名与 `@Module` / `defineModule` 修复提示的 `ModuleDefinitionError`。
- 根模块覆盖内建 `LOGGER` Token 时，`init()` 统一通过异步 `resolve(LOGGER)` 接管（覆盖 `eager: false` 惰性及异步工厂单例），不会因异步未就绪静默丢日志；非 `singleton` 作用域或解析结果未满足完整 `Logger` 契约（合法 `level` 与 `debug/info/warn/error/child` 方法）的自定义 `LOGGER` 会立即抛出 `ProviderRegistrationError`。
- `close()` 幂等（含 `abort` 回调同步重入），与并发或同步重入的 `stop()`（无论 `stop()` 先行还是 `running` 状态下 `close()` 先行）均共享同一关闭钩子阶段及其异常并保证不会提前 `destroy()`；`running` 态先调用 `close()` 时双方共享带 `closeTimeout` deadline 的 shutdown 结果（超时后 `stop()` 与 `close()` 均及时拒绝 `ShutdownTimeoutError`，晚落定不改结果；若 shutdown 在时限内完成，后续 `destroy`/`flush` 超时不会传播给已完成 `stop()`）。共享仅在关闭阶段进行中生效，应用进入 `stopped`/`failed` 后再次调用 `stop()` 仍抛 `ApplicationStateError`。`onApplicationShutdown` / `onModuleDestroy` 钩子不得 `await` 自身负责完成的 `app.close()` 或 `app.stop()` Promise（会产生自等待死锁，仅受 `closeTimeout` 有界打断）；关闭超时不会伪装成已释放；关闭结束时非破坏性地调用可选 `logger.flush?.()`，同样受整体 `closeTimeout` 约束（绝不关闭外部 Logger，失败与超时均被隔离且不覆盖原始关闭异常）。
- `Application` 与 `ScopeContext` 实现标准 `[Symbol.asyncDispose]()`，分别委托给 `close()` 与 `dispose()`；容器实例释放按 `dispose()` > `[Symbol.asyncDispose]()` > `[Symbol.dispose]()` 优先级至多执行一次。
- `Config`/`LOGGER`/`EVENT_BUS`/`MODULES` 为内建注入 Token，模块本地 Provider 可以遮蔽它们。
- `MODULES.module(definition)` 只供框架集成包解析模块私有 Controller/中间件、创建模块级作用域；应用编译完成前调用会抛 `ApplicationStateError`，应用关闭后不可用。
- `MODULES.classProviders()` 只供框架集成包发现 class 声明，返回冻结描述且不创建实例；应用编译完成前或关闭后调用会抛 `ApplicationStateError`。
- `APPLICATION_LIFECYCLE.onReady()` 回调按注册顺序同步执行，并且只在所有 bootstrap 钩子成功后运行；初始化/启动失败、`stop()` 或 `close()` 开始时 signal 会先同步 abort，回调抛错通过启动失败的 `LifecycleError.cause` 暴露。

## 版本与变更策略

- 1.0 之前不承诺 semver；breaking change 会在发布说明中明确列出。
- 公共运行时导出的增删、异常类变化、元数据协议变更和内建 Token key 变化，必须同时更新 `test/public-api.test.ts`、相关测试和本文档。
- 内部重构、性能优化和错误消息改进不视为破坏性变更。
- 目标运行环境为 Bun；配置 YAML 能力要求支持 `Bun.YAML` 的 Bun 版本。
