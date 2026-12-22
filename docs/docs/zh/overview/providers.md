# 提供者

提供者（Provider）是 Sunx 依赖注入（DI）容器管理的核心单元——服务、仓储、控制器、配置对象以及工厂产出的客户端都属于 Provider。

## 为什么 Sunx 不依赖 `reflect-metadata`

传统 TypeScript DI 框架通常依赖 `experimentalDecorators`、`emitDecoratorMetadata` 与 `reflect-metadata` 在运行时读取构造参数类型。Sunx 刻意放弃了这套机制，原因如下：

- **遵循语言标准**：完全使用 TC39 Stage 3 标准装饰器，无需遗留编译器开关。
- **零隐式全局状态**：没有隐藏的全局元数据表，所有依赖关系都可显式检查和静态追踪。
- **兼容 Bun 单文件编译**：直接支持 `bun build --compile`，不会因为类型擦除丢失注入信息。

## 三种依赖声明方式

Sunx 提供三种互补的依赖声明方式，你可以按工程偏好自由选择，甚至在同一项目中混用。

### 1. 编译期/预加载 AST 推断：`@sunxjs/transform`（官方推荐）

官方推荐的依赖声明方式：启用 `@sunxjs/transform` 后，你只需要编写构造函数参数类型标注，省去重复的 `@Injectable(...)` 列表。它会在预加载或构建期通过 AST 自动写入 `Symbol.for("sunx:deps")` 元数据；对于接口或第三方类型等运行时不存在的 Token，使用 `Injected<typeof TOKEN>` 标记即可（运行时完全擦除）：

```toml
# bunfig.toml
preload = ["@sunxjs/transform/preload"]

[test]
preload = ["@sunxjs/transform/preload"]
```

```ts
// src/cats.service.ts（无需 @Injectable）
import { LOGGER, type Injected } from "@sunxjs/core";
import { CATS_REPOSITORY } from "./tokens.ts";

export class CatsService {
  // 类 Token 直接写类型；非类 Token 使用 Injected<typeof TOKEN>
  constructor(
    private readonly repo: Injected<typeof CATS_REPOSITORY>,
    private readonly logger: Injected<typeof LOGGER>,
  ) {}
}
```

配置方式与构建插件（`createTransformPlugin`）详见 [自动依赖注入（Transform）](/guide/core/transform)。

### 2. 显式声明：`@Injectable(...)` 或 `static readonly inject`

如果你希望零构建插件运行，可以直接按构造函数参数顺序把运行时 Token 传入 `@Injectable(...)`，或者声明静态属性 `static readonly inject`（遇到 ESM 循环引用 TDZ 时也可用 `static get inject()` getter）：

```ts
// src/cats.service.ts
import { createToken, Injectable, LOGGER, type Logger } from "@sunxjs/core";

export interface CatsRepository {
  findAll(): Promise<string[]>;
}
export interface CacheClient {
  get(key: string): Promise<string | null>;
}

export const CATS_REPOSITORY = createToken<CatsRepository>("cats:repo");
export const CACHE = createToken<CacheClient>("cats:cache");

// 方式 2A：装饰器显式声明（参数顺序与 constructor 一一对应）
@Injectable(CATS_REPOSITORY, LOGGER)
export class CatsService {
  constructor(
    private readonly repo: CatsRepository,
    private readonly logger: Logger,
  ) {}

  async list(): Promise<string[]> {
    this.logger.info("Listing cats");
    return this.repo.findAll();
  }
}

// 方式 2B：等价的静态属性声明（无需装饰器）
export class CatsSummaryService {
  static readonly inject = [CATS_REPOSITORY, LOGGER] as const;

  constructor(
    private readonly repo: CatsRepository,
    private readonly logger: Logger,
  ) {}
}
```

:::info 可选依赖的声明位置

`@Injectable(...)` 与 `static inject` **仅接受**运行时 `InjectionToken`（类、Symbol 或字符串）。如果某个依赖允许缺失（解析为 `undefined`），请在 Provider 定义对象的 `inject` 数组中使用 `{ token, optional: true }`：

```ts
// 在模块 providers 中声明可选依赖
{
  provide: CatsService,
  useClass: CatsService,
  // 若当前模块看不到 CACHE，则第二参数自动注入 undefined（但创建失败仍会抛出）
  inject: [CATS_REPOSITORY, { token: CACHE, optional: true }],
}
```

:::

### 3. 构造期逃生口：`inject(TOKEN)`

`inject(token)` 允许你在**类的构造函数体或字段初始化器**中同步读取当前模块可见的 Token。它只接受 **1 个参数** `token`：

```ts
// src/cats.service.ts
import { inject, Injectable, LOGGER } from "@sunxjs/core";
import { CATS_REPOSITORY } from "./tokens.ts";

// 仍需 @Injectable() 表明构造函数自身有 0 个声明参数
@Injectable()
export class CatsService {
  // 仅在容器同步构造实例期间有效
  private readonly repo = inject(CATS_REPOSITORY);
  private readonly logger = inject(LOGGER);

  list() {
    this.logger.info("Listing cats via field inject");
    return this.repo.findAll();
  }
}
```

:::warning 使用 `inject()` 的重要限制

- **不进入编译期依赖图**：通过 `inject()` 读取的依赖不会参与启动期的模块可见性、Scope 违规与循环依赖静态校验。
- **严格限制调用时机**：只能在容器**同步构造类实例期间**使用；在工厂函数、异步回调、请求处理器、或类方法内部调用都会抛出 `InjectionContextError`。
- **受限上下文**：异步创建、Transient 或缺少 Scoped 上下文时无法通过 `inject()` 解析对应依赖。

日常业务代码应**优先使用构造函数注入**（`@Injectable(...)`、`static inject` 或 `@sunxjs/transform`）；仅在接口适配、基类复用或无法修改构造签名的场景下把 `inject()` 作为逃生口。

:::

## 使用 `createToken<T>` 定义类型化 Token

接口和函数类型在运行时会被 TypeScript 擦除，无法直接作为 DI Token。使用 `createToken<T>(description)` 可以创建一个携带类型参数 `TypedToken<T>` 的唯一 `Symbol`：

```ts
// src/tokens.ts
import { createToken } from "@sunxjs/core";

export interface CatsRepository {
  findAll(): Promise<string[]>;
}

// 运行时是唯一的 Symbol；description 仅用于错误消息与诊断日志
export const CATS_REPOSITORY = createToken<CatsRepository>("cats:repo");
```

:::tip 同名描述不相等

`createToken("cats:repo")` 每次调用都会返回全新的 `Symbol`。两个不同文件即使传入相同的描述字符串，也不会是同一个 Token——请从共享模块导出同一个常量引用。

:::

## 四种 Provider 形态总览

在模块的 `providers` 数组中，除直接传入类构造器简写外，还支持四种对象形态（默认作用域为 `"singleton"` 且 `eager: true`）：

| 形态 | 写法示例 | 适用场景 |
| --- | --- | --- |
| **Class**（类简写 / `useClass`） | `CatsService` 或 `{ provide: CATS_REPOSITORY, useClass: MemoryCatsRepository, inject?, scope?, eager? }` | 常规服务、控制器，或将抽象 Token 映射到具体实现类 |
| **Value**（`useValue`） | `{ provide: CATS_CONFIG, useValue: { maxItems: 100 } }` | 静态配置、常量、外部已创建的对象或测试替身 |
| **Factory**（`useFactory` / `provideFactory`） | `provideFactory({ provide: CLIENT, inject: [Config], useFactory: (cfg) => createClient(cfg) })` | 需要计算逻辑、读取配置、支持异步初始化（返回 `Promise`）或包含 `{ token, optional: true }` |
| **Alias**（`useAlias`） | `{ provide: LEGACY_REPO, useAlias: CATS_REPOSITORY }` | 将旧 Token 转发到已注册的目标 Provider，不创建额外实例并继承目标 Scope |

:::tip `provideFactory` 的零开销类型推导

从 `@sunxjs/core` 导入 `provideFactory(...)` 可以在零运行时开销下，自动根据 `inject` 元组推导 `useFactory` 参数类型（含可选依赖为 `T | undefined`），并在编译期校验返回值是否匹配 `provide` Token。

:::

### 场景 1：Class（类简写 / `useClass`）

**适用场景**：注册常规业务服务、控制器；或者把抽象接口 Token 映射到具体实现类（方便按环境切换实现，或在模块级覆盖 `inject` / `scope` / `eager`）。

```ts
// src/cats.module.ts
import { defineModule, Injectable } from "@sunxjs/core";
import { CATS_REPOSITORY, CatsService, type CatsRepository } from "./cats.service.ts";

@Injectable()
export class MemoryCatsRepository implements CatsRepository {
  async findAll(): Promise<string[]> {
    return ["Milo", "Luna"];
  }
}

export const CatsModule = defineModule({
  name: "CatsModule",
  providers: [
    // 类简写：等价于 { provide: CatsService, useClass: CatsService }
    CatsService,
    // 对象写法：将抽象 Token 映射到具体实现类
    {
      provide: CATS_REPOSITORY,
      useClass: MemoryCatsRepository,
      scope: "singleton", // 可选："singleton"（默认）| "scoped" | "transient"
      eager: true, // 默认 true；设为 false 仅对 singleton 有效
    },
  ],
  exports: [CatsService],
});
```

### 场景 2：Value（`useValue`）

**适用场景**：注入静态配置对象、常量、外部已经创建好的客户端实例，或在单元测试中注入内存替身。容器不会调用 `new`，也不会在 `app.close()` 时释放外部传入的值。

```ts
// src/cats.config.ts
import { createToken, defineModule } from "@sunxjs/core";

export interface CatsConfig {
  readonly maxItems: number;
}

export const CATS_CONFIG = createToken<CatsConfig>("cats:config");

export const CatsConfigModule = defineModule({
  name: "CatsConfigModule",
  providers: [
    {
      provide: CATS_CONFIG,
      useValue: { maxItems: 100 },
    },
  ],
  exports: [CATS_CONFIG],
});
```

### 场景 3：Factory（`useFactory` / `provideFactory`）

**适用场景**：创建过程需要动态计算逻辑、读取其他依赖配置、封装第三方 SDK 初始化、执行异步连接（返回 `Promise`），或者需要声明可选依赖 `{ token, optional: true }`。

```ts
// src/cats.client.ts
import { createToken, defineModule, provideFactory } from "@sunxjs/core";
import { CACHE } from "./cats.service.ts";
import { CATS_CONFIG } from "./cats.config.ts";

export interface CatsClient {
  fetchList(): Promise<string[]>;
}

export const CATS_CLIENT = createToken<CatsClient>("cats:client");

export const CatsClientModule = defineModule({
  name: "CatsClientModule",
  providers: [
    provideFactory({
      provide: CATS_CLIENT,
      inject: [
        CATS_CONFIG,
        { token: CACHE, optional: true }, // 不可见时推导为 CacheClient | undefined
      ],
      // 也支持 async useFactory: async (config, cache) => { ... }
      useFactory: (config, cache) => ({
        async fetchList() {
          const cached = await cache?.get("cats:all");
          if (cached) return JSON.parse(cached) as string[];
          return [`limit:${config.maxItems}`];
        },
      }),
    }),
  ],
  exports: [CATS_CLIENT],
});
```

### 场景 4：Alias（`useAlias`）

**适用场景**：将旧 Token 兼容转发到新 Provider，或让同一个实现类同时以具体类 Token 和抽象 Token 对外暴露。`useAlias` **不会创建新实例**，并自动继承目标 Provider 的 `scope`（而用 `useClass` 指向同一个类则会多创建一份实例）。

```ts
// src/cats.alias.ts
import { createToken, defineModule } from "@sunxjs/core";
import { CATS_REPOSITORY, type CatsRepository } from "./cats.service.ts";
import { MemoryCatsRepository } from "./cats.module.ts";

export const LEGACY_CATS_REPOSITORY = createToken<CatsRepository>("cats:legacy-repo");

export const CatsAliasModule = defineModule({
  name: "CatsAliasModule",
  providers: [
    { provide: CATS_REPOSITORY, useClass: MemoryCatsRepository },
    // 复用同一个实例，不重复构造
    { provide: LEGACY_CATS_REPOSITORY, useAlias: CATS_REPOSITORY },
  ],
  exports: [CATS_REPOSITORY, LEGACY_CATS_REPOSITORY],
});
```

有关这四种形态的更多进阶用法（如编译期类型校验、资源所有权、测试覆盖）、`eager: false` 延迟创建与作用域规则（`singleton` / `scoped` / `transient`），请参阅 [自定义提供者](/guide/core/custom-providers) 与 [注入作用域](/guide/core/scopes-and-lifecycle)。
