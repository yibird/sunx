# 自定义提供者 (Custom Providers)

在大多数业务模块里，直接把类放进 `providers: [OrderService]` 就足够了。但当你需要绑定一个**接口抽象、外部预构建客户端、环境常量、异步初始化的 SDK、可选插件**，或者想把一个抽象 Token 指向已有实现类而不重复建实例时，就需要使用 `@sunxjs/core` 提供的完整 `Provider<T>` 对象形态。

关于模块封装边界、默认私有规则与依赖声明优先级，请先参阅 [模块可见性与边界](/guide/core/modules-and-di)。

## 四种 `Provider<T>` 形态总览

`Provider<T>` 是四个互斥对象形态的联合类型。编译器会在 `app.init()` 时校验每条 Provider：**只能指定 `useValue`、`useClass`、`useFactory`、`useAlias` 中的恰好一个**，且字段组合非法时立即抛出 `ProviderRegistrationError`。

| 类型 | 核心字段 | 允许的附加字段 | 实例创建方 | 是否执行生命周期钩子 / 自动释放 | 典型场景 |
| --- | --- | --- | --- | --- | --- |
| `ValueProvider<T>` | `provide`, `useValue` | 无（传 `scope`/`eager`/`inject` 会报错） | 外部 | 否（外部拥有） | 常量配置、预建连接、测试桩 |
| `ClassProvider<T>` | `provide`, `useClass` | `inject`, `scope`, `eager` | 容器 | 是（钩子仅限 `singleton`） | 用实现类满足抽象 Token、覆盖依赖列表 |
| `FactoryProvider<T>` | `provide`, `useFactory` | `inject`, `scope`, `eager` | 容器（支持 `async`） | 是（钩子仅限 `singleton`） | 异步握手、第三方 SDK、条件构造 |
| `AliasProvider<T>` | `provide`, `useAlias` | 无（继承目标 `scope`） | 目标 Provider | 由目标决定 | 抽象 Token 转发至已有单例，不新建实例 |

### 1. `ValueProvider`（`useValue`）

将已存在的对象、函数或原始值直接绑定到 Token 上。容器不会调用 `new`，也不会对该值做任何包装：

```ts
import { createToken, defineModule } from "@sunxjs/core";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
}

export const RETRY_POLICY = createToken<RetryPolicy>("http:retry-policy");
export const SERVICE_REGION = createToken<string>("app:region");

export const ConfigValuesModule = defineModule({
  name: "ConfigValuesModule",
  providers: [
    // 直接绑定字面量或只读对象；运行时始终返回同一引用
    { provide: SERVICE_REGION, useValue: "us-east-1" },
    {
      provide: RETRY_POLICY,
      useValue: Object.freeze({ maxAttempts: 3, baseDelayMs: 200 }),
    },
  ],
  exports: [SERVICE_REGION, RETRY_POLICY],
});
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | 是 | 类构造器、`TypedToken<T>`、普通 `symbol` 或 `string` |
| `useValue` | `T` | 是 | 直接暴露的外部值引用（允许 `undefined`、`null`、原始值或对象） |

### 2. `ClassProvider`（`useClass`）

由容器通过 `new` 构造指定类实例。模块的 `providers: [OrderService]` 简写完全等价于 `{ provide: OrderService, useClass: OrderService }`。当你想把一个抽象 Token 绑定到具体实现类、切换不同实现，或显式覆盖 `scope` / `eager` / `inject` 时，使用完整对象形式：

```ts
import { createToken, defineModule } from "@sunxjs/core";
import { AppConfig } from "./config.ts";

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
}

export const CACHE_STORE = createToken<CacheStore>("cache:store");

class MemoryCacheStore implements CacheStore {
  private readonly data = new Map<string, string>();
  constructor(private readonly config: AppConfig) {}

  async get(key: string) {
    return this.data.get(`${this.config.values.cache.namespace}:${key}`) ?? null;
  }

  async set(key: string, value: string) {
    this.data.set(`${this.config.values.cache.namespace}:${key}`, value);
  }
}

export const CacheModule = defineModule({
  name: "CacheModule",
  providers: [
    {
      provide: CACHE_STORE,
      useClass: MemoryCacheStore,
      // Provider 级 inject 优先级最高，会覆盖 @Injectable / static inject / Transform 元数据
      inject: [AppConfig],
      scope: "singleton", // 可选："singleton"（默认）| "scoped" | "transient"
      eager: true, // 默认 true；设为 false 仅对 singleton 有效，延迟到首次解析创建
    },
  ],
  exports: [CACHE_STORE],
});
```

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | 是 | — | 注册的 Token |
| `useClass` | `Constructor<T>` | 是 | — | 必须是可 `new` 的类构造器 |
| `inject` | `readonly ProviderDependency[]` | 否 | 读取类元数据 | 按参数顺序声明依赖，支持 `{ token, optional: true }`；长度不得少于 `useClass.length` |
| `scope` | `ProviderScope` | 否 | `"singleton"` | 实例复用边界：`"singleton"`、`"scoped"` 或 `"transient"` |
| `eager` | `boolean` | 否 | `true` | 仅限 `singleton`；`false` 表示首次解析时创建，且实现类不得包含启动期钩子 |

:::warning `eager: false` 不能与非 `singleton` 作用域或启动钩子混用

给 `scoped` / `transient` Provider 传 `eager`，或在 `eager: false` 的 `useClass` 类上实现 `onModuleInit` / `onApplicationBootstrap` / `onApplicationReady`，都会在 `app.init()` 阶段抛出 `ProviderRegistrationError`。

:::

### 3. `FactoryProvider`（`useFactory`）与 `provideFactory()`

当实例需要**动态分支逻辑、封装第三方 SDK 构造函数、读取多个依赖后拼装对象，或执行异步连接握手**时，使用 `FactoryProvider`。注意工厂函数内**不会**安装同步 `inject()` 上下文，所有依赖必须通过 `inject` 数组显式声明。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | 是 | — | 注册的 Token |
| `useFactory` | `(...deps: any[]) => T \| Promise<T>` | 是 | — | 同步或异步工厂；返回值若为 Promise 仅在工厂 Provider 中自动 `await` |
| `inject` | `readonly ProviderDependency[]` | 否 | `[]` | 按实参顺序传入工厂；长度不得少于 `useFactory.length` |
| `scope` | `ProviderScope` | 否 | `"singleton"` | 实例复用边界 |
| `eager` | `boolean` | 否 | `true` | 仅限 `singleton`；异步工厂的行为详见 [异步提供者](/guide/core/async-providers) |

直接写字面量对象 `{ provide, inject, useFactory }` 时，TypeScript 无法自动把 `inject` 数组元素类型反向推给 `useFactory` 参数。推荐使用零运行时开销的辅助函数 **`provideFactory()`**——它在运行时只原样返回入参对象（`return provider`），但在编译期会精确推导每一个参数（包括可选依赖的 `| undefined`）并核对返回值类型：

```ts
import { createToken, defineModule, LOGGER, provideFactory, type Logger } from "@sunxjs/core";
import { AppConfig } from "./config.ts";

export interface HttpClient {
  request(path: string): Promise<Response>;
}

export interface MetricsCollector {
  recordLatency(path: string, ms: number): void;
}

export const HTTP_CLIENT = createToken<HttpClient>("http:client");
export const METRICS = createToken<MetricsCollector>("observability:metrics");

export const HttpClientModule = defineModule({
  name: "HttpClientModule",
  providers: [
    // provideFactory 零运行时开销：参数 (config, logger, metrics) 全自动推导
    provideFactory({
      provide: HTTP_CLIENT,
      inject: [
        AppConfig,
        LOGGER,
        { token: METRICS, optional: true }, // 可选依赖会自动推导为 MetricsCollector | undefined
      ],
      useFactory: (config, logger, metrics) => {
        const baseUrl = config.values.http.prefix;
        return {
          async request(path: string) {
            const startedAt = performance.now();
            const res = await fetch(`${baseUrl}${path}`);
            const costMs = performance.now() - startedAt;
            // metrics 可能为 undefined，由 TypeScript 严格检查
            metrics?.recordLatency(path, costMs);
            logger.debug("Upstream request finished", { path, costMs, status: res.status });
            return res;
          },
        };
      },
    }),
  ],
  exports: [HTTP_CLIENT],
});
```

:::tip 何时选择异步 `useFactory`？

若工厂返回 `Promise<T>`（例如建连数据库或拉取远程公钥），容器会在 `eager: true`（默认）时于 `app.init()` 阶段按依赖顺序等待完成，并在失败时自动回滚已创建的资源。详见 [异步提供者](/guide/core/async-providers)。

:::

### 4. `AliasProvider`（`useAlias`）

当同一个实现类需要同时以**具体类 Token**和**抽象接口 Token**对外暴露时，不要再写一条 `{ provide: PAYMENT_GATEWAY, useClass: StripeGateway }`——那会构造出**两个**独立的 `StripeGateway` 实例。请使用 `useAlias`：

```ts
import { createToken, defineModule, Injectable } from "@sunxjs/core";

export interface PaymentGateway {
  charge(amountCents: number): Promise<string>;
}

export const PAYMENT_GATEWAY = createToken<PaymentGateway>("payment:gateway");

@Injectable()
export class StripeGateway implements PaymentGateway {
  async charge(amountCents: number) {
    return `stripe_${amountCents}`;
  }
}

export const PaymentModule = defineModule({
  name: "PaymentModule",
  providers: [
    // 只创建唯一一个 StripeGateway 实例
    StripeGateway,
    // 将抽象 Token 透明转发到 StripeGateway；绝不重复实例化，并继承目标的有效 scope
    { provide: PAYMENT_GATEWAY, useAlias: StripeGateway },
  ],
  exports: [PAYMENT_GATEWAY],
});
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | 是 | 新注册的别名 Token |
| `useAlias` | `InjectionToken<T>` | 是 | 目标 Token（必须在当前模块可见）；禁止自指或形成别名环，否则抛 `CircularDependencyError` |

:::info 作用域继承语义

`AliasProvider` 不能单独设置 `scope`、`eager` 或 `inject`，它会在编译期递归继承目标 Provider 的有效作用域。如果 `useAlias` 指向一个 `scoped` Provider，别名本身同样按 `scoped` 参与捕获依赖校验。

:::

## 类型化 Token 与编译期校验（`CheckedModule`）

`createToken<T>(description)` 在运行时只创建一个普通的 `Symbol(description)`，因此**即使两次调用传入相同字符串，也会得到完全不同的 Token**，彻底杜绝命名冲突：

```ts
import { createToken } from "@sunxjs/core";

export interface Clock {
  now(): Date;
}

export const CLOCK = createToken<Clock>("app:clock");
export const CLOCK_DUPLICATE = createToken<Clock>("app:clock");
// CLOCK === CLOCK_DUPLICATE 为 false
```

在 TypeScript 编译期，`createToken<T>()` 返回携带幽灵类型的 `TypedToken<T>`。`defineModule()` 和 `@Module()` 的参数都约束了 `CheckedModule<T>`，它会逐条核对 `providers` 数组中的每个类型化 Token（`TypedToken` 或类构造器），**无需等到运行 `app.init()`，`tsc` 就会直接报错**：

| Provider 形态 | `CheckedModule` 编译期检查规则 |
| --- | --- |
| `useValue` | `Value` 必须可赋值给目标 Token 类型 |
| `useClass` | 构造器实例类型 `Instance` 必须可赋值给目标 Token 类型 |
| `useFactory` | `Awaited<Result>` 必须可赋值给目标 Token 类型（兼容同步与 `Promise<T>`） |
| `useAlias` | 目标别名 Token 解析出的值类型必须可赋值给 `provide` Token 类型 |

```ts
import { createToken, defineModule } from "@sunxjs/core";

const PORT = createToken<number>("http:port");
const LABEL = createToken<string>("http:label");

defineModule({
  providers: [
    // ✅ 类型匹配：number 匹配 TypedToken<number>
    { provide: PORT, useValue: 3000 },

    // ❌ tsc 编译期直接报错：string 不能赋值给 number
    // { provide: PORT, useValue: "3000" },

    // ❌ tsc 编译期直接报错：异步工厂返回 Promise<number>，解包后不匹配 string
    // { provide: LABEL, useFactory: async () => 3000 },

    // ❌ tsc 编译期直接报错：别名目标 PORT 为 number，不匹配 LABEL 的 string
    // { provide: LABEL, useAlias: PORT },
  ],
});
```

## 可选依赖：`{ token, optional: true }`

当插件或横切能力（如指标上报、审计钩子、可选缓存）并非在每个部署拓扑中都存在时，可以在 Provider 级 `inject` 数组中使用 `OptionalDependency<T>` 对象 `{ token, optional: true }`：

```ts
import { createToken, defineModule, provideFactory } from "@sunxjs/core";

export interface Telemetry {
  track(event: string): void;
}

export const TELEMETRY = createToken<Telemetry>("app:telemetry");
export const ORDER_PROCESSOR = createToken<{ process(id: string): void }>("orders:processor");

export const OrdersModule = defineModule({
  name: "OrdersModule",
  providers: [
    provideFactory({
      provide: ORDER_PROCESSOR,
      // 当 TELEMETRY 在当前模块不可见（未注册或导入模块未导出）时，实参接收 undefined
      inject: [{ token: TELEMETRY, optional: true }],
      useFactory: (telemetry) => ({
        process(id: string) {
          telemetry?.track(`order.processed:${id}`);
        },
      }),
    }),
  ],
  exports: [ORDER_PROCESSOR],
});
```

:::warning 关键语义：缺席返回 `undefined`，但创建失败绝不吞没

- **仅在依赖不可见时回退为 `undefined`**：如果目标模块抛出了 `ProviderNotFoundError` 或 `ProviderNotExportedError`，可选依赖位置会被填为 `undefined`（且不会触发 `mocker` 兜底）。
- **已注册但创建失败时仍会传播异常**：如果 `TELEMETRY` 已注册且可见，但其构造函数或 `useFactory` 抛错，`app.init()` 依然会抛出 `ProviderCreationError`，不会静默伪装成“未配置”。
- **循环与作用域校验仍生效**：可见的可选依赖同样会进入依赖图，参与循环依赖和捕获依赖检查。

:::

## 资源所有权：`useValue` vs `useClass` / `useFactory`

理解“谁创建、谁释放”可以避免重复关闭共享连接池或漏关资源：

| 归属方 | Provider 类型 | 容器是否调用生命周期钩子 | 容器是否调用释放钩子 |
| --- | --- | --- | --- |
| **外部拥有** | `useValue` | 否 | **否**（由创建它的调用方自行关闭） |
| **容器拥有** | `useClass`、`useFactory` | 是（仅 `singleton` 实例） | **是**（实现任意释放方法即自动登记） |

对于容器拥有的实例，容器在销毁（`app.close()` / `scope.dispose()` / 启动失败回滚）时按以下**唯一优先级**读取并调用最高优先级的一个释放方法（不会重复释放）：

1. `dispose()`（推荐，实现 `Disposable` 接口）
2. `[Symbol.asyncDispose]()`
3. `[Symbol.dispose]()`

```ts
import { createToken, defineModule, provideFactory, type Disposable } from "@sunxjs/core";

export interface Pool extends Disposable {
  query(sql: string): Promise<unknown[]>;
}

export const DB_POOL = createToken<Pool>("db:pool");

// 场景 A：容器通过 useFactory 创建 → app.close() 会自动调用 pool.dispose()
export const ManagedDbModule = defineModule({
  name: "ManagedDbModule",
  providers: [
    provideFactory({
      provide: DB_POOL,
      useFactory: async () => {
        const pool = await openPool();
        return pool; // pool 实现了 dispose()，会被登记为容器受管资源
      },
    }),
  ],
  exports: [DB_POOL],
});

// 场景 B：外部已创建的连接通过 useValue 传入 → app.close() 绝不会关闭它
export function createExternalDbModule(externalPool: Pool) {
  return defineModule({
    name: "ExternalDbModule",
    providers: [{ provide: DB_POOL, useValue: externalPool }],
    exports: [DB_POOL],
  });
}
```

:::info 为什么 `useValue` 不自动释放？

因为 `useValue` 经常用于在多个 `Application` 实例之间共享同一个预热客户端，或在单元测试中注入被多个用例复用的内存替身。如果容器在 `app.close()` 时擅自关闭外部引用，会破坏调用方的所有权契约。

:::

## 导出自定义 Token 与测试覆盖

自定义 Token 和类 Token 一样，**默认仅在声明模块内部可见**。若要供其他模块注入，必须显式加入 `exports`。在集成测试中，你可以通过 `createApp()` 的 `overrides` 选项，或 `@sunxjs/testing` 的 `Test.createTestingModule()` 按 Token 在**原始声明处**替换实现，而无需复制模块树：

```ts
import { createApp } from "@sunxjs/core";
import { Test } from "@sunxjs/testing";
import { RootModule } from "./app.module.ts";
import { PAYMENT_GATEWAY, type PaymentGateway } from "./payment.module.ts";

const fakeGateway: PaymentGateway = {
  async charge() {
    return "tx_mock_001";
  },
};

// 方式 1：直接使用 @sunxjs/core 的 createApp(..., { overrides })
const app = createApp(RootModule, {
  overrides: [
    // 只影响当前 Application 实例；若 Token 未注册或重复覆盖会立即抛 ProviderRegistrationError
    { provide: PAYMENT_GATEWAY, useValue: fakeGateway },
  ],
});
await app.init();

// 方式 2：使用 @sunxjs/testing 的链式覆盖 API（支持 useValue / useClass / useFactory / useAlias）
const testApp = await Test.createTestingModule(RootModule)
  .overrideProvider(PAYMENT_GATEWAY)
  .useValue(fakeGateway)
  .compile();
```

## 下一步

- 深入异步工厂、并发去重、延迟加载与启动失败回滚：[异步提供者](/guide/core/async-providers)
- 掌握模块封装、可见性表与依赖声明优先级：[模块可见性与边界](/guide/core/modules-and-di)
- 理解 `singleton` / `scoped` / `transient` 与释放顺序：[注入作用域](/guide/core/scopes-and-lifecycle)
