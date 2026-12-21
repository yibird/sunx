# 核心概念

刚接触 Sunx 时，你可能会看到 **Module**、**Provider**、**Token**、**Scope**、**Lifecycle**、**DynamicModule** 这些名词。它们听起来很学术，但本质上都在解决同一个问题：**随着后端项目变大，如何让代码拆分清晰、依赖不乱、启动有序、停机不丢数据？**

这一页不讲抽象理论，我们用最直白的话和可直接运行的 示例，一次性带你吃透 Sunx 的 **6 个核心概念**。

---

## 概念关系总览

如果把一个后端应用想象成一家**餐厅**：

```text
Application（整家餐厅）
├── Module（各个部门：后厨模块、收银模块、配送模块）
│    ├── Provider（部门里的员工和设备：厨师、烤炉、收银机）
│    ├── Token（取东西的“凭条”：凭“主键”拿到对应的对象）
│    └── exports（对外窗口：只有放到窗口上的东西，别的部门才能借用）
├── Scope（东西归谁用：全店共用 Singleton / 每桌一份 Scoped / 用完即扔 Transient）
└── Lifecycle（营业流程：开店备料 init → 正式接客 start → 关门清场 close）
```

下面逐个拆解，每个复杂点都配一段可直接运行的 示例。

---

## 1. 依赖注入（DI）与 Provider

### 设计动机

没有依赖注入时，你写一个业务服务往往要层层手动 `new`：

```ts
// 传统手写方式：一旦底层多加一个参数，所有调用处全要改
const config = loadMyConfig();
const db = new Database(config.dbUrl);
const userRepo = new UserRepository(db);
const emailClient = new EmailClient(config.smtp);
const orderService = new OrderService(userRepo, emailClient);
```

而在 Sunx 中，你只需要声明**“我需要谁”**，容器在启动时会自动按依赖顺序帮你创建并组装好。每个交给容器管理的对象（类、常量、工厂函数等）都叫做一个 **Provider（提供者）**。

### 最小可运行 示例

```ts
// demo-di.ts — 运行命令：bun run demo-di.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

@Injectable()
class TaxCalculator {
  calc(amount: number) {
    return Math.round(amount * 0.1);
  }
}

// 声明 OrderService 依赖 TaxCalculator
@Injectable(TaxCalculator)
class OrderService {
  constructor(private readonly tax: TaxCalculator) {}

  quote(amount: number) {
    const tax = this.tax.calc(amount);
    return { subtotal: amount, tax, total: amount + tax };
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [TaxCalculator, OrderService],
});

const app = createApp(AppModule);
await app.init();

const orders = app.get(OrderService);
console.log(orders.quote(100)); // { subtotal: 100, tax: 10, total: 110 }

await app.close();
```

### `@Injectable(...)` 装饰器的作用

在 Sunx（零 `reflect-metadata`）中，TypeScript 编译后的运行时代码里不存在构造函数参数类型信息，因此 `@Injectable(...dependencies)` 的核心职责是**显式声明当前类的构造依赖列表**：

- **写入静态依赖表**：等价于在类上定义不可枚举的只读 `static inject = [...]`，按**构造函数参数顺序**告诉容器在 `new OrderService(...)` 时该传入哪些依赖。
- **同时支持必选与可选依赖**：参数可以是类、Token（如 `createToken()`），也可以是 `{ token, optional: true }`（不可见时传入 `undefined`）。
- **编译期类型校验**：通过 `ResolvedDependencies<D>` 在 TypeScript 编译期核对装饰器参数列表与 `constructor(...)` 参数类型是否一一对应，漏传或顺序写错会直接报错。
- **仅声明依赖，不负责注册**：它不会把类自动加入容器，仍需将类放入模块的 `providers: [...]` 中。
- **无依赖类**：像 `TaxCalculator` 这样无构造参数的类，写 `@Injectable()` 会明确标记为空依赖表 `[]`（对于无构造参数的类也可直接省略，框架通过 `isProvablyZeroArgClass` 自动识别）。

:::tip 不想手写 `@Injectable(...)`？

开启可选的 [自动依赖注入 (Transform)](/guide/core/transform) 后，框架会在加载代码时自动分析构造函数参数类型，上面的 `@Injectable(...)` 可以完全省略。

:::

---

## 2. Token（令牌）：非类对象与多实例的类型标识

### 使用 Token 的场景

刚才的例子里，直接用类名 `TaxCalculator` 就能当“取件码”。但遇到下面两种真实情况，类名就不够用了：

1. **你想注入的不是类**，而是一个接口（TypeScript 接口在运行时会被擦除）、配置对象或第三方 SDK 实例（比如 `Bun.RedisClient`）。
2. **同一个类有两个不同用途的实例**，比如「主库 Redis」和「缓存 Redis」。

这时用 `createToken<类型>("名称")` 创建一张**带类型信息的唯一凭条**即可。

### 复杂场景 示例：同时注入两个不同用途的 Redis

```ts
// demo-token.ts — 运行命令：bun run demo-token.ts
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";

interface CacheClient {
  get(key: string): string | undefined;
}

// 用两个不同的 Token 区分同一接口的两个实例
const SESSION_REDIS = createToken<CacheClient>("app:redis:session");
const PRODUCT_REDIS = createToken<CacheClient>("app:redis:product");

@Injectable(SESSION_REDIS, PRODUCT_REDIS)
class CheckoutService {
  constructor(
    private readonly sessionRedis: CacheClient,
    private readonly productRedis: CacheClient,
  ) {}

  summary(sessionId: string, sku: string) {
    return {
      user: this.sessionRedis.get(sessionId),
      price: this.productRedis.get(sku),
    };
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [
    { provide: SESSION_REDIS, useValue: { get: (k) => `user-of-${k}` } },
    { provide: PRODUCT_REDIS, useValue: { get: (k) => `price-of-${k}` } },
    CheckoutService,
  ],
});

const app = createApp(AppModule);
await app.init();
console.log(app.get(CheckoutService).summary("s1", "sku-99"));
// { user: "user-of-s1", price: "price-of-sku-99" }
await app.close();
```

---

## 3. Module（模块）：默认私有，显式导出

### 模块边界的必要性

当项目长到 50 个服务类时，如果没有边界，订单代码可能会直接去调用户模块的内部数据库表（`UserRepository`），久而久之变成一团谁都不敢改的“大泥球”。

Sunx 的规则非常干净：
- 每个模块里的 `providers` **默认都是私有的**（只给本模块自己用）。
- 只有明确写进 `exports` 的服务，其他 `imports` 了该模块的模块才能注入。
- 如果模块 A 偷偷注入了模块 B 未导出的私有类，**应用在 `app.init()` 启动阶段就会当场报错**（`ProviderNotExportedError`），把耦合扼杀在上线前。

### 完整双模块 示例（展示私有限制与正确导出）

```ts
// demo-module.ts — 运行命令：bun run demo-module.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

// --- 用户模块 ---
@Injectable()
class UserRepository {
  // 私有数据层，不希望外部直接操作
  findName(id: string) {
    return id === "u1" ? "Ada" : "Guest";
  }
}

@Injectable(UserRepository)
class UserService {
  constructor(private readonly repo: UserRepository) {}
  getDisplayName(id: string) {
    return this.repo.findName(id);
  }
}

const UsersModule = defineModule({
  name: "UsersModule",
  providers: [UserRepository, UserService],
  exports: [UserService], // 只对外暴露 UserService，隐藏 UserRepository
});

// --- 订单模块 ---
@Injectable(UserService) // ✅ 可以注入：UsersModule 导出了 UserService
// @Injectable(UserRepository) // ❌ 启动报错 ProviderNotExportedError：UserRepository 未被导出！
class OrderService {
  constructor(private readonly users: UserService) {}
  greetBuyer(userId: string) {
    return `你好，${this.users.getDisplayName(userId)}，订单已确认！`;
  }
}

const OrdersModule = defineModule({
  name: "OrdersModule",
  imports: [UsersModule], // 显式声明依赖 UsersModule
  providers: [OrderService],
  exports: [OrderService],
});

// --- 根模块 ---
const RootModule = defineModule({
  name: "RootModule",
  imports: [OrdersModule],
});

const app = createApp(RootModule);
await app.init();
console.log(app.get(OrderService).greetBuyer("u1"));
// 你好，Ada，订单已确认！
await app.close();
```

---

## 4. Scope（作用域）：对象的“存活时间与共享范围”

不是所有对象都适合全局共用一份。Sunx 提供三种作用域：

| 作用域 | 存活周期 | 典型例子 |
|---|---|---|
| **`singleton`（默认）** | 整个应用共享同一份实例，直到 `app.close()` 销毁 | 数据库连接池、Redis 客户端、无状态 Service |
| **`scoped`** | 每个独立作用域（如单次 HTTP 请求、单个队列任务）创建一份，作用域结束自动 `dispose()` | 当前请求的事务句柄、请求级数据缓存 |
| **`transient`** | 每次被注入或解析都 `new` 一个全新实例 | 临时构造器、独立状态机 |

### 复杂场景：单例依赖 `scoped` 的作用域泄漏风险

想象一下：如果全局唯一的 `OrderService`（`singleton`）在构造函数里直接注入了“当前请求的数据库事务 `RequestTx`（`scoped`）”，那么**第一个请求的事务就会被永久粘死在 `OrderService` 里，第二个请求进来会串号甚至崩溃**！

Sunx 在 `app.init()` 启动期会直接拦截这种危险依赖（抛出 `ScopeViolationError`）。正确做法是在独立作用域里解析 `scoped` 服务，或让依赖它的服务本身也标记为 `scope: "scoped"`：

```ts
// demo-scope.ts — 运行命令：bun run demo-scope.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

@Injectable()
class RequestTx {
  readonly txId = `tx_${Math.random().toString(36).slice(2, 7)}`;

  dispose() {
    // 请求/作用域结束时自动触发，无需手动清理
    console.log(`释放事务 ${this.txId}`);
  }
}

@Injectable(RequestTx)
class CheckoutHandler {
  constructor(private readonly tx: RequestTx) {}
  run(orderId: string) {
    return `订单 ${orderId} 使用独立事务 ${this.tx.txId}`;
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [
    { provide: RequestTx, useClass: RequestTx, scope: "scoped" },
    { provide: CheckoutHandler, useClass: CheckoutHandler, scope: "scoped" },
  ],
});

const app = createApp(AppModule);
await app.init();

// 模拟两个并发 HTTP 请求各自拥有独立作用域（@sunxjs/http 会自动为你创建并销毁请求作用域）
for (const orderId of ["ord_1", "ord_2"]) {
  await using scope = app.createScope("request");
  const handler = await scope.resolve(CheckoutHandler);
  console.log(handler.run(orderId));
}
// 输出：
// 订单 ord_1 使用独立事务 tx_xxxxx
// 释放事务 tx_xxxxx
// 订单 ord_2 使用独立事务 tx_yyyyy
// 释放事务 tx_yyyyy

await app.close();
```

---

## 5. Lifecycle（生命周期）：有序启动、优雅停机

后端服务最怕两件事：
1. **还没连上数据库就开始接收 HTTP 流量**（启动瞬间大量 500）。
2. **发版重启时直接杀进程**，导致正在处理的支付请求被拦腰截断、内存里的日志还没落盘。

Sunx 把应用的一生拆成清晰的 4 个阶段，并按**依赖顺序初始化、相反顺序销毁**：

```text
1. app.init()   ──▶ 加载配置 → 编译检查依赖图 → 创建单例 → 调 onModuleInit()（连库、预热）
2. app.start()  ──▶ 调 onApplicationBootstrap() → 调 onApplicationReady()（开始监听端口、启动定时/队列消费）
3. 运行中        ──▶ 处理 HTTP 请求、后台任务...
4. app.close()  ──▶ 调 onApplicationShutdown()（停止接新请求、等在途请求完成）
                ──▶ 关闭所有活跃 Scope → 调 onModuleDestroy() / dispose()（关连接池）
                ──▶ 自动 flush 日志缓冲
```

### 完整 示例：模拟数据库连接池的启动与优雅关闭

```ts
// demo-lifecycle.ts — 运行命令：bun run demo-lifecycle.ts
import {
  createApp,
  defineModule,
  Injectable,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable()
class DatabasePool implements OnModuleInit, OnModuleDestroy {
  connected = false;

  async onModuleInit() {
    console.log("1. [onModuleInit] 正在建立数据库连接池...");
    this.connected = true;
  }

  async onModuleDestroy() {
    console.log("4. [onModuleDestroy] 业务已全部排空，安全关闭数据库连接池");
    this.connected = false;
  }
}

@Injectable(DatabasePool)
class WorkerRunner implements OnApplicationReady, OnApplicationShutdown {
  constructor(private readonly db: DatabasePool) {}

  onApplicationReady() {
    console.log(`2. [onApplicationReady] 数据库就绪=${this.db.connected}，开始拉取任务`);
  }

  async onApplicationShutdown() {
    console.log("3. [onApplicationShutdown] 停止拉取新任务，等待手头任务收尾...");
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [DatabasePool, WorkerRunner],
});

const app = createApp(AppModule);
await app.init();
await app.start();
await app.close();
// 输出严格按 1 → 2 → 3 → 4 顺序执行！
```

---

## 6. 内置 4 大全局 Token 与 `forRoot` / `forRootAsync`

### 四个内置 Token

无需手动导入任何模块，在项目的任意模块里都可以直接注入这 4 个内置 Token：

| 内置 Token | 拿到什么 | 常见用途 |
|---|---|---|
| `Config` / `AppConfig` | `Config<T>` | 强类型读取配置文件与环境变量（`config.values.http.port` / `config.get("http.port")`） |
| `LOGGER` | `Logger` | 输出结构化日志（传入 `@sunxjs/logger` 后自动全框架生效） |
| `EVENT_BUS` | `EventBus` | 进程内发布/订阅领域事件（如 `order.created`） |
| `APPLICATION_LIFECYCLE` | `ApplicationLifecycle` | 监听 `onReady()` 或获取停机取消信号 `signal` |

### `forRoot` 与 `forRootAsync` 的设计动机

你会发现 Sunx 的所有功能模块（`HttpModule`、`CacheModule`、`QueueModule`、`StorageModule`、`EmailModule`、`LoggerModule` 等）都长得一模一样：

- **`XxxModule.forRoot(options)`**：配置在写代码时就已知（适合快速开发、测试或静态参数）。
- **`XxxModule.forRootAsync({ inject: [AppConfig], useFactory })`**：配置要等到启动时从强类型 `AppConfig`（或 `Config` / 其他模块 Provider）动态算出后再构造（**生产环境首选**）。

### 对比：`forRoot` 与 `forRootAsync`

```ts
import { defineModule } from "@sunxjs/core";
import { CacheModule } from "@sunxjs/cache";
import { HttpModule } from "@sunxjs/http";
import { AppConfig } from "./config.ts";

// 方式 1：静态配置 —— 直接写死参数，最省事
const DevModule = defineModule({
  name: "DevModule",
  imports: [
    CacheModule.forRoot({ local: { maxEntries: 5_000 } }),
    HttpModule.forRoot({ prefix: "/api", server: { port: 3000 } }),
  ],
});

// 方式 2：异步动态配置 —— 注入强类型 AppConfig，直接读取已校验属性
const ProdModule = defineModule({
  name: "ProdModule",
  imports: [
    CacheModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        local: {
          maxEntries: config.values.cache.maxEntries,
          defaultTtl: config.values.cache.defaultTtlMs,
        },
      }),
    }),
    HttpModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        prefix: config.values.http.prefix,
        server: { port: config.values.http.port },
      }),
    }),
  ],
});
```

---

## 核心概念参考

| 概念 | 一句话记忆 | 深入阅读 |
|---|---|---|
| **Provider & Token** | 交给容器管理的对象 + 它的取件凭条 | [模块边界与依赖注入](/guide/core/modules-and-di) |
| **Module** | 带私有边界的业务隔间，`exports` 才对外可见 | [模块边界与依赖注入](/guide/core/modules-and-di) |
| **Scope** | `singleton` 全应用共享、`scoped` 按请求隔离、`transient` 每次新建 | [作用域与生命周期](/guide/core/scopes-and-lifecycle) |
| **Lifecycle** | 先连依赖再接客，先停接客再关连接 | [作用域与生命周期](/guide/core/scopes-and-lifecycle) |
| **Config** | 多环境文件 + 环境变量覆盖 + 启动期 Schema 校验 | [配置管理](/guide/core/configuration) |
| **Transform** | 可选编译插件，省去手写 `@Injectable(...)` | [自动依赖注入 (Transform)](/guide/core/transform) |

## 下一步

- 深入了解四种 Provider 形态、测试 `overrides` 与常见报错排查：[模块边界与依赖注入](/guide/core/modules-and-di)
- 掌握多环境配置文件与环境变量校验：[配置管理](/guide/core/configuration)
- 直接动手写 HTTP 接口：[HTTP 架构总览](/web/overview)
