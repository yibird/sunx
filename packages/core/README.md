# @sunxjs/core

Bun / TypeScript 应用内核，零第三方运行时依赖。实现设计文档的 Core 运行时：模块化 DI、eager/lazy Provider、同步 `get`/异步 `resolve`、显式/可选/构造期注入、作用域、生命周期、应用状态机、动态模块、ModuleRef、Override、模块级 Re-export、Event Bus、强类型 `Config<T>`、多环境配置文件、日志、关闭超时和结构化诊断；应用级 Extension 暂缓。不包含 HTTP、数据库、缓存等基础设施。

## 从仓库根目录运行

```sh
bun install --frozen-lockfile
bun --preload @sunxjs/transform/preload ./packages/core/examples/main.ts
```

示例位于 `examples/`：`UserModule` 注册私有 `UserRepository`，只导出 `UserService`。根模块不必也不能直接解析这个 Repository，Core 会在声明 `UserService` 的模块内为它注入依赖。

```ts
import { createApp, defineModule } from "@sunxjs/core";
import { UserModule, UserService } from "./feature.ts";

const app = createApp(defineModule({ imports: [UserModule] }));
try {
  await app.init();   // 编译、校验、创建 Singleton、执行 onModuleInit
  await app.start();  // 执行 onApplicationBootstrap，然后 onApplicationReady
  const users = app.get(UserService);     // 已落定的 Singleton/Value，同步读取
  // 或：const users = await app.resolve(UserService);
} finally {
  await app.close();
}
```

`init()` 只编译一次依赖图，并按依赖顺序创建所有 **eager** Singleton（默认；`eager: false` 延迟到首次解析）；`start()` 才进入运行状态。状态转换非法时抛出 `ApplicationStateError`。`close()` 幂等，可从 `created`、`initialized`、`running`、`failed`、`stopped` 调用；初始化/启动失败会回滚已创建资源。`closeTimeout` 超时以 `ShutdownTimeoutError` 报告未完成的阶段，不会把资源伪装成已释放。

## 注入与所有权

- Token 可以是类、Symbol 或字符串。`createToken<T>(name)` 每次创建不同的 Symbol；同名不表示相等。
- 裸类是 `{ provide: Foo, useClass: Foo }` 的简写。类 Provider 的构造依赖可以来自三种等价声明：`@sunxjs/transform` 生成的元数据、类上的 `static inject = [...]`（或 `@Injectable(...)`），或 Provider 的显式 `inject`；Provider 的 `inject` 和 `static inject` 都**覆盖**元数据。静态声明不需要 Transform preload。Core 不按构造函数的 `length` 猜测参数是否完整，无参类也必须显式声明空依赖（`static inject = []`、`@Injectable()` 或 Provider `inject: []`）。
- `useValue` 返回传入值，`useAlias` 转发到目标，`useFactory` 按 `inject` 顺序接收依赖并可返回 Promise。
- `inject` 支持可选依赖：`{ token: PORT, optional: true }` 在 Provider 缺失或未导出时解析为 `undefined`；已存在 Provider 的创建失败仍会传播。自动构造注入的可选参数需改用类 Provider 的显式 `inject`。
- Provider 默认 `singleton` 且 `eager: true`；`eager: false` 的 Singleton 首次解析时创建。`scoped` 必须在 `app.createScope()` 上下文中解析；`transient` 每次解析新建。Singleton 不得依赖 Scoped（包括通过 Alias），编译阶段报 `ScopeViolationError`。
- 模块按定义对象去重。`imports` 只暴露对方 `exports`；模块可以把导入的 Token 再次写进 `exports`，也可以直接写导入的模块对象来整体 re-export。同名导入冲突要求本地声明。
- 作用域拥有其创建的 Scoped / Transient 实例，`dispose()` 逆序调用其 `dispose`；应用拥有 Singleton 和应用级 Transient。Singleton 依赖的 Transient 仍由应用持有；直接从 `app.resolve()` 或模块句柄获取 Transient 会报 `ScopeViolationError`。请通过请求作用域或 `await using scope = app.createScope()` 获取，工作结束后即可释放，无需等到应用关闭。

## 延迟创建与显式注入

```ts
const lazyReport = { provide: ReportService, useClass: ReportService, eager: false };
const client = {
  provide: Client,
  useClass: Client,
  inject: ["endpoint", { token: PORT, optional: true }],
};
```

- `eager: false` 的 Singleton 在首次 `resolve()` 时创建；若已被解析，仍会参与关闭钩子与释放，未解析则不会创建。
- Lazy 类 Provider 若实现 `onModuleInit` / `onApplicationBootstrap` / `onApplicationReady`，会在编译阶段报错，避免静默跳过；工厂返回带启动钩子的对象时请保持 eager，或不用启动钩子。
- 类 Provider 的显式 `inject` 优先于 `static inject`，再优先于 Transform 元数据；长度少于 `Function.length` 视为缺失参数并报错。

## 不依赖 Transform 的构造注入

```ts
import { Injectable } from "@sunxjs/core";

class UserRepository {}

class UserService {
  static readonly inject = [UserRepository] as const;
  constructor(readonly users: UserRepository) {}
}

@Injectable(UserRepository)
class ReportService {
  constructor(readonly users: UserRepository) {}
}
```

- `static inject` 与 `@Injectable(...)` 按构造参数顺序声明 Token，不需要 preload 或构建插件。
- 无参类也需要 `static inject = []` / `@Injectable()`，或 Provider 的 `inject: []`。
- `static inject` / `@Injectable` 不支持可选依赖；可选依赖仍使用 Provider 的显式 `{ token, optional: true }`。
- 大型应用仍可使用 `@sunxjs/transform` 自动生成元数据；无法推断的类不会再阻断模块加载，只在该类真的被当作 Class Provider 时给出按需错误。

## 同步读取与构造期 inject()

```ts
await app.init();
const users = app.get(UserService);                 // Value/Singleton，同步
const privateClient = app.module(UserModule).get(PrivateClient);

class Client {
  private readonly config = inject(AppConfig);       // 仅类构造期间可用
}
```

- `app.get()` / `moduleRef.get()` 只读取已落定的 Value/Singleton，或同步创建依赖已就绪的 lazy Singleton。Scoped、Transient、异步创建中的实例会抛 `ScopeViolationError` / `ProviderNotReadyError`，请改用 `resolve()` 或作用域。
- `inject()` 只在容器构造类实例期间有效，使用声明模块的可见范围；Scoped 构造时可使用当前作用域。它不是自动属性注入，工厂中不可用，异步/Transient/缺少 Scope 会报错。
- **优先构造函数注入**：`inject()` 的字段依赖不进入编译期依赖图，不参与启动期可见性、循环和 Scope 校验，也无法被依赖图工具完整展示。只把它用于接口 Token、第三方类等构造函数参数无法表达的情况；普通依赖请使用构造参数或 Provider 的显式 `inject` 数组。
- 同步读取不会等待正在进行的异步创建；异步工厂仍应通过 `await app.resolve()` 获取。

## 模块与 ModuleRef

```ts
const database = {
  module: BaseDatabaseModule,
  providers: [{ provide: DATABASE_URL, useValue: url }],
} satisfies DynamicModule;

@Module({ imports: [database], exports: [database] })
class FacadeModule {}

const app = createApp(FacadeModule);
await app.init();
await app.module(database).resolve(Connection); // 只在该模块可见范围内解析
const request = app.module(database).createScope("request"); // 该模块可见性的请求作用域
try {
  await request.resolve(Connection);
} finally {
  await request.dispose();
}
```

- 两种写法等价：`defineModule({...})` 返回普通定义对象；`@Module({...})` 装饰类，模块名取类名。两者可互相导入、导出和混用；直接传对象字面量给 `createApp({...})` 时同样在编译期校验类型化 Token 与原始工厂的 `inject` 参数/返回值。
- `@Module` 的类身份就是模块身份，重复导入同一个类只创建一份单例；支持动态模块 `{ module: SomeModuleClass }`、整体 re-export 和 `app.module(SomeModuleClass)`。模块类仅作为元数据载体（可声明任意构造函数签名），因 TypeScript 装饰器不改写类静态类型，未装饰的普通类在运行期会收到明确指向 `@Module` / `defineModule` 的 `ModuleDefinitionError`。
- 类值在运行时暴露只读静态 `imports/providers/exports`，但 TypeScript 类声明不会自动合并这些字段；需要读取定义视图时使用 `readModuleDefinition(SomeModuleClass)`。
- `defineModule` 的 `name` 是可选项，只用于日志、诊断和路由描述等可读输出；模块身份由定义对象/类引用决定，不是名称。省略或匿名类在诊断中显示 `<anonymous>`。
- 基础设施包的 `forRootAsync()` 可复用 `AsyncModuleConfig<Options, Deps>`：`imports` 引入工厂依赖，`inject` 按顺序传入，`useFactory` 可同步或异步返回选项。
- 动态模块把基础定义的 `imports / providers / exports` 与当前对象合并；对象身份决定模块实例，同一对象重复导入才共享实例。
- `exports` 可以直接列出已导入的模块对象，表示整体再导出该模块的 exports。
- `app.module(definition)` 返回窄 `ModuleRef`，可解析该模块的私有 Provider；`get()` 同步读取已落定实例，`resolve()` 支持异步。
- `moduleRef.createScope(kind?)` 创建模块可见性的请求/任务作用域，默认 `kind: "request"`；作用域内 Scoped/Transient 实例按模块可见性解析，并由该 ScopeContext 释放。未知定义、非活动状态或 Scoped 无上下文时抛错。
- 框架集成包可以调用 `MODULES.classProviders()`：它按依赖图顺序返回冻结的 `{ module, token, ctor }` 描述（包含 lazy/scoped/transient class Provider），不会创建实例；应用编译完成前或关闭后调用会抛错。用于 HTTP、Schedule 等包显式发现类声明，不构成业务 Service Locator。

## 作用域

```ts
const scope = app.createScope("request");
try {
  const requestContext = await scope.resolve(RequestContext); // 同一作用域内复用
  const job = await scope.resolve(JobToken);                  // 每次新建
} finally {
  await scope.dispose();
}
```

`dispose()` 会等待进行中的创建，再逆序释放本上下文拥有的实例；释放后继续 `resolve()` 会报错。应用关闭时也会释放仍打开的作用域。

## 生命周期

```ts
class Database implements OnModuleInit, OnApplicationReady, OnApplicationShutdown, Disposable {
  async onModuleInit() { await this.connect(); }
  async onApplicationReady() { await this.warmup(); } // 所有 bootstrap 钩子之后
  async onApplicationShutdown() { await this.drain(); }
  async dispose() { await this.close(); }
}
```

- `init()`：依赖优先创建 Singleton → `onModuleInit`。
- `start()`：依赖优先执行 `onApplicationBootstrap`，全部成功后执行 `onApplicationReady`。
- `stop()`：逆序执行 `onApplicationShutdown`；只有 `running` 状态可停止。
- `close()`：必要时补执行关闭钩子 → `onModuleDestroy`（逆序）→ `dispose`（逆创建顺序）。
- 钩子支持同步/异步；同一实例的销毁流程至多一次；单个销毁失败不阻止其余释放，最终以 `AggregateError` 报告。生命周期钩子只作用于容器创建的 Singleton。

## 应用就绪通知

任意模块都可以注入 `APPLICATION_LIFECYCLE`：

```ts
const lifecycle = app.get(APPLICATION_LIFECYCLE);
const cancel = lifecycle.onReady(() => {
  // 所有 onApplicationBootstrap / onApplicationReady 成功之后、应用进入 running 之前同步执行
});
cancel();
```

- 每个应用有独立 `AbortSignal` 和就绪回调列表。
- `onReady()` 回调按注册顺序同步执行，必须在所有 bootstrap 与 ready 钩子成功后运行；可取消，取消幂等。
- 初始化/启动失败、开始 `stop()` 或 `close()` 时 `signal` 会先同步 abort，然后才执行回滚/关闭钩子；失败启动不会触发就绪回调。
- 已就绪时调用 `onReady()` 会立即同步执行；已 abort 时忽略。
- 回调抛错会中止当前启动并回滚，失败通过 `LifecycleError` 的 `cause` 暴露。
- `APPLICATION_LIFECYCLE` 是内建 Token，对所有模块可见。

## Override 与辅助能力

```ts
const app = createApp(AppModule, {
  overrides: [{ provide: Mailer, useValue: fakeMailer }],
  diagnostics: (event) => logger.debug(event),
  closeTimeout: 5_000,
});

app.events.on("cache.invalidated", (payload) => console.log(payload));
```

- Override 只影响当前应用；不存在的 Token、重复 Override 会在 `init()` 报错。
- 大多数框架能力通过普通 Module 的 `imports` / `providers` / `exports` 接入。
- `app.events` 是应用级 `EventBus`，对应内建 `EVENT_BUS` Token，所有模块可注入；`close()` 会调用 `clear()` 清理订阅。需要完整事件类型推导时可单独 `createEventBus<Events>()`。
- `closeTimeout` 限制整个关闭流程（shutdown → scopes → destroy）；超时抛 `ShutdownTimeoutError`，状态进入 `failed`，不会继续假装释放完成。超时后 `close()` 视为已尝试，不会自动重试；调用方应记录未完成阶段并按进程级故障处理。
- `new Config(values)`：只读强类型配置容器，支持 `config.values` 直接属性访问与 1~3 段编译期校验的 `get()` / `getOrThrow()`，只查自有属性。
- `app.graph()` 返回只读依赖图快照；`diagnostics` 事件覆盖状态、模块、实例与生命周期失败。诊断回调异常不会影响运行。

## 日志

```ts
import { createApp, createLogger, LOGGER } from "@sunxjs/core";

const app = createApp(AppModule, {
  logger: createLogger({ level: "debug" }), // 默认实现；也可传入任意 Logger
});

// 任意模块都可以注入内建 Token，无需额外 import 模块
const provider = {
  provide: "report",
  inject: [LOGGER],
  useFactory: (logger: Logger) => () => logger.info("report ready"),
};
```

- `Logger` 契约：`level` + `debug/info/warn/error` + `child(context)`；`error` 的第二个参数保留原始错误对象。
- `createLogger({ level, console })` 是默认的控制台实现，级别默认 `info`，`silent` 关闭输出。Application 未传入 `logger` 时使用**静默**实现，避免内核库默认产生控制台输出。
- 集成包使用 `packageLogger(logger, "package-name")` 建立稳定的 `package` 字段；`child()` 失败时安全退回原 Logger。
- 结构化日志必须带稳定 `event` 字段；字段名与错误码/事件名约定见 [design/conventions.md](../../design/conventions.md)。
- 自定义 Logger 只需实现接口；Logger 抛错会被隔离，不影响启动、解析或关闭。
- `LOGGER` 是 Core 内建 Token，对所有模块可见；它解析为当前应用的 Logger。
- 诊断事件按 `debug` 转发，生命周期/释放失败按 `error` 转发。
- `createEventBus`、`Config` 也可以独立使用。

## 配置与多环境

```ts
import { Config, createApp, loadConfig } from "@sunxjs/core";

interface AppConfigValues {
  readonly server: { readonly port: number };
  readonly database: { readonly url: string };
}
class AppConfig extends Config<AppConfigValues> {}

const app = createApp(AppModule, {
  config: {
    directory: "./config",           // 默认 process.cwd()
    environment: ["prod", "canary"], // 后加载的环境覆盖先加载的
    extensions: [".yaml", ".json", ".ts"],
    schema: appConfigSchema,         // Standard Schema v1 或校验函数
    as: AppConfig,                   // 同时全局注册 Config 与 AppConfig
  },
});
await app.init();
const port = app.get(AppConfig).values.server.port;

// 任意模块可直接注入 AppConfig（或基础 Config）
const provider = {
  provide: "db",
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({ url: config.values.database.url }),
};

// 也可以先加载强类型配置，再传给 createApp
const { config, sources, environment } = await loadConfig({
  environment: "prod",
  schema: appConfigSchema,
  as: AppConfig,
});
```

- 文件命名：基础文件 `config.{ext}`，环境文件 `config.<environment>.{ext}`；同一目录内按 `extensions` 顺序合并，环境文件覆盖基础文件，多个环境按声明顺序依次覆盖。
- 默认支持 `.json`、`.yaml`、`.yml`、`.js`、`.mjs`、`.cjs`、`.ts`、`.mts`、`.cts`；YAML 使用 Bun 内置 `Bun.YAML`，Core 仍零第三方运行时依赖。
- 对象递归合并，数组和标量由后加载的文件替换；禁止 `__proto__`、`prototype`、`constructor` 键，避免配置污染原型。
- JS/TS 文件可以导出对象、`config`、命名导出，或导出接收 `{ environment }` 的函数（可异步）；文件会被真实执行，只应加载可信配置。
- `app.config` 在 `init()` 后可用；`Config`（以及通过 `as` 或 `new AppConfig(...)` 传入的子类 Token）对所有模块可见。若未传 `config`，加载的是空 `new Config({})`。
- 读取错误、格式错误、无匹配文件、非法环境名都会抛 `ConfigError`；目录默认是进程根目录，可用 `directory` 覆盖。

## 目录结构

```text
src/
  application.ts  Application、Options、状态机
  config/         强类型 Config<T>、文件加载与多环境（config.ts + loader.ts）
  container/      Injector、构造期 inject()（injector.ts + inject.ts）
  contracts.ts    跨域公共类型
  diagnostics.ts  诊断事件与依赖图类型
  error.ts        框架异常类
  event.ts        EventBus
  injectable.ts   @Injectable 装饰器（无需 Transform 的显式依赖声明）
  lifecycle.ts    生命周期接口
  logger.ts       Logger 与 LOGGER
  metadata.ts     Transform 元数据读取
  module.ts       ModuleCompiler、ModuleRef、可见性
  scope.ts        ScopeContext
  token.ts        Token 创建与名称
```

只为包含多个相关文件的域保留目录；单文件域直接位于 `src/`。公共入口仍然是 `packages/core/index.ts`，目录内部类不直接暴露。

## 尚未实现

应用级 Extension Registry 暂缓；大多数能力应通过普通 Module 接入。未包含：全局模块、多 Provider、`forwardRef`、自动属性注入（显式 `inject()` 除外）、容器热更新。`.env` 与远程配置中心不在 Core，本地 JSON/YAML/JS/TS 配置加载已支持。Lazy 工厂若返回带 `onModuleInit` / `onApplicationBootstrap` 的对象，启动钩子不会在 init/start 阶段自动执行；Core 提供日志抽象与默认实现，文件、远程传输等高级日志能力可由上层 `@sunxjs/logger` 实现 `Logger` 或订阅诊断事件。

## 兼容性

当前为 pre-1.0，**暂不承诺 semver**。公共 API、异常类、内建 Token 和 Transform 元数据协议见 [COMPATIBILITY.md](./COMPATIBILITY.md)。公共运行时导出由 `test/public-api.test.ts` 快照固定；新增/删除公共导出或修改异常类时必须同步更新兼容性说明和测试。

## 校验

在根目录执行 `bun run typecheck`、`bun run test`、`bun run test:coverage`、`bun run build` 检查两个包；`bun run bench` 运行 Core 基准，输出 Bun 版本、机器信息、样本统计和中位耗时。覆盖率门槛为行/函数各 ≥90%，报告保存在各包的 `coverage/lcov.info`。
