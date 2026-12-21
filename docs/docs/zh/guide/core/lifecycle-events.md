# 生命周期事件

Sunx 把应用的启动、就绪、排空、销毁与超时收尾建模为一条确定性的状态机。无论是数据库连接池、后台队列消费者还是 HTTP 服务，都可以准确挂接到对应阶段，在初始化失败时自动回滚，在进程退出时按逆创建顺序体面释放资源。

> 本篇聚焦状态机、全部 5 个生命周期接口、`Disposable` 回退优先级、`createApp()` 与 `HttpFactory.create()` 的差异、`closeTimeout` 超时保护与外部资源所有权规则。关于 `Singleton` / `Scoped` / `Transient` 作用域与捕获依赖防护，请结合阅读 [注入作用域](/guide/core/scopes-and-lifecycle)。

## 应用状态机（7 态主流程 + `failed`）

`ApplicationState` 定义了 8 个合法状态：主流程严格按 **`created` → `initializing` → `initialized` → `starting` → `running` → `stopping` → `stopped`** 演进，任何初始化/启动失败或关闭超时都会转入终态 **`failed`**：

```mermaid
stateDiagram-v2
  [*] --> created
  created --> initializing: "init()"
  initializing --> initialized: "compile + eager + onModuleInit"
  initializing --> failed: "error (rollback)"
  initialized --> starting: "start() / listen()"
  starting --> running: "bootstrap + ready + onReady"
  starting --> failed: "error (rollback)"
  running --> stopping: "stop() / close()"
  stopping --> stopped: "shutdown / closeScopes / destroy"
  stopping --> failed: "ShutdownTimeoutError"
  created --> stopping: "close()"
  initialized --> stopping: "close()"
  failed --> stopping: "close()"
  stopped --> [*]
  failed --> [*]
```

| 状态 | 可触发的动作 | 说明 |
|---|---|---|
| `created` | `init()`、`close()` | `createApp()` 返回后的初始态；依赖图尚未编译 |
| `initializing` | （不可重入） | 加载配置、编译模块图、创建 eager Singleton 并依次执行 `onModuleInit()`；不可调用 `close()` |
| `initialized` | `start()`、`get()`、`resolve()`、`createScope()`、`module()`、`graph()`、`close()` | 初始化完成，可安全读取单例与依赖图快照；`HttpFactory.create()` 返回此状态 |
| `starting` | （不可重入） | 依次执行 `onApplicationBootstrap()` 与 `onApplicationReady()`；失败立即中止信号并回滚 |
| `running` | `stop()`、`close()`、全部解析与作用域 API | 所有 `bootstrap` 与 `ready` 钩子已成功，随后同步触发 `APPLICATION_LIFECYCLE.onReady()` |
| `stopping` | 并发 `close()` 复用同一 Promise | 正在执行 `shutdown`、`closeScopes` 或 `destroy`；已触发 `APPLICATION_LIFECYCLE.signal.abort()` |
| `stopped` | 幂等 `close()` | 资源释放完毕；不可重新 `init()` 或解析 Provider |
| `failed` | 幂等 `close()` | 初始化/启动失败（已自动回滚）或关闭超时（容器已标记关闭） |

## 5 个生命周期接口与 `Disposable` 的精确顺序

:::warning 作用域限制

生命周期钩子（`onModuleInit`、`onApplicationBootstrap`、`onApplicationReady`、`onApplicationShutdown`、`onModuleDestroy`）**只对容器创建并持有的 Singleton 实例生效**。`eager: false` 的 Lazy Singleton 不能实现前三个启动钩子（编译期抛出 `ProviderRegistrationError`）；`Scoped` / `Transient` 实例请使用 `Disposable`。

:::

| 阶段 | 接口 / 方法 | 执行时机 | 顺序 | 典型用途 |
|---|---|---|---|---|
| 1 | `OnModuleInit`（`onModuleInit()`） | `app.init()` 末期（全部 eager Singleton 构造后） | **创建顺序** | 依赖已就绪后的本地初始化、订阅 `EVENT_BUS`、注册内存索引 |
| 2 | `OnApplicationBootstrap`（`onApplicationBootstrap()`） | `app.start()` 第一阶段 | **创建顺序** | 连接外部服务、通过 `MODULES` 扫描路由/处理器、准备后台任务 |
| 3 | `OnApplicationReady`（`onApplicationReady()`） | `app.start()` 第二阶段（全部 `bootstrap` 成功后，且早于 `lifecycle.onReady()`） | **创建顺序** | 开启 HTTP 监听端口、启动定时器与队列消费者等依赖全部准备完毕的工作 |
| — | `APPLICATION_LIFECYCLE.onReady(cb)` | 状态切换为 `running` 之后 | **注册顺序（同步）** | 仅在完全就绪后启动后台循环；抛错会同步中止信号并触发启动回滚 |
| 4 | `OnApplicationShutdown`（`onApplicationShutdown()`） | `app.stop()` 或 `app.close()` 第一阶段 | **逆创建顺序** | 停止接受新流量、排空在途 HTTP 请求与活跃任务 |
| 5 | `ScopeContext.dispose()` | `app.close()` 第二阶段（`closeScopes`） | **逆创建顺序** | 自动清理尚未释放的活动作用域 |
| 6 | `OnModuleDestroy`（`onModuleDestroy()`） | `app.close()` 第三阶段（作用域释放后） | **逆创建顺序** | 释放模块级逻辑资源与取消后台句柄 |
| 7 | `Disposable`（`dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()`） | `app.close()` 末期（`OnModuleDestroy` 之后），或 `scope.dispose()` 时 | **逆创建顺序** | 关闭底层连接池、文件句柄与 Socket |

### `Disposable` 回退优先级规则

容器释放一个受管对象实例时，按以下严格优先级只选择并执行**一个**方法（`WeakSet` 确保同一实例至多释放一次）：

1. `instance.dispose()`（最高优先级，为主契约）
2. `instance[Symbol.asyncDispose]()`
3. `instance[Symbol.dispose]()`

这意味着：如果一个类同时实现了 `dispose()` 和 `[Symbol.asyncDispose]()`（例如支持 `await using` 独立使用），在容器关闭时**只会调用 `dispose()`**，不会重复释放两次。

```ts
import {
  Injectable,
  type Disposable,
  type OnApplicationBootstrap,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable()
export class DatabaseWorker
  implements
    OnModuleInit,
    OnApplicationBootstrap,
    OnApplicationReady,
    OnApplicationShutdown,
    OnModuleDestroy,
    Disposable
{
  onModuleInit() {
    // 1. app.init()：本地状态与订阅初始化
  }

  async onApplicationBootstrap() {
    // 2. app.start() 阶段 1：建立外部连接
  }

  onApplicationReady() {
    // 3. app.start() 阶段 2：所有依赖就绪后开始拉取任务
  }

  async onApplicationShutdown() {
    // 4. app.stop() / app.close()：停止接收新任务并等待在途工作排空
  }

  async onModuleDestroy() {
    // 5. app.close()（作用域已释放）：清理模块级状态
  }

  async dispose() {
    // 6. app.close() 末期：关闭底层连接池；优先级高于 Symbol.asyncDispose / Symbol.dispose
  }

  async [Symbol.asyncDispose]() {
    // 仅当未定义 dispose() 时作为回退钩子调用；仍可用于手动 `await using worker = ...`
    await this.dispose();
  }
}
```

### 错误汇总与重复调用保证

- `shutdown()`、`closeScopes()` 与 `destroy()` 阶段在单个实例抛错时不会中断后续实例清理，而是将全部错误收集为 `AggregateError` 抛出。
- `app.stop()` 只允许在 `running` 状态下调用一次；`app.close()` 是幂等的，多次并发调用共享同一个关闭 Promise。如果 `app.stop()` 仍在执行，`app.close()` 会先等待其落定，避免与销毁阶段并发冲突。

## `createApp()` vs `HttpFactory.create()`

| 能力 | `createApp(RootModule, opts)` | `HttpFactory.create(RootModule, opts)` |
|---|---|---|
| 返回状态 | `created`（未编译） | `initialized`（已自动执行 `app.init()`，失败自动 `close()`） |
| 触发 `start()` 的方式 | 手动调用 `await app.start()` | 调用 `await app.listen(port?)` 自动执行 `app.start()`（失败自动 `close()`） |
| 触发 `stop()` / `close()` | 手动调用 `await app.stop()` / `await app.close()` | `enableShutdownHooks()` / `shutdownHooks` 监听系统信号自动优雅 `close()` |
| `await using` 支持 | 支持（委托给 `close()`） | 支持（委托给 `close()`） |
| 适用场景 | Worker、CLI、队列消费者、精细控制测试 | HTTP / WebSocket / SSE 服务 |

```ts
// 方式 A：Core 原生手动编排（适合非 HTTP 进程与测试）
import { createApp } from "@sunxjs/core";
import { WorkerModule } from "./worker.module.ts";

await using app = createApp(WorkerModule, {
  closeTimeout: 10_000, // 整条关闭链路总时限（毫秒）
});
await app.init(); // 编译 + eager + onModuleInit
await app.start(); // onApplicationBootstrap + onApplicationReady + onReady
// ... 退出作用域时自动执行 close()（包含 shutdown → closeScopes → destroy）

// 方式 B：HTTP 应用工厂（适合生产 API 服务）
import { HttpFactory } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";

const httpApp = await HttpFactory.create(AppModule, {
  port: 3000,
  closeTimeout: 15_000,
  // 也可传数组 ["SIGTERM"] 或 { signals: ["SIGINT", "SIGTERM"], onAfterClose }
  shutdownHooks: true,
});
// 自动完成 start() 并绑定端口；收到 SIGINT / SIGTERM 时自动优雅 close()
await httpApp.listen();
```

此外，`@sunxjs/http` 还提供一步式入口 `serve(AppModule, { port: 3000, signals: true, application: { closeTimeout: 15_000 } })`，内部等价于 `HttpFactory.create()` + `listen()`。

:::tip 启动失败自动回滚

无论使用 `createApp()` 还是 `HttpFactory.create()`，只要 `init()` 或 `start()` 中任意异步工厂、生命周期钩子或 `onReady` 回调抛错，框架都会**同步中止 `APPLICATION_LIFECYCLE.signal`**、清理残留作用域、逆序销毁已创建的单例，并把状态置为 `failed`——同时保留原始根因错误（不会让回滚异常覆盖主错误）。

:::

## 关闭超时保护：`closeTimeout`

在 Kubernetes 等容器环境中，必须为停机流程设置硬上限，避免卡死的连接永远阻塞退出。给 `createApp()` 或 `HttpFactory.create()` 传入正数毫秒 `closeTimeout`（非法值立即抛 `RangeError`）：

```ts
import { createApp, ShutdownTimeoutError } from "@sunxjs/core";
import { AppModule } from "./app.module.ts";

const app = createApp(AppModule, {
  // 覆盖 running shutdown hooks → disposing scopes → destroying providers 三阶段总耗时
  closeTimeout: 10_000,
});

try {
  await app.close();
} catch (error) {
  if (error instanceof ShutdownTimeoutError) {
    // 使用结构化字段告警：phase 与 timeout（毫秒）
    console.error(`Shutdown timed out during "${error.phase}" after ${error.timeout}ms`);
  } else {
    throw error;
  }
}
```

- 超时后 `app.close()` 会抛出 `ShutdownTimeoutError`，其 `phase` 字段精准标明卡在哪一阶段：`"running shutdown hooks"`、`"disposing scopes"` 或 `"destroying providers"`。
- **绝不伪装成已停止**：发生 `ShutdownTimeoutError` 时，容器调用内部 `markClosed()` 阻断后续解析，状态转为 `failed`（而非 `stopped`）。
- 在 `finally` 块中，框架仍会解除容器引用、清理自动创建的事件总线，并尽力调用 `logger.flush?.()`。

## 外部资源所有权规则

容器遵循严格的“谁创建、谁释放”所有权边界：

| 资源来源 | 是否触发 `onModuleInit` 等钩子 | 是否自动调用 `dispose()` / `clear()` |
|---|---|---|
| 容器通过 `useClass` / `useFactory` 创建的 Singleton | 是（仅 eager 支持启动钩子） | 是，`app.close()` 逆序执行 |
| 容器在 `ScopeContext` 中创建的 Scoped / Transient | 否 | 仅当实现 `dispose()` / `Symbol.asyncDispose` / `Symbol.dispose` 时，随 `scope.dispose()` 释放 |
| **`useValue` 注册的外部对象 / 客户端** | **否** | **否，绝不自动关闭** |
| **外部传入的 `options.logger`** | **否** | **否**；关闭时仅尽力调用 `logger.flush?.()`，绝不关闭 Logger |
| **外部传入的 `options.events`** | **否** | **否**；仅容器默认创建的 `EventBus` 会在关闭时调用 `events.clear()` |
| **外部传入的预构建 `Config` 实例** | **否** | **否**（作为 `useValue` 注入） |

如果你通过 `useValue` 传入了一个外部数据库连接池或 Redis 客户端，请在外层入口脚本的 `finally` 中自行关闭它；或者改用 `useFactory` 把创建权交给容器并配合 `dispose()`。异步工厂的初始化与并发去重细节请参阅 [异步提供者](/guide/core/async-providers)。

## 下一步

- 使用标准 `AbortSignal` 把请求取消、超时与停机信号贯通全链路：[请求取消与超时](/guide/core/cancellation)
- 理解 `Singleton` / `Scoped` / `Transient` 边界与捕获依赖防护：[注入作用域](/guide/core/scopes-and-lifecycle)
- 了解异步工厂与惰性初始化机制：[异步提供者](/guide/core/async-providers)
