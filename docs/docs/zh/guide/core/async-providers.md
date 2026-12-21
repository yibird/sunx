# 异步提供者 (Async Providers)

真实后端应用的启动过程通常离不开异步 I/O：建立数据库连接池、连接 Redis、向配置中心拉取密钥、执行远端 JWKS 握手。`@sunxjs/core` 原生支持在 `FactoryProvider`（以及 `provideFactory()`）中返回 `Promise<T>`，并通过 `eager` 选项让你在**启动期零 await 热路径读取**与**按需延迟加载**之间自由权衡。

关于 `FactoryProvider`、`provideFactory()` 与资源归属的完整契约，请参阅 [自定义提供者](/guide/core/custom-providers)。

## 异步 `useFactory` 与 `provideFactory()`

只要 `useFactory` 返回 `Promise<T>`（例如使用 `async` 函数），容器就会在判定实例创建完成前自动 `await` 该 Promise，并将解析出的值绑定到 `provide` Token 上：

```ts
import { createToken, defineModule, provideFactory, type Disposable } from "@sunxjs/core";
import { AppConfig } from "./config.ts";

export interface DatabasePool extends Disposable {
  query<Row = unknown>(sql: string): Promise<Row[]>;
}

export const DB_POOL = createToken<DatabasePool>("db:pool");

export const DatabaseModule = defineModule({
  name: "DatabaseModule",
  providers: [
    provideFactory({
      provide: DB_POOL,
      inject: [AppConfig],
      // 返回 Promise<DatabasePool>：容器会自动等待握手完成再将实例交给下游依赖
      useFactory: async (config) => {
        const pool = await connectPool(config.values.database.url);
        await pool.query("SELECT 1");
        // 若 pool 实现了 dispose() / Symbol.asyncDispose / Symbol.dispose，会在关闭或启动回滚时自动释放
        return pool;
      },
    }),
  ],
  exports: [DB_POOL],
});
```

:::info 类构造函数始终是同步的

JavaScript 的 `new` 语法决定了 `useClass` 构造函数只能同步返回实例，容器也**不会**对 thenable 类实例做 Promise 解包。如果某个类需要异步初始化，请二选一：

1. 使用异步 `useFactory` / `provideFactory()` 完成异步连接后再返回实例；
2. 保持构造函数纯粹，把异步建连放进单例的 `onModuleInit()` 钩子中（详见 [生命周期事件](/guide/core/lifecycle-events)）。

:::

## `eager: true`（默认）与 `eager: false`（Lazy）

对于 `singleton` 作用域的异步工厂 Provider，可以通过 `eager` 精确控制何时触发异步创建：

| 行为维度 | `eager: true`（默认） | `eager: false`（Lazy） |
| --- | --- | --- |
| 触发创建时机 | `app.init()` 阶段按依赖拓扑顺序等待完成 | 跳过 `app.init()`，延迟到首次 `app.resolve()` / `scope.resolve()` |
| 上下游依赖解析 | 上游先就绪，再把真实值同步传给下游构造函数 / 工厂 | 若被某个 `eager: true` Provider 直接依赖，仍会在 `init()` 阶段被提前等待 |
| 热路径 `app.get(TOKEN)` | **零 `await` 同步读取**，无微任务开销 | 未就绪时立即抛出 `ProviderNotReadyError`；`resolve()` 完成后即可同步 `get()` |
| 并发首次解析 | 启动期已落定，不存在运行期首击并发 | 自动去重：共享同一个 `CREATING` 槽与 `Promise`，工厂只执行一次 |
| 失败行为 | 触发 `app.init()` 失败与逆序资源回滚 | 拒绝该次 `resolve()` 并清除槽位，后续 `resolve()` 可重试 |
| 启动期钩子 | 支持 `onModuleInit` 等钩子 | `useClass` 实现启动期钩子会直接抛 `ProviderRegistrationError` |

### 模式 1：`eager: true` —— 启动期就绪，热路径零 `await`

这是生产服务最推荐的默认模式。所有关键基础设施（数据库连接池、缓存客户端、远程密钥）都在 `app.init()` 结束前完成异步初始化：

```ts
import { createApp, createToken, defineModule, provideFactory } from "@sunxjs/core";

export interface JwksVerifier {
  verify(token: string): boolean;
}

export const JWKS_VERIFIER = createToken<JwksVerifier>("auth:jwks");

const AuthModule = defineModule({
  name: "AuthModule",
  providers: [
    provideFactory({
      provide: JWKS_VERIFIER,
      eager: true, // 默认值，可省略
      useFactory: async () => {
        const res = await fetch("https://auth.example.com/.well-known/jwks.json");
        const keys = await res.json();
        return {
          verify(token: string) {
            return token.length > 0 && keys !== undefined;
          },
        };
      },
    }),
  ],
  exports: [JWKS_VERIFIER],
});

const app = createApp(AuthModule);
await app.init(); // 已在此等待 JWKS 拉取完成

// 热路径直接同步读取，零 Promise / 微任务开销
const verifier = app.get(JWKS_VERIFIER);
verifier.verify("jwt-token");
```

### 模式 2：`eager: false` —— 按需延迟创建与并发去重

适合体积大、很少命中或仅在特定 CLI 子命令中使用的重型客户端：

```ts
import {
  createApp,
  createToken,
  defineModule,
  provideFactory,
  ProviderNotReadyError,
} from "@sunxjs/core";

export const REPORT_ENGINE = createToken<{ render(): string }>("report:engine");

let buildCount = 0;

const ReportModule = defineModule({
  name: "ReportModule",
  providers: [
    provideFactory({
      provide: REPORT_ENGINE,
      eager: false, // 跳过 app.init()，直到首次调用 resolve() 才启动异步工厂
      useFactory: async () => {
        buildCount += 1;
        await Bun.sleep(50);
        return { render: () => "pdf-bytes" };
      },
    }),
  ],
  exports: [REPORT_ENGINE],
});

const app = createApp(ReportModule);
await app.init(); // 此时 buildCount === 0

// 1. 同步调用尚未落定的 lazy 异步 Provider 会抛出 ProviderNotReadyError
try {
  app.get(REPORT_ENGINE);
} catch (error) {
  if (error instanceof ProviderNotReadyError) {
    // 首次触发时会保留 CREATING 槽，避免后续 resolve() 重复执行异步工厂
    console.warn(error.message);
  }
}

// 2. 并发首次 resolve() 会自动去重，共享同一个 Promise，异步工厂仅执行一次
const [a, b] = await Promise.all([
  app.resolve(REPORT_ENGINE),
  app.resolve(REPORT_ENGINE),
]);
console.log(a === b, buildCount); // true, 1

// 3. 落定之后，热路径即可安全使用同步 app.get()
const readyEngine = app.get(REPORT_ENGINE);
console.log(readyEngine.render()); // "pdf-bytes"
```

:::warning 为什么 `app.get()` 会抛出 `ProviderNotReadyError`？

同步 `app.get()` 绝不能阻塞事件循环等待 Promise。当它遇到尚未完成的 lazy 异步工厂时，有两种精确诊断信息：

- 首次同步触发且工厂返回 Promise：`"the factory returned a Promise"`（同时容器已将该 Promise 登记到 `CREATING` 槽，保证后续 `await app.resolve()` 不会二次执行工厂）。
- 已有异步创建正在进行中：`"an asynchronous creation is in progress"`。

:::

:::tip 失败后自动清除槽位，支持重试

对于 `eager: false` 的异步单例，如果某次 `await app.resolve(TOKEN)` 因瞬时网络抖动而失败（被包装为 `ProviderCreationError`），容器会自动移除该失败的 `CREATING` 槽位，**不会永久缓存已拒绝的 Promise**；下一次调用 `await app.resolve(TOKEN)` 会重新发起创建。

:::

## 启动失败回滚保证

在大型应用启动期间，往往会出现“数据库连接池和 Redis 都已建连成功，但排在后面的第三个异步 Provider 握手失败”的情况。如果没有自动回滚，进程会泄漏已打开的套接字或文件句柄。

`@sunxjs/core` 在 `app.init()` 的 `catch` 分支提供了确定性的**逆序自动回滚**：

1. 中止应用级 `APPLICATION_LIFECYCLE.signal` 并丢弃待执行的 `onReady` 回调；
2. 如果期间创建了活动 `ScopeContext`，先逆序释放全部作用域；
3. 等待容器内所有仍在途的异步创建 Promise 落定（`Promise.allSettled`）；
4. 若已有单例进入 `onModuleDestroy` 索引，按**逆创建顺序**调用 `onModuleDestroy()`；
5. 对所有已创建且实现了 `dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()` 的受管单例，按**逆创建顺序**自动释放；
6. 将应用状态置为 `"failed"`，并**原样抛出触发失败的原始 `AppError`**（例如 `ProviderCreationError`），回滚阶段本身的辅助错误不会掩盖真正的启动根因。

```ts
import {
  createApp,
  createToken,
  defineModule,
  provideFactory,
  ProviderCreationError,
  type Disposable,
} from "@sunxjs/core";

const disposed: string[] = [];

const DB = createToken<Disposable>("db");
const REDIS = createToken<Disposable>("redis");
const BROKEN_MQ = createToken<{ publish(): void }>("mq");

const InfraModule = defineModule({
  name: "InfraModule",
  providers: [
    provideFactory({
      provide: DB,
      useFactory: async () => ({
        async dispose() {
          disposed.push("db");
        },
      }),
    }),
    provideFactory({
      provide: REDIS,
      inject: [DB], // 依赖 DB，保证 DB 先创建、REDIS 后创建
      useFactory: async () => ({
        async dispose() {
          disposed.push("redis");
        },
      }),
    }),
    provideFactory({
      provide: BROKEN_MQ,
      inject: [REDIS],
      useFactory: async () => {
        throw new Error("RabbitMQ handshake refused");
      },
    }),
  ],
});

const app = createApp(InfraModule);

try {
  await app.init();
} catch (error) {
  console.log(error instanceof ProviderCreationError); // true
  console.log(disposed); // ["redis", "db"] —— 严格按逆创建顺序自动释放！
  console.log(app.state); // "failed"
}
```

## 下一步

- 了解 6 阶段生命周期、启动钩子与关闭超时控制：[生命周期事件](/guide/core/lifecycle-events)
- 掌握四种 `Provider<T>` 形态与资源归属规则：[自定义提供者](/guide/core/custom-providers)
- 区分 `singleton` / `scoped` / `transient` 边界：[注入作用域](/guide/core/scopes-and-lifecycle)
