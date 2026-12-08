# 依赖诊断与错误体系

当模块化应用进入生产运维阶段，架构可见性与可观测排障至关重要：

1. **架构可见性**：在 CI 或 DevTools 中自动导出整棵模块与 Provider 依赖图，校验是否出现违规跨层依赖。
2. **启动与运行期追踪**：实时观察应用状态变迁、哪些实例被创建/销毁，以及生命周期钩子失败现场。
3. **稳定错误契约**：按机器可读的稳定错误码做结构化异常处理与监控告警，而不是匹配易变的错误文案。

`@sunx/core` 原生内置了 `app.graph()`、`diagnostics` 回调与 `AppError` / `ERROR_CODES` 来满足这些需求。

## 依赖图快照检视：`app.graph()`

应用完成 `app.init()` 后（关闭前），可以随时调用 `app.graph()` 获取一份**深度冻结的只读依赖图快照（`DependencyGraphSnapshot`）**：

```ts
export interface DependencyGraphSnapshot {
  readonly modules: readonly { readonly name: string; readonly imports: readonly string[] }[];
  readonly providers: readonly {
    readonly token: string;
    readonly module: string;
    readonly scope: "singleton" | "scoped" | "transient";
    readonly kind: "class" | "value" | "factory" | "alias";
  }[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
}
```

### 实战 1：在 CI 中做架构边界断言测试

借助 `app.graph()`，你可以把团队架构规范写成几行自动运行的 `bun:test` 测试：

```ts
import { expect, test } from "bun:test";
import { createApp } from "@sunx/core";
import { RootModule } from "./app.module.ts";

test("BillingModule must never depend on OrdersModule internals", async () => {
  await using app = createApp(RootModule);
  await app.init();

  const graph = app.graph();
  const illegalEdges = graph.edges.filter(
    (edge) => edge.from.startsWith("BillingModule.") && edge.to.startsWith("OrdersModule."),
  );

  expect(illegalEdges).toEqual([]);
});
```

### 实战 2：导出架构可视化文本图

几行代码就能把快照转成文档或 DevTools 可直接渲染的依赖拓扑文本：

```ts
const snapshot = app.graph();
const lines = ["graph LR"];
for (const edge of snapshot.edges) {
  lines.push(`  "${edge.from}" --> "${edge.to}"`);
}
console.log(lines.join("\n"));
```

## 启动与运行期诊断回调：`diagnostics`

在 `createApp()` 或 `HttpFactory.create()` 中传入 `diagnostics` 回调，即可实时观察容器的状态迁移、模块编译、实例创建/释放和钩子异常。**回调内抛出的任何异常都会被 Core 彻底隔离**，绝不影响主流程：

```ts
import { createApp, type DiagnosticEvent } from "@sunx/core";
import { RootModule } from "./app.module.ts";

const app = createApp(RootModule, {
  diagnostics(event: DiagnosticEvent) {
    switch (event.type) {
      case "application.state.changed":
        console.log(`[state] ${event.from} -> ${event.to}`);
        break;
      case "module.compiled":
        console.log(`[module] compiled ${event.module}`);
        break;
      case "provider.instance.created":
        console.log(`[di] created ${event.provider}`);
        break;
      case "provider.instance.disposed":
        console.log(`[di] disposed ${event.provider}`);
        break;
      case "lifecycle.hook.failed":
        console.error(`[hook] ${event.hook} failed on ${event.provider}:`, event.error);
        break;
    }
  },
});
```

### 全部 5 类 `DiagnosticEvent`

| `event.type` | 携带字段 | 触发时机 |
|---|---|---|
| `application.state.changed` | `from`、`to` | 应用状态机每次切换（如 `created` → `initializing` → `initialized` → `starting` → `running`） |
| `module.compiled` | `module` | `app.init()` 依赖图编译完成后，按拓扑顺序列出每个已编译模块 |
| `provider.instance.created` | `provider` | 容器构造并接管一个对象实例时（格式 `<Module>.<Token>`） |
| `provider.instance.disposed` | `provider` | 容器开始释放一个受管实例时 |
| `lifecycle.hook.failed` | `hook`、`provider`、`error` | `onModuleInit` / `onApplicationBootstrap` / `onApplicationReady` / `onReady` / `onApplicationShutdown` / `onModuleDestroy` / `dispose` 抛错时 |

:::info 与 `app.logger` 的自动桥接

即使你不传 `diagnostics` 回调，只要传入的 `logger` 级别为 `"debug"`，Core 也会自动把上述诊断事件以 `debug` 级别转发给 `logger`；只要 `logger.level !== "silent"`，`lifecycle.hook.failed` 始终会自动以 `error` 级别记录。详见 [日志系统 (Logger)](/guide/core/logger)。

:::

## 结构化错误体系：`AppError` 与 `ERROR_CODES`

`@sunx/core` 的所有框架异常都继承自 `AppError`，并携带不可变的只读属性 `code: AppErrorCode`。

**核心约定：业务代码、监控告警与测试断言应当判断 `error.code` 或 `instanceof`，永远不要用正则去解析人类可读的 `error.message`。** 错误消息措辞会持续改进，但 `ERROR_CODES` 中的错误码发布后永不重命名、永不复用。

```ts
import { AppError, ERROR_CODES, ShutdownTimeoutError } from "@sunx/core";

try {
  await app.close();
} catch (error) {
  if (error instanceof ShutdownTimeoutError) {
    // 等价于 error instanceof AppError && error.code === ERROR_CODES.ShutdownTimeout
    console.error(`Shutdown timed out during "${error.phase}" after ${error.timeout}ms`);
  } else if (error instanceof AppError) {
    console.error(`Core error [${error.code}]:`, error.message);
  }
}
```

### `@sunx/core` 完整错误码参考

| 错误码 | `ERROR_CODES` 键名 | 对应错误子类 | 说明 |
|---|---|---|---|
| `SWC2001` | `ProviderNotFound` | `ProviderNotFoundError` | 模块可见范围内找不到目标 Token |
| `SWC2002` | `ProviderRegistration` | `ProviderRegistrationError` | Provider 定义非法、重复注册、无效覆盖或 lazy 启动钩子 |
| `SWC2003` | `ModuleDefinition` | `ModuleDefinitionError` | 模块定义、导出边界或导入歧义错误 |
| `SWC2004` | `ModuleCircularDependency` | `ModuleCircularDependencyError` | 模块循环导入 |
| `SWC2005` | `CircularDependency` | `CircularDependencyError` | Provider 循环依赖 |
| `SWC2006` | `DependencyMetadata` | `DependencyMetadataError` | 构造依赖元数据缺失、版本不兼容或含 `unresolved` 参数 |
| `SWC2007` | `ProviderNotExported` | `ProviderNotExportedError` | 目标存在于已导入模块但未加入 `exports` |
| `SWC2008` | `ApplicationState` | `ApplicationStateError` | 非法应用状态转换或关闭后继续操作 |
| `SWC2009` | `Lifecycle` | `LifecycleError` | 生命周期钩子执行失败（保留 `hook`、`provider`、`cause`） |
| `SWC2010` | `ApplicationStartup` | `AppError` | `init()` / `start()` 阶段未归类异常的统一包装 |
| `SWC2011` | `ProviderCreation` | `ProviderCreationError` | 构造类或执行工厂函数失败（保留完整 `providerPath`） |
| `SWC2012` | `ScopeViolation` | `ScopeViolationError` | 缺少作用域、作用域已释放或 Singleton 捕获 Scoped |
| `SWC2014` | `ShutdownTimeout` | `ShutdownTimeoutError` | 关闭超过 `closeTimeout` 总时限（保留 `phase`、`timeout`） |
| `SWC2015` | `ProviderNotReady` | `ProviderNotReadyError` | 同步 `get()` 遇到异步工厂创建中或 Transient Provider |
| `SWC2016` | `InjectionContext` | `InjectionContextError` | 在类构造上下文之外调用了 `inject()` |
| `SWC2017` | `Config` | `ConfigError` | 配置文件读取、解析、键名安全、校验或 `getOrThrow()` 失败 |

全部 13 个包的错误码分段（`SXL1000`–`SXR11999`）请查阅 [错误码、事件与日志契约](/reference/conventions)。

## 下一步

- 了解如何用 OXC AST 插件彻底省去 `@Injectable(...)` 声明：[自动依赖注入 (Transform)](/guide/core/transform)
- 接入全链路结构化日志与指标追踪：[韧性与可观测全景](/ops/overview)
