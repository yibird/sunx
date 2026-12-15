# 自动依赖注入 (Transform)

在前面的章节里，我们通过 `@Injectable(DepA, DepB)` 或 `static inject = [DepA, DepB]` 显式声明构造依赖。这种写法零工具链成本，但当一个大型服务拥有上百个 Service、Repository 和 Controller 时，维护两遍参数列表（构造函数签名写一遍、`@Injectable(...)` 再写一遍）难免显得繁琐。

`@sunxjs/transform` 是 Sunx 提供的**可选编译期 / 加载期 AST 插件**：它使用高性能的 Rust 解析器 **`oxc-parser`** 分析 TypeScript 类构造函数，直接生成 `@sunxjs/core` 可读的静态元数据——**全程零 `reflect-metadata`、零 `experimentalDecorators`、且生产构建产物不依赖 `@sunxjs/transform` 或 OXC。**

## 工作原理：AST 转换前后对比

`@sunxjs/transform` 会在 Bun 加载 `.ts` / `.tsx` 源码或执行 `Bun.build` 时扫描模块顶层的具名 `class` 声明（自动跳过 `node_modules`、`.d.ts` 以及不含 `class` 关键字的文件）。

### 转换前的 TypeScript 源码

```ts
import { createToken, LOGGER, type Injected } from "@sunxjs/core";
import { AppConfig } from "./config.ts";
import { OrderRepository } from "./repository.ts";

export const TAX_RATE = createToken<number>("orders:taxRate");

export class OrderService {
  constructor(
    private readonly repo: OrderRepository,
    private readonly logger: Injected<typeof LOGGER>,
    private readonly config: AppConfig,
    private readonly taxRate: Injected<typeof TAX_RATE>,
  ) {}
}
```

### `@sunxjs/transform` 在类声明后追加的元数据（v1 协议）

```ts
if (globalThis.Object.isExtensible(OrderService))
  globalThis.Object.defineProperty(OrderService, globalThis.Symbol.for("sunx:deps"), {
    configurable: true,
    value: () => ({
      version: 1,
      dependencies: [
        { kind: "token", index: 0, token: OrderRepository },
        { kind: "token", index: 1, token: LOGGER },
        { kind: "token", index: 2, token: AppConfig },
        { kind: "token", index: 3, token: TAX_RATE },
      ],
    }),
  });
```

注意几个精巧的设计细节：

- **延迟求值（Lazy Thunk）**：`value` 是一个函数而非立即求值的数组，因此**即使参数引用了同文件下方才声明的类或 Token**，也不会触发 JavaScript TDZ（暂时性死区）报错。
- **不破坏非 DI 类**：写元数据前会检查 `Object.isExtensible(Cls)`，即使你用装饰器冻结了某个普通工具类，模块加载也不会报错。
- **零运行时 OXC 依赖**：`@sunxjs/core` 只读取 `Symbol.for("sunx:deps")`，本身完全不引入 `oxc-parser`。

## 安装与配置

将 `@sunxjs/transform` 安装为开发依赖：

```bash
bun add -d @sunxjs/transform
```

### 方式 1：开发与测试使用 `bunfig.toml` Preload

在项目根目录创建或更新 `bunfig.toml`：

```toml
# 运行源码时自动启用（bun run src/main.ts）
preload = ["@sunxjs/transform/preload"]

# 关键：Bun 要求 bun test 的 preload 必须单独在 [test] 段声明！
[test]
preload = ["@sunxjs/transform/preload"]
```

:::warning 不要漏掉 `[test]` 段的 `preload`！

Bun 在执行 `bun test` 时**不会**自动继承顶层的 `preload`。如果忘记在 `[test]` 下配置 `preload = ["@sunxjs/transform/preload"]`，测试运行到未手写 `@Injectable` 的类时就会抛出 `DependencyMetadataError`。

:::

你也可以在单次命令中临时启用：

```bash
bun --preload @sunxjs/transform/preload ./src/main.ts
```

### 方式 2：生产打包使用 `createTransformPlugin()`

生产构建推荐通过 `Bun.build` 一次性把元数据编译进最终 JS 产物。**编译完成的 JS 不再需要任何 preload，也不用把 `@sunxjs/transform` 打入生产容器镜像！**

```ts
// scripts/build.ts
import { createTransformPlugin } from "@sunxjs/transform";

const result = await Bun.build({
  entrypoints: ["./src/main.ts"],
  outdir: "./dist",
  target: "bun",
  plugins: [
    createTransformPlugin({
      // 可选：用正则限定需要转换的应用源码路径；同一路径同时命中时 exclude 优先
      include: /[\\/]src[\\/]/,
      exclude: /\.spec\.ts$/,
    }),
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
```

运行打包产物时，只需直接执行：

```bash
bun run ./dist/main.js
```

:::info 直接调用 `Bun.plugin(createTransformPlugin())` 的时序

如果你在自定义启动脚本中手动调用 `Bun.plugin(createTransformPlugin())`，必须先完成注册，**再通过动态 `await import("./app.ts")` 加载应用模块**（因为静态 `import` 会在顶层代码执行前被提升解析）。常规项目直接用 `bunfig.toml` 最省心。

:::

## 类型安全的 Token 注入：`Injected<typeof TOKEN>`

传统 `reflect-metadata` 的一大痛点是只能反射类构造器，遇到 `Symbol` Token 或接口就不得不叠写 `@Inject(TOKEN)` 装饰器，而且类型与 Token 容易脱节。

`@sunxjs/core` 提供的工具类型 `Injected<TToken>` 结合 `@sunxjs/transform` 彻底解决了这个问题：

- **在 TypeScript 类型层**：`Injected<typeof LOGGER>` 等价于 `ResolvedToken<typeof LOGGER>`（也就是 `Logger`），**编译后完全擦除，零运行时开销**。
- **在 AST 转换层**：`@sunxjs/transform` 静态识别 `Injected<typeof ...>`（以及命名空间形式 `Core.Injected<typeof ...>`），直接将 `typeof` 后的运行时表达式写入依赖 Token。

### 支持的全部 4 种注入语法

```ts
import * as Core from "@sunxjs/core";
import { createToken, EVENT_BUS, LOGGER, type Injected } from "@sunxjs/core";
import * as Repo from "./repositories.ts";
import * as Tokens from "./tokens.ts";

// 1. 同文件顶层 const Token（支持解构变量、函数、类绑定）
export const REGION = createToken<string>("app:region");

export class CheckoutService {
  constructor(
    // 2. 内建保留 Token：自动推导出 Logger 与 EventBus 类型
    private readonly logger: Injected<typeof LOGGER>,
    private readonly events: Injected<typeof EVENT_BUS>,

    // 3. 同文件 Token 与命名空间 Token（也支持 Core.Injected<typeof Tokens.DB_POOL>）
    private readonly region: Injected<typeof REGION>,
    private readonly db: Core.Injected<typeof Tokens.DB_POOL>,

    // 4. 命名空间限定的类引用（import * as Repo from "..."）
    private readonly orders: Repo.OrderRepository,
  ) {}
}
```

:::warning 值导入 vs `import type`

- `Injected` 是纯类型，建议写成 `import type { Injected }` 或 `type Injected`。
- 被注入的**类**（`OrderRepository`、`AppConfig`、`Repo`）与**Token**（`LOGGER`、`EVENT_BUS`、`Tokens`）必须在运行时存在，**绝不能使用 `import type`**；如果误写成 `import type`，`@sunxjs/transform` 会故意忽略该绑定，将其标记为 `unresolved`，由 Core 在 `init()` 精确提示你修改。

:::

## 明确的边界限制与逃生口

`@sunxjs/transform` 坚持**宁可显式报错，绝不静默猜错**的原则。对于无法静态映射到唯一运行时 Token 的构造参数，插件不会阻断模块加载（因此普通工具类、错误类不受任何影响），而是记录为 `unresolved`；**只有当该类真正被注册为 Class Provider 时**，`@sunxjs/core` 才会在 `app.init()` 抛出 `DependencyMetadataError` 并指明具体参数位置与原因。

| 不支持自动推断的语法 | 为什么不猜测？ | 推荐逃生口 |
|---|---|---|
| **TypeScript `interface` / `type` 别名 / `import type`** | 编译后完全擦除，没有运行时值，且同一接口可能有多个实现 | 用 `createToken<MyInterface>("...")` + `Injected<typeof MY_TOKEN>`；或用 `useFactory` / `static inject` |
| **可选构造参数（`dep?: Dep`）** | 无法自动区分是 DI 可选依赖还是普通 JS 默认参数语义 | 在 Provider 上写 `inject: [{ token: Dep, optional: true }]` 或改用 `useFactory` |
| **泛型参数（`constructor(x: T)`）或带类型实参的泛型类（`Repo<Order>`）** | 泛型参数在运行时不存在，同一泛型类不同实例化类型需要区分 Token | 创建类型化 Token `ORDER_REPO = createToken<Repo<Order>>(...)` + `Injected<typeof ORDER_REPO>`，或用 `useFactory` |
| **省略构造函数的子类（`class Sub extends Base {}`）** | 单文件 AST 转换不跨文件追查父类签名，直接写空数组会丢失父类依赖 | 在子类显式写出 `constructor(...) { super(...); }`，或声明 `@Injectable(...)` / `static inject` / `useFactory` |
| **剩余参数（`...args`）与解构参数（`{ repo }: Deps`）** | 构造参数与单个 DI Token 不是一对一映射 | 使用 `FactoryProvider`（`useFactory` + `inject`） |
| **匿名类、类表达式、局部类、第三方 `node_modules` 中的类** | 无顶层具名绑定，且插件有意跳过第三方包源码 | 在模块的 `providers` 中使用 `{ provide, useClass, inject: [...] }` 或 `useFactory` |

:::tip 自由混用：显式声明始终优先

记住 `@sunxjs/core` 的依赖解析优先级：

**Provider `inject` → 类 `static inject` / `@Injectable(...)` → `@sunxjs/transform` 元数据**（优先级由高到低）

这意味着你可以在同一个项目中全局开启 `@sunxjs/transform` 享受极简代码，同时仅在遇到接口、可选依赖或继承类等极少数场景时，局部使用 `Injected<typeof TOKEN>`、`static inject` 或 `useFactory`——两者无缝共存，零冲突。

:::

## 下一步

- 回顾所有 Provider 类型与模块可见性规则：[模块边界与依赖注入](/guide/core/modules-and-di)
- 进入 Web 开发，构建带 OpenAPI、SSE 和 WebSocket 的高速 HTTP 服务：[HTTP 架构总览](/web/overview)
- 查看完整的测试最佳实践与契约测试套件：[测试与契约验证指南](/reference/testing)
