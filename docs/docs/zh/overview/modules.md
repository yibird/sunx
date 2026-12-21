# 模块

模块（Module）是 Sunx 应用组织边界的基本单元。它把相关的服务、控制器、令牌与外部集成聚合在一起，并通过显式的 `imports` / `exports` 声明控制依赖的可见范围。

## 默认私有与显式导出

在 Sunx 中，**模块内声明的所有 Provider 默认都是私有的**：

- 如果 `CatsModule` 声明了 `CatsService`，只有 `CatsModule` 内部的 Provider 能注入它。
- 即使 `AppModule` 导入了 `CatsModule`，除非 `CatsModule` 在 `exports` 中显式列出 `CatsService`，否则 `AppModule` 也无法访问该服务（尝试注入会抛出 `ProviderNotExportedError`）。

与用户模块不同，内核（Core）会自动向**所有模块**暴露以下内建 Token，无需手动导入任何模块即可注入：

| 内建 Token（运行时值） | 对应类型 | 用途 |
| --- | --- | --- |
| `Config` | `Config`（派生类同时注册自身 Token） | 读取强类型应用配置 |
| `LOGGER` | `Logger` | 应用级结构化日志器 |
| `EVENT_BUS` | `EventBus` | 应用级强类型事件总线 |
| `APPLICATION_LIFECYCLE` | `ApplicationLifecycle` | 获取停机 `signal` 与注册 `onReady` 回调 |
| `MODULES` | `ModuleRegistry` | 框架集成包使用的只读模块注册表 |

## `@Module` 与 `defineModule`

Sunx 提供类装饰器 `@Module(...)` 与函数 `defineModule(...)` 两种等价方式：

```ts
// 方式一：@Module 装饰器（以类引用作为模块身份，以类名作为诊断名称）
import { Module } from "@sunxjs/core";
import { CatsController } from "./cats.controller.ts";
import { CatsService } from "./cats.service.ts";

@Module({
  providers: [CatsService, CatsController],
  exports: [CatsService],
})
export class CatsModule {}
```

```ts
// 方式二：defineModule（以对象引用作为模块身份，需显式传入 name 便于诊断）
import { defineModule } from "@sunxjs/core";
import { CatsController } from "./cats.controller.ts";
import { CatsService } from "./cats.service.ts";

export const CatsModule = defineModule({
  name: "CatsModule",
  providers: [CatsService, CatsController],
  exports: [CatsService],
});
```

| 特性 | `@Module(options)` | `defineModule(definition)` |
| --- | --- | --- |
| 模块身份（去重依据） | 类构造函数引用 | 返回的对象引用 |
| 诊断名称 | 自动使用类名 | 显式 `name` 字段（可选） |
| 支持字段 | `imports`、`providers`、`exports` | `name`、`imports`、`providers`、`exports` |
| 编译期类型校验 | 通过 `CheckedModule<O>` 自动校验 | 通过 `CheckedModule<T>` 自动校验 |

:::info 编译期 `CheckedModule` 校验

`@Module` 和 `defineModule` 在类型层都应用了 `CheckedModule<T>`。它会在编译期零运行时开销地逐项检查 `providers` 中的每个 `TypedToken` 或类 Token：

- `useValue` 的值类型是否兼容 `provide` Token
- `useClass` 的实例类型是否兼容 `provide` Token
- `useFactory` 的返回值（支持 `Awaited<Result>`）是否兼容 `provide` Token
- `useAlias` 的目标 Token 值类型是否兼容 `provide` Token

一旦类型不匹配，TypeScript 会直接报错，避免问题延迟到运行时。

:::

## 功能模块、共享模块与再导出

### 功能模块

按业务领域拆分模块（如 `CatsModule`），然后由根模块 `AppModule` 聚合导入：

```ts
// src/cats/cats.module.ts
import { Module } from "@sunxjs/core";
import { CatsController } from "./cats.controller.ts";
import { CatsService } from "./cats.service.ts";

@Module({
  providers: [CatsService, CatsController],
  // 仅导出需要对外复用的 Service；Controller 通常保持私有即可
  exports: [CatsService],
})
export class CatsModule {}
```

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { CatsModule } from "./cats/cats.module.ts";

@Module({
  imports: [HttpModule.forRoot(), CatsModule],
})
export class AppModule {}
```

### 共享模块

由于模块以类引用（或对象引用）去重，多个功能模块同时导入同一个 `SharedModule` 时，容器只会编译它**一次**并共享同一份单例实例：

```ts
// src/shared/shared.module.ts
import { createToken, Module } from "@sunxjs/core";

export const APP_CLOCK = createToken<{ now(): number }>("app:clock");

@Module({
  providers: [{ provide: APP_CLOCK, useValue: { now: () => Date.now() } }],
  exports: [APP_CLOCK],
})
export class SharedModule {}
```

### 模块再导出

一个模块可以直接在 `exports` 中列出**已导入的模块**，将其导出集合整体再导出给上层导入方：

```ts
// src/core/core.module.ts
import { Module } from "@sunxjs/core";
import { SharedModule } from "../shared/shared.module.ts";

@Module({
  imports: [SharedModule],
  // 整体再导出 SharedModule；导入 CoreModule 的模块无需再单独导入 SharedModule
  exports: [SharedModule],
})
export class CoreModule {}
```

:::warning 避免导出歧义

如果模块 A 同时导入了两个模块 B 和 C，而它们为同一个 Token 提供了**不同的 Provider 实例**，并且模块 A 自己没有本地声明该 Token，编译期会直接报错以避免静默覆盖。本地声明始终优先于导入绑定。

:::

## 动态模块预览：`forRoot()` 与 `forRootAsync()`

当模块需要接收参数（如端口号、前缀、数据库连接串或从 `Config` 异步读取的选项）时，Sunx 约定通过静态方法 `forRoot(options)` 与 `forRootAsync(options)` 返回一个 `DynamicModule` 对象（如 `HttpModule.forRoot({ prefix: "/api" })`）：

```ts
// 使用动态模块并从容器异步读取配置
import { Config, Module } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";

@Module({
  imports: [
    HttpModule.forRootAsync({
      // 声明工厂函数需要注入的依赖（如内建 Config）
      inject: [Config],
      useFactory: (config) => ({
        prefix: config.get("http.prefix") ?? "/api",
      }),
    }),
  ],
})
export class AppModule {}
```

`DynamicModule` 还支持 `rootToken` 字段，用于确保同一应用图中某个全局根模块（如 `HttpServer`）只注册一次。完整构建方式与可见性规则请参阅 [动态模块](/guide/core/dynamic-modules) 与 [模块可见性与边界](/guide/core/modules-and-di)。
