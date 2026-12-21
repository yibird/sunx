# 模块引用与发现

在大多数业务代码里，你只需要在构造函数中声明依赖，让容器完成自动装配。但在两类进阶场景下，你需要受控地按模块边界解析 Provider 或扫描元信息：

1. **按模块隔离的动态解析**：HTTP 路由、队列任务或自定义命令分发器需要在目标模块自己的可见性边界内创建请求级作用域或解析目标服务，绝不能绕过导出规则去碰别的模块的私有 Provider。
2. **零实例化自动发现**：编写框架扩展（例如自定义 `@CommandHandler()` 注册表、事件处理器扫描器或审计工具）时，你需要在启动期列出所有声明过的类，却**不能**为了读元信息而提前实例化 `eager: false` 的 Lazy 单例或 `scope: "scoped"` 的请求级类。

`@sunxjs/core` 提供 `ModuleRef`、`MODULES`（`ModuleRegistry`）以及三个零实例化发现辅助函数来完成这些工作。

## 模块句柄：`ModuleRef`

调用 `app.module(ModuleDef)` 会返回一个绑定到该模块的窄解析句柄 `ModuleRef`（定义见 `@sunxjs/core`）。与根应用的 `app.get()` / `app.resolve()` 不同，**`ModuleRef` 严格遵守该模块的可见性边界**：它只能访问该模块自己声明的 Provider、它所导入模块显式 `exports` 的 Provider，以及内建 Core Token。

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

@Injectable()
class BillingLedger {
  // 私有实现：未放入 exports，外部模块不可直接访问
  record(entry: string) {
    return `recorded:${entry}`;
  }
}

@Injectable(BillingLedger)
class BillingService {
  constructor(private readonly ledger: BillingLedger) {}

  charge(amount: number) {
    return this.ledger.record(String(amount));
  }
}

@Injectable()
class AuditContext {
  readonly traceId = Bun.randomUUIDv7();
}

const BillingModule = defineModule({
  name: "BillingModule",
  providers: [
    BillingLedger, // 私有：仅 BillingModule 内部可见
    BillingService, // 公开：通过 exports 暴露
    { provide: AuditContext, useClass: AuditContext, scope: "scoped" },
  ],
  exports: [BillingService],
});

const AppModule = defineModule({
  name: "AppModule",
  imports: [BillingModule],
});

await using app = createApp(AppModule);
await app.init();

// 获取 BillingModule 专属的窄解析句柄
const billingRef = app.module(BillingModule);

console.log(billingRef.name); // "BillingModule"

// 同步读取已就绪的 Singleton/Value
const service = billingRef.get(BillingService);
console.log(service.charge(100));

// 异步解析（适用于 Lazy Singleton 或异步工厂）
const resolved = await billingRef.resolve(BillingService);
console.assert(resolved === service);

// 创建继承 BillingModule 可见性的任务级作用域（默认 kind 为 "request"）
await using scope = billingRef.createScope("job");
const audit = await scope.resolve(AuditContext);
console.log(audit.traceId);

// 对比：从根模块访问未导出的私有 Provider 会抛出 ProviderNotExportedError
// app.get(BillingLedger); // ❌ ProviderNotExportedError
```

### `ModuleRef` API 一览

| 成员 | 签名 | 行为与约束 |
|---|---|---|
| `name` | `readonly string` | 模块可读名；对象模块取 `name`，`@Module` 类取类名 |
| `get(token)` | `get<T>(token: InjectionToken<T>): T` | 同步读取该模块可见且已落定的 `Singleton` / `Value`；`Scoped`、`Transient` 或未完成的异步工厂会抛错 |
| `resolve(token)` | `resolve<T>(token: InjectionToken<T>): Promise<T>` | 异步解析该模块可见的 `Singleton` / `Value`；不带作用域解析 `Scoped` 或 `Transient` 会抛 `ScopeViolationError` |
| `createScope(kind?)` | `createScope(kind?: ScopeKind): ScopeContext` | 创建绑定该模块可见性的作用域；`kind` 可为 `"request"` / `"job"` / `"custom"`，**默认 `"request"`** |

:::tip `app.module(def)` 的默认 `ScopeKind` 与生命周期约束

`app.createScope()` 默认 `kind` 为 `"custom"`，而 `ref.createScope()` 默认 `kind` 为 `"request"`。另外，`app.module(def)` 仅在应用处于 `initialized` 或 `running` 状态时可用；传入未纳入当前应用依赖图的模块定义会抛出 `ModuleDefinitionError`，容器关闭后调用任意方法会抛出 `ApplicationStateError`。

:::

:::info 同一模块身份才会命中 `app.module(def)`

Sunx 按模块定义对象或 `@Module` 类的引用身份建立索引。务必传入与 `imports` 中**同一个引用**（例如同一个 `FeatureModule` 类或 `defineModule()` 返回的对象）。关于模块可见性规则和 `ProviderNotExportedError`，请参阅 [注入作用域](/guide/core/scopes-and-lifecycle) 与 [循环依赖](/guide/core/circular-dependency)。

:::

## 内建内核 Token：`MODULES`（`ModuleRegistry`）

编写基础设施或扩展模块时，你可能在模块内部拿不到 `app` 实例，但仍需要按归属模块解析 `ModuleRef` 或枚举已注册的类 Provider。此时可以注入内建保留 Token `MODULES`（类型 `ModuleRegistry`）：

```ts
export interface ClassProviderDescriptor {
  readonly module: ModuleInput; // 声明该类的模块定义引用
  readonly token: InjectionToken; // 注册时使用的 Token（类或自定义 Token）
  readonly ctor: new (...args: never[]) => unknown; // 实际构造函数
}

export interface ModuleRegistry {
  module(definition: ModuleInput): ModuleRef;
  classProviders(): readonly ClassProviderDescriptor[];
}
```

| 方法 | 返回值 | 说明 |
|---|---|---|
| `registry.module(definition)` | `ModuleRef` | 与 `app.module(definition)` 等价，按模块引用获取可见性受限的解析句柄；在 `init()` 编译完成后即可用（包括 `onModuleInit` 与 `onApplicationBootstrap` 期间） |
| `registry.classProviders()` | `readonly ClassProviderDescriptor[]` | 按依赖图编译顺序返回冻结的类 Provider 描述列表（含 `eager: false`、`scope: "scoped"`、`scope: "transient"`），**不会触发任何实例创建** |

:::warning 不要把 `MODULES` 当作业务层 Service Locator

`MODULES` 面向 HTTP、Schedule、Queue 及团队自研框架扩展包。业务服务应优先使用构造函数依赖注入；随意通过 `MODULES` 在运行时跨模块抓取对象会削弱编译期依赖图校验与静态可读性。

:::

## 零实例化自动发现辅助函数

`@sunxjs/core` 从 `ModuleRegistry` 之上提取了三个纯只读辅助函数，用来安全地构建自动发现逻辑（`@sunxjs/http` 的控制器/错误过滤器发现就复用它们）：

| 函数 | 参数 | 返回值 | 核心用途 |
|---|---|---|---|
| `findClassProviderModules(source, target, options?)` | `source`: `ModuleRegistry \| readonly ClassProviderDescriptor[]`；`target`: `InjectionToken`；`options?.matchConstructor?: boolean` | `readonly ModuleInput[]` | 查找声明了目标 class Provider 的全部去重模块列表（按编译顺序冻结）。默认按 `descriptor.token === target` 匹配；设置 `matchConstructor: true` 时也兼容 `useClass` 指向 `target` 的自定义 Token 注册 |
| `indexClassProviderModules(source)` | `source`: `ModuleRegistry \| readonly ClassProviderDescriptor[]` | `ReadonlyMap<InjectionToken, readonly ModuleInput[]>` | 一次性构建 `token → 声明模块列表` 的只读索引，适合在启动期批量推断大量类（如 Controller、Middleware、Processor）的归属模块 |
| `readModuleDefinition(input)` | `input`: `ModuleInput` | `ModuleDefinition` | 无副作用读取普通模块对象或 `@Module` 装饰类的 `name` / `imports` / `providers` / `exports` 字段视图；传入非模块对象或未装饰类时抛 `ModuleDefinitionError` |

:::info 为什么 `classProviders()` 不会误触发实例化？

`classProviders()` 只读取编译期生成的 `CompiledGraph` 元数据，跳过 `useValue`、`useFactory`、`useAlias` 与没有用户定义对象的内建 Core 模块。即使某个类标记了 `eager: false`、`scope: "scoped"` 或 `scope: "transient"`，它也会出现在结果中，但构造函数**绝不会**被调用。

:::

## 实战：零实例化自定义 `@CommandHandler()` 注册表

下面演示如何用 `@sunxjs/core` 原生提供的 `MODULES`、`findClassProviderModules`、`indexClassProviderModules` 和 `readModuleDefinition`，配合标准 TC39 装饰器与 `WeakMap`，在 `onApplicationBootstrap()` 中构建一个**零实例化**的自定义命令注册表。整个过程不需要 `reflect-metadata`，也不会提前构造任何 Lazy 或 Scoped 处理器：

```ts
import {
  createApp,
  findClassProviderModules,
  indexClassProviderModules,
  Injectable,
  Module,
  MODULES,
  readModuleDefinition,
  type InjectionToken,
  type ModuleInput,
  type ModuleRegistry,
  type OnApplicationBootstrap,
} from "@sunxjs/core";

// 1. 使用 WeakMap 存储命令元数据，避免污染类原型链且不依赖 reflect-metadata
const commandMetadata = new WeakMap<Function, string>();

export function CommandHandler(commandName: string) {
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    commandMetadata.set(target, commandName);
    return target;
  };
}

interface CommandEntry {
  readonly module: ModuleInput;
  readonly token: InjectionToken<{ execute(payload: unknown): Promise<unknown> }>;
  readonly ctor: Function;
}

// 2. 在启动期扫描 classProviders，构建命令名 → (模块, Token) 注册表
@Injectable(MODULES)
export class CommandBus implements OnApplicationBootstrap {
  private readonly handlers = new Map<string, CommandEntry>();

  constructor(private readonly registry: ModuleRegistry) {}

  onApplicationBootstrap() {
    // 一次性拿到全部类 Provider 描述（不实例化任何 lazy / scoped / transient 类）
    const descriptors = this.registry.classProviders();
    // 批量构建 token → 归属模块列表 索引，避免扫描循环内 O(n²) 查找
    const moduleIndex = indexClassProviderModules(descriptors);

    for (const descriptor of descriptors) {
      const commandName = commandMetadata.get(descriptor.ctor);
      if (!commandName) continue;

      if (this.handlers.has(commandName)) {
        throw new Error(`Duplicate command handler registered for "${commandName}".`);
      }

      // 演示按 Token 检查归属模块是否唯一（需要兼容 useClass 时可配合 findClassProviderModules）
      const owners = moduleIndex.get(descriptor.token) ?? [];
      if (owners.length > 1) {
        const names = owners.map((mod) => readModuleDefinition(mod).name ?? String(mod));
        throw new Error(
          `Command "${commandName}" is ambiguously declared in: ${names.join(", ")}.`,
        );
      }

      this.handlers.set(commandName, {
        module: descriptor.module,
        token: descriptor.token as CommandEntry["token"],
        ctor: descriptor.ctor,
      });
    }
  }

  // 查询某个处理器类自身在哪些模块中声明（支持匹配 useClass 构造函数）
  modulesFor(target: InjectionToken): readonly ModuleInput[] {
    return findClassProviderModules(this.registry, target, { matchConstructor: true });
  }

  // 3. 真正执行命令时，才在目标模块自己的可见性作用域内按需创建实例
  async execute(commandName: string, payload: unknown): Promise<unknown> {
    const entry = this.handlers.get(commandName);
    if (!entry) {
      throw new Error(`Unknown command "${commandName}".`);
    }

    // 严格遵守声明模块的可见性边界，并在命令结束时自动释放 Scoped/Transient 资源
    const ref = this.registry.module(entry.module);
    await using scope = ref.createScope("job");
    const handler = await scope.resolve(entry.token);
    return handler.execute(payload);
  }
}

// 4. 业务命令处理器：可以是 scoped 或 lazy，启动期不会被实例化
@Injectable()
class RequestAudit {
  readonly id = Bun.randomUUIDv7();
}

@CommandHandler("invoice.issue")
@Injectable(RequestAudit)
class IssueInvoiceHandler {
  constructor(private readonly audit: RequestAudit) {}

  async execute(payload: unknown) {
    return { auditId: this.audit.id, payload };
  }
}

@Module({
  providers: [
    { provide: RequestAudit, useClass: RequestAudit, scope: "scoped" },
    // 即使标记为 scoped，仍会被 CommandBus.onApplicationBootstrap() 零实例化发现
    { provide: IssueInvoiceHandler, useClass: IssueInvoiceHandler, scope: "scoped" },
  ],
})
class BillingModule {}

@Module({
  imports: [BillingModule],
  providers: [CommandBus],
  exports: [CommandBus],
})
class AppModule {}

// 5. 启动应用并分发命令
await using app = createApp(AppModule);
await app.init();
await app.start(); // 此时 IssueInvoiceHandler 尚未被创建

const bus = app.get(CommandBus);
console.log(bus.modulesFor(IssueInvoiceHandler).length); // 1
const result = await bus.execute("invoice.issue", { amount: 4200 });
console.log(result);
```

### 用 `readModuleDefinition()` 编写静态模块检查工具

在开发期脚本或插件中，如果需要同时兼容 `defineModule({...})` 对象和 `@Module({...})` 类，统一调用 `readModuleDefinition(mod)` 即可读取静态声明而无需分支判断装饰器元数据：

```ts
import { readModuleDefinition, type ModuleInput } from "@sunxjs/core";

export function listExportedCount(mod: ModuleInput): number {
  // 对 @Module 类返回装饰器选项视图；对普通模块对象直接返回原对象引用（不改变模块身份）
  const definition = readModuleDefinition(mod);
  return definition.exports?.length ?? 0;
}
```

## 常见排查

| 现象 | 原因 | 解决方法 |
|---|---|---|
| `ModuleDefinitionError: Module "..." is not part of this application.` | 传入 `app.module(def)` 的对象引用与 `imports` 中不同（如两次调用了工厂函数） | 导出并复用同一模块对象/类引用，或使用动态模块缓存 |
| `ProviderNotExportedError` | 通过 `ref.get()` / `ref.resolve()` 访问了已导入模块的私有 Provider | 将目标 Token 加入声明模块的 `exports`，或改用声明模块自己的 `ModuleRef` |
| `findClassProviderModules()` 返回空数组 | 处理器是通过 `{ provide: TOKEN, useClass: Impl }` 注册的，而查询传入的是 `Impl` | 开启 `{ matchConstructor: true }`，让查询同时匹配 `descriptor.ctor` |
| `ApplicationStateError: The module registry is not available...` | 在应用编译完成前或关闭后调用了 `registry.module()` / `classProviders()` | 将扫描逻辑放在 `onModuleInit()` 或 `onApplicationBootstrap()` 中执行 |

## 下一步

- 深入理解 `Singleton` / `Scoped` / `Transient` 边界与捕获依赖防护：[注入作用域](/guide/core/scopes-and-lifecycle)
- 学习如何在模块间解耦循环依赖：[循环依赖](/guide/core/circular-dependency)
- 查看应用完整状态机与 5 个生命周期钩子顺序：[生命周期事件](/guide/core/lifecycle-events)
