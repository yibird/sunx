# Core 模块设计说明

> 本文是框架总体设计文档的补充，专门定义 `packages/core` 的定位、职责边界、内部架构、运行机制、公共 API、性能要求、扩展机制和开发验收标准。
>
> 目标读者：负责实现框架的 AI Agent / 开发者。本文中的 API 和目录是建议的第一版设计基线；实现时应优先遵循职责边界和行为契约，不要为了追求抽象完整而提前引入不必要的复杂度。

---

## 1. Core 模块定位

`@sunxjs/core` 是整个后端框架的运行时内核（Runtime Kernel），负责把应用中的模块、Provider 和运行时资源组织成一个可启动、可管理、可关闭的应用。

Core 不是一个包含所有基础设施的“大框架包”，而是一组小而稳定的运行时机制：

- IoC / DI：Provider 注册、依赖解析、实例创建与生命周期管理。
- Module：模块定义、依赖关系、可见性和导出边界。
- Application：应用创建、启动、运行状态和关闭。
- Lifecycle：统一的初始化、启动、停止和销毁流程。
- Token：统一的依赖标识协议。
- Scope / Context：请求级及其他短生命周期实例的上下文管理。
- Configuration：配置源组织、读取和类型安全访问。
- Event：进程内事件发布订阅。
- Log: 日志管理。
- Extension：允许外部包向 Core 注册扩展能力，而不让 Core 依赖具体扩展包。
- Diagnostics：依赖图、启动错误、生命周期错误和容器状态诊断。

Core 应当尽可能保持零第三方运行时依赖，并且不直接实现 HTTP、数据库、缓存、Redis、日志、认证、队列等具体功能。

### 1.1 Core 不负责什么

| 不属于 Core 的职责 | 应由哪个模块负责 |
|---|---|
| HTTP Server、路由、Middleware、WebSocket、SSE | `@sunxjs/http` |
| TypeScript AST 解析、构造函数依赖元数据生成 | `@sunxjs/transform` |
| SQL、Repository、ORM、数据库连接池 | `@sunxjs/database` 或具体数据库包 |
| L1/L2 缓存、Redis 缓存适配 | `@sunxjs/cache` |
| 日志格式、日志输出、日志传输 | `@sunxjs/logger` |
| 指标采集、Tracing、Exporter | `@sunxjs/observability` |
| JWT、Session、OAuth、权限策略 | `@sunxjs/auth` |
| 定时任务调度 | `@sunxjs/scheduler` |
| 消息队列与消息 Broker | `@sunxjs/queue` |
| CLI、项目生成、开发服务器命令 | `@sunxjs/cli` |

Core 可以定义少量通用接口或扩展点，但不能为了适配某个具体产品而把对应 SDK 引入 Core。

### 1.2 设计目标

| 目标 | 设计要求 |
|---|---|
| Small Core | 内核只包含不可或缺的运行时机制 |
| Zero Runtime Dependency | 不依赖第三方运行时包；开发依赖不受此限制 |
| Type Safe | Provider、Token、Module、配置和扩展 API 尽量保留完整类型推导 |
| Predictable | 依赖解析、作用域、生命周期、错误传播行为明确且可测试 |
| Fast | 启动阶段构建依赖图，运行阶段避免重复扫描和重复解析 |
| Extensible | 外部包可以注册 Provider、Module、生命周期钩子和扩展 |
| Testable | Container、Module、Application 可以独立创建和销毁 |
| Observable | 能够输出依赖链、启动耗时、实例创建和销毁诊断 |
| Bun Native | 优先使用 Bun 能力，但不把不稳定 API 变成 Core 的强耦合点 |

### 1.3 核心设计原则

1. **显式优先于隐式**：模块依赖、Provider 可见性、作用域和资源释放规则必须明确。
2. **编译期做能做的事，运行时做必须做的事**：Transform 负责提取构造函数依赖；Core 负责 token 解析、实例化和生命周期。
3. **启动时验证，运行时快速执行**：尽量在 `app.init()` 阶段发现依赖缺失、循环依赖和模块导出错误。
4. **一个职责一个所有者**：实例由创建它的 Injector 管理；请求作用域实例由请求上下文管理；应用级资源由 Application 管理。
5. **默认安全，显式逃生口**：自动注入覆盖常见场景；复杂泛型、接口、多实现等情况允许显式 Token 和工厂 Provider。
6. **不依赖装饰器作为唯一元数据来源**：装饰器可以作为可选语法糖，但核心机制不能依赖参数装饰器或 `reflect-metadata`。
7. **不把容器变成 Service Locator**：业务类优先通过构造函数声明依赖，不鼓励在业务代码中到处调用 `container.get()`。

---

## 2. Core 总体架构

### 2.1 逻辑架构

```mermaid
flowchart TB
    App[Application]
    Module[Module System]
    Container[Container / Injector]
    Registry[Provider Registry]
    Resolver[Dependency Resolver]
    Instance[Instance Store]
    Scope[Scope Context]
    Lifecycle[Lifecycle Manager]
    Config[Configuration]
    Event[Event Bus]
    Extension[Extension Registry]
    Diagnostic[Diagnostics]

    App --> Module
    App --> Container
    App --> Lifecycle
    App --> Config
    App --> Event
    App --> Extension
    App --> Diagnostic

    Module --> Registry
    Registry --> Resolver
    Resolver --> Instance
    Resolver --> Scope
    Lifecycle --> Container
    Lifecycle --> Module
    Diagnostic --> Resolver
    Diagnostic --> Lifecycle
```

### 2.2 内部层次

建议把 Core 分为四层：

| 层 | 主要内容 | 约束 |
|---|---|---|
| Contracts | Token、Provider、Module、Lifecycle 等公共类型 | 尽量无状态，不依赖具体实现 |
| Runtime | Container、Injector、ModuleCompiler、Application | 实现核心运行机制 |
| Context | ScopeContext、ResolutionContext、ApplicationContext | 管理解析上下文和资源归属 |
| Support | Error、Diagnostics、类型工具、内部集合工具 | 不承载业务基础设施 |

### 2.3 关键对象及关系

- `Application`：一个应用实例的生命周期边界。
- `ModuleCompiler`：把模块定义编译为可执行的模块图。
- `ModuleRef`：运行时模块实例，记录模块自己的 Provider 和可见 Provider。
- `Container`：管理模块和 Injector，提供应用级解析入口。
- `Injector`：在给定模块上下文中解析 token 并创建实例。
- `ProviderRegistry`：保存 Provider 定义和 token 索引。
- `InstanceStore`：保存 Singleton / Transient 实例；Scoped 实例不放在全局 Store。
- `ScopeContext`：一次请求或一次任务的实例缓存和释放边界。
- `ResolutionContext`：一次依赖解析过程中的调用栈、循环检测和诊断信息。
- `LifecycleManager`：按依赖关系和注册顺序执行生命周期钩子。
- `ExtensionRegistry`：管理外部模块注册的扩展点。

对象之间的依赖方向应保持单向：Application 编排其他子系统；Injector 不应反向依赖 HTTP 或数据库等包。

---

## 3. Token：依赖标识系统

Token 是 DI 系统查找 Provider 的唯一标识。必须同时支持类自动注入和无法由 TypeScript 运行时类型表达的依赖。

### 3.1 支持的 Token 类型

建议第一版支持：

```ts
export type InjectionToken<T = unknown> =
  | (abstract new (...args: any[]) => T)
  | symbol
  | string;
```

建议公共 API 优先提供：

```ts
export function createToken<T>(description: string): InjectionToken<T>;
```

使用示例：

```ts
export interface MailOptions {
  host: string;
  port: number;
}

export const MAIL_OPTIONS = createToken<MailOptions>('mail.options');
```

约束：

- Class Token：用于自动构造函数注入。
- Symbol Token：用于 interface、配置、第三方对象和多实现抽象。
- String Token：可支持，但不建议在大型应用中使用，避免命名冲突。
- Token 的类型参数只用于编译期约束，不代表运行时可以识别泛型参数。
- 不应把普通对象直接作为 Token，避免引用身份难以诊断和序列化。

### 3.2 Token 命名与比较

- Class / Symbol / String 都按引用或原始值精确匹配。
- `createToken()` 每次调用都创建唯一 Symbol，不根据 description 判断相等。
- 错误信息应显示 Token 的可读名称；Symbol 的 description 仅用于诊断，不参与匹配。
- 内部应提供 `getTokenName(token)`，集中生成诊断名称。

### 3.3 显式注入

当依赖不是 Class Token 时，允许使用显式依赖声明作为逃生口。建议第一版优先支持 Factory Provider 的 `inject` 数组，不急于增加字段注入 API。

如果需要在 Class Provider 上覆盖 Transform 自动生成的参数 Token，可以设计明确的 `inject` 元数据入口，但必须保证参数顺序与构造函数参数索引一一对应。不得静默跳过无法解析的参数。

---

## 4. Provider：对象创建与注册模型

Provider 是“如何获得某个 Token 对应实例”的定义。Provider 定义与实例必须分离：注册 Provider 不等于创建实例。

### 4.1 Provider 类型

第一版至少支持四种 Provider：

```ts
export interface ClassProvider<T = unknown> {
  provide: InjectionToken<T>;
  useClass: abstract new (...args: any[]) => T;
  scope?: ProviderScope;
}

export interface ValueProvider<T = unknown> {
  provide: InjectionToken<T>;
  useValue: T;
}

export interface FactoryProvider<T = unknown> {
  provide: InjectionToken<T>;
  useFactory: (...dependencies: any[]) => T | Promise<T>;
  inject?: readonly InjectionToken[];
  scope?: ProviderScope;
}

export interface AliasProvider<T = unknown> {
  provide: InjectionToken<T>;
  useAlias: InjectionToken<T>;
}

export type Provider<T = unknown> =
  | ClassProvider<T>
  | ValueProvider<T>
  | FactoryProvider<T>
  | AliasProvider<T>;
```

`useClass` 可以省略 `provide` 的语法糖后续再考虑；第一版优先统一使用显式对象结构，减少歧义。

### 4.2 Provider 行为

| Provider | 行为 | 是否创建新实例 |
|---|---|---|
| `useClass` | 解析构造函数依赖并实例化类 | 取决于 Scope |
| `useValue` | 直接返回注册值 | 否 |
| `useFactory` | 解析 `inject` 后调用工厂 | 取决于 Scope |
| `useAlias` | 转发到另一个 Token | 否，返回目标 Provider 的实例 |

`useAlias` 与 `useClass` 不能混淆。例如：

```ts
{
  provide: UserService,
  useClass: DefaultUserService,
}
```

表示由 `UserService` 这个 Token 创建 `DefaultUserService` 实例。

```ts
{
  provide: UserService,
  useAlias: DefaultUserService,
}
```

表示 `UserService` 与 `DefaultUserService` 指向同一个 Provider 实例，不应创建第二个对象。

### 4.3 Class Provider 自动注入

Transform 为类生成依赖元数据，Core 通过统一的 Metadata Reader 读取：

```ts
const dependencies = metadataReader.getDependencies(UserService);
```

Injector 根据依赖列表按参数顺序解析：

```ts
const args = await Promise.all(
  dependencies.map((dependency) => resolveDependency(dependency)),
);

const instance = new UserService(...args);
```

上面仅用于说明行为。实际实现需要考虑：
- 同一解析链中的依赖顺序和错误上下文。
- 依赖是否允许异步创建。
- 循环依赖检测。
- 构造函数抛错时的错误包装。
- Promise 并发与依赖创建顺序。
- 实例缓存和并发创建去重。

**重要：不要为了追求并行而无条件 `Promise.all`。** 构造函数参数依赖在语义上有顺序，但相互独立的异步 Provider 可以并行创建。应在依赖图确定后按层级并发解析，同时保留参数位置。第一版可以按顺序解析，先保证正确性，再通过基准测试决定是否并行化。

### 4.4 Provider 注册规则

- 同一模块内，同一个 Token 默认只能注册一次。
- 重复注册应在模块编译阶段报错，而不是后注册覆盖前注册。
- 如果确实需要覆盖，应提供显式 override 机制，主要用于测试和应用配置。
- Provider 定义应在 `app.init()` 前完成冻结或编译；运行时动态注册必须通过明确 API，并定义其对已创建实例的影响。
- `useValue` 不应被 Core 自动深拷贝或冻结。
- Provider 解析结果应缓存到对应生命周期边界。

---

## 5. Scope：实例生命周期与缓存策略

Scope 决定 Provider 实例在哪个边界内复用。Scope 不只是缓存策略，还决定对象由谁释放。

### 5.1 第一版 Scope

建议支持三种 Scope：

```ts
export type ProviderScope =
  | 'singleton'
  | 'scoped'
  | 'transient';
```

| Scope | 创建时机 | 复用范围 | 典型用途 |
|---|---|---|---|
| Singleton | 首次解析时 | 当前 Application | Config、Repository、连接池、无状态 Service |
| Scoped | 当前 ScopeContext 首次解析时 | 单次请求 / 任务上下文 | RequestContext、当前用户、事务上下文 |
| Transient | 每次解析时 | 不复用 | 有明确短生命周期语义的对象 |

默认 Scope 建议为 `singleton`，但必须在文档中强调：Singleton Provider 应尽量无请求状态，不能把当前请求用户、请求对象或事务状态写入全局实例字段。

### 5.2 ScopeContext

Scoped 实例必须有显式上下文，不允许用一个全局 Map 假装实现请求作用域。

建议接口：

```ts
export interface ScopeContext {
  readonly id: string | number | symbol;
  readonly kind: 'request' | 'job' | 'custom';
  resolve<T>(token: InjectionToken<T>): Promise<T>;
  dispose(): Promise<void>;
}
```

Core 本身不创建 HTTP Request Context。`@sunxjs/http` 在请求开始时创建 ScopeContext，在请求结束时调用 `dispose()`。

任务调度模块也可以创建 `kind: 'job'` 的上下文。

### 5.3 实例缓存位置

| Scope | 缓存位置 |
|---|---|
| Singleton | Application / Container 级 InstanceStore |
| Scoped | ScopeContext 私有 InstanceStore |
| Transient | 不缓存 |

Transient 不代表 Core 不负责释放。若 Transient Provider 创建了需要释放的资源，其所有权必须明确：默认由创建它的解析上下文收集并在对应边界释放，或者要求工厂返回明确的 disposable 对象。避免实例既被父对象持有又被上下文提前销毁的歧义。

### 5.4 Scope 依赖规则

必须防止短生命周期对象泄漏到长生命周期对象：

- Singleton → Singleton：允许。
- Singleton → Scoped：默认禁止。
- Singleton → Transient：允许，但 Transient 的实例会随 Singleton 长期存活，诊断中应提醒潜在生命周期提升。
- Scoped → Singleton：允许。
- Scoped → Scoped：同一个 ScopeContext 内复用。
- Scoped → Transient：允许。
- Transient → 任意 Scope：按当前解析上下文规则处理；不能让 Transient 绕过 ScopeContext。

`Singleton → Scoped` 不能通过简单地在构造时解析一次 Scoped 依赖来实现，否则它会把第一个请求的 Scoped 实例永久保存在 Singleton 中。若确实需要延迟访问请求级依赖，应使用显式的 Scope Resolver / Provider Handle，而不是允许直接注入 Scoped 实例。

### 5.5 并发安全

同一个 Singleton Token 在多个请求同时首次解析时，只能创建一个实例。

建议 InstanceStore 保存创建中的 Promise：

```ts
type InstanceEntry<T = unknown> =
  | { state: 'creating'; promise: Promise<T> }
  | { state: 'ready'; value: T };
```

要求：
- 第一个解析者创建实例并写入 `creating`。
- 后续解析者等待同一个 Promise。
- 创建成功后转为 `ready`。
- 创建失败后删除缓存项，允许后续重试；同时保留原始错误链。
- 不能把 rejected Promise 永久缓存，除非未来明确提供缓存失败的策略。
- Scoped InstanceStore 也必须有相同的并发去重行为。

---

## 6. Injector：依赖解析引擎

Injector 是 Core 的关键性能路径，负责根据 Token 找到 Provider、解析依赖、创建实例并缓存。

### 6.1 解析入口

建议提供两种入口：

```ts
container.resolve<T>(token: InjectionToken<T>): Promise<T>;

moduleRef.resolve<T>(token: InjectionToken<T>): Promise<T>;
```

- `container.resolve()` 是应用级解析入口，主要用于框架集成、启动流程和测试。
- `moduleRef.resolve()` 在指定模块的可见性上下文中解析。
- 业务 Service 不应把 Container 当作通用 Service Locator 使用。
- 请求级解析必须通过 `ScopeContext.resolve()`，确保 Scoped 生命周期正确。

### 6.2 解析流程

```mermaid
flowchart TD
    A[resolve token] --> B{当前上下文是否已有实例}
    B -->|是| C[返回缓存实例]
    B -->|否| D[查找可见 Provider]
    D --> E{Provider 是否存在}
    E -->|否| F[抛出 ProviderNotFoundError]
    E -->|是| G{是否在当前解析栈}
    G -->|是| H[抛出 CircularDependencyError]
    G -->|否| I[创建 ResolutionContext 子节点]
    I --> J[解析构造函数或工厂依赖]
    J --> K[创建实例]
    K --> L[登记实例与释放钩子]
    L --> M[返回实例]
```

### 6.3 ResolutionContext

每次顶层解析创建一个 `ResolutionContext`，所有递归依赖共享该上下文。

建议至少记录：
- 当前解析链（Token / Provider / Module）。
- 当前正在解析的 Token 集合。
- 当前 ScopeContext。
- 当前解析深度。
- 解析开始时间（可选，仅在诊断模式开启时）。
- 创建过程中产生的临时资源（用于失败回滚）。

不要在每次递归时复制完整数组并进行线性扫描。建议使用：
- `stack: ProviderDefinition[]` 记录路径，供错误展示。
- `activeTokens: Set<InjectionToken>` 做 O(1) 循环检测。
- `depth` 限制异常深度，防止异常依赖图导致栈溢出。

### 6.4 循环依赖

第一版应明确区分两类循环：

1. **模块导入循环**：Module A 导入 B，B 又导入 A。建议第一版直接禁止，并在 ModuleCompiler 阶段报出完整路径。
2. **Provider 依赖循环**：A 依赖 B，B 又依赖 A。默认禁止，在解析阶段或依赖图预检查阶段抛出 `CircularDependencyError`。

错误应包含完整链路，例如：

```text
Circular dependency detected:
  UserService
  -> OrderService
  -> PaymentService
  -> UserService
```

不要第一版就实现 `forwardRef()`、半初始化实例或属性注入来绕过循环依赖。它们会显著增加对象状态和错误处理复杂度。优先要求开发者通过抽取接口、拆分职责、事件或工厂边界消除循环。

### 6.5 异步 Provider

Factory Provider 可以返回 Promise。Class 构造函数本身应保持同步，异步初始化通过生命周期钩子完成：

```ts
class DatabaseService implements OnApplicationBootstrap {
  async onApplicationBootstrap() {
    await this.connect();
  }
}
```

这样可以保持 `new Class(...args)` 的语义简单，并让启动阶段统一等待资源准备完成。

若 Factory Provider 返回 Promise：
- `resolve()` 必须是异步 API。
- 同一个 Scope 内并发解析同一 Token 应共享创建 Promise。
- 工厂失败时应清理创建中状态。
- 错误必须保留 Provider Token 和依赖链。

### 6.6 依赖解析预编译

为避免每次实例化时重复读取和解释元数据，ModuleCompiler / Container 初始化阶段应把 Provider 编译成内部执行描述：

```ts
interface CompiledProvider {
  readonly token: InjectionToken;
  readonly scope: ProviderScope;
  readonly kind: 'class' | 'value' | 'factory' | 'alias';
  readonly dependencies: readonly CompiledDependency[];
  readonly create: (context: ResolutionContext) => Promise<unknown>;
}
```

这只是内部结构，不建议直接暴露给用户。

编译时完成：
- Provider 形态校验。
- Class 依赖元数据读取。
- Token 可见性检查。
- 缺失 Provider 检查。
- Scope 依赖规则检查。
- 依赖图构建与循环检测。
- Factory `inject` 参数校验。

运行时尽量只做：
1. 缓存查询。
2. Provider 索引查询。
3. 依赖实例获取。
4. 实例创建。
5. 缓存登记。

---

## 7. Transform Metadata Reader：与 Transform 的协作协议

Core 不解析 TypeScript AST，也不依赖 Oxc。它只消费 Transform 生成的运行时元数据。

### 7.1 职责边界

| Transform | Core |
|---|---|
| 解析 TS / JS 源码 | 读取运行时 Metadata |
| 分析 Constructor 参数类型 | 根据 Token 查找 Provider |
| 判断类型是否能映射为运行时值 | 检查 Provider 是否注册、是否可见 |
| 生成依赖元数据 | 解析依赖并创建实例 |
| 输出源码诊断 | 输出容器和依赖图诊断 |

### 7.2 Metadata 协议建议

建议为元数据协议提供版本号，避免 Transform 与 Core 版本错配后出现难以定位的问题。

```ts
export interface ClassDependencyMetadata {
  readonly version: 1;
  readonly dependencies: readonly DependencyDescriptor[];
}

export type DependencyDescriptor =
  | {
      readonly kind: 'token';
      readonly token: InjectionToken;
      readonly index: number;
    }
  | {
      readonly kind: 'unresolved';
      readonly index: number;
      readonly typeName: string;
      readonly reason: string;
    };
```

建议 Symbol Key 统一命名空间，例如：

```ts
export const DEPENDENCIES_METADATA = Symbol.for('starweave:dependencies');
```

Transform 可以生成：

```ts
Object.defineProperty(UserService, DEPENDENCIES_METADATA, {
  configurable: false,
  enumerable: false,
  writable: false,
  value: () => ({
    version: 1,
    dependencies: [
      { kind: 'token', token: UserRepository, index: 0 },
    ],
  }),
});
```

Thunk 用于延迟读取依赖引用，降低类声明顺序和模块初始化时序带来的问题。

**协议要求：**
- Metadata 必须包含版本号。
- 参数索引必须明确，不能依赖数组缺项推断。
- `unresolved` 必须保留，不能静默忽略。
- Metadata Reader 应校验版本和结构。
- Core 不得使用 `eval` 解析依赖。
- Transform 和 Core 应共享独立的 metadata contract，或通过无运行时依赖的公共类型定义保持协议一致。
- `Symbol.for()` 的字符串必须固定并纳入兼容性测试。

### 7.3 元数据缺失

类有构造函数参数但没有依赖元数据时，Core 应给出明确错误，提示开发者检查：
- 是否加载了 Transform preload。
- 测试环境是否配置了独立 preload。
- 该包是否在发布前完成 build-time transform。
- 当前类是否来自未转换的第三方包。
- 是否应该使用 Factory Provider / 显式 inject。

不要只抛出“Cannot resolve dependency at index 0”这类缺少上下文的错误。

`Function.length` 可以作为诊断线索，但不能作为唯一判断依据：默认参数和 rest 参数会影响 `length`，因此不能据此做严格的元数据完整性判断。

---

## 8. Module System：模块组织、依赖和可见性

Module 负责划分应用边界、组织 Provider，并控制依赖对外暴露的范围。

### 8.1 模块定义

建议第一版采用显式对象定义，不要求每个模块都必须使用装饰器。

```ts
export interface ModuleDefinition {
  readonly name?: string;
  readonly imports?: readonly ModuleDefinition[];
  readonly providers?: readonly Provider[];
  readonly exports?: readonly InjectionToken[];
  readonly extensions?: readonly CoreExtension[];
}
```

示例：

```ts
export const UserModule = defineModule({
  name: 'UserModule',
  imports: [DatabaseModule],
  providers: [UserService, UserRepository],
  exports: [UserService],
});
```

`defineModule()` 只做类型保留和轻量规范化，不执行实例化或副作用。

类形式作为同一套模块机制的语法层：

```ts
@Module({ providers: [UserService, UserRepository], exports: [UserService] })
class UserModule {}
```

装饰器只写入 `MODULE_METADATA` 与只读静态 `imports/providers/exports`，模块身份是类引用，模块名取类名；编译器读取同一份 `ModuleDefinition` 视图，不维护第二套运行机制。`imports`、`exports`、`app.module()` 与各集成包的模块列表都接受 `ModuleInput = ModuleDefinition | ModuleConstructor`。

### 8.2 Module 的职责

- 声明本模块依赖的其他模块。
- 声明本模块提供的 Provider。
- 声明哪些 Provider 可以被其他模块使用。
- 声明模块级扩展。
- 为 Provider 解析提供模块上下文。
- 定义模块初始化与销毁边界（实际生命周期由 LifecycleManager 执行）。

### 8.3 imports / providers / exports 语义

| 字段 | 语义 |
|---|---|
| `imports` | 当前模块可以访问被导入模块导出的 Provider |
| `providers` | 当前模块私有注册的 Provider |
| `exports` | 当前模块允许其他模块访问的 Provider Token |

规则：
- Provider 默认只在声明它的模块内可见。
- Module A 导入 Module B，不代表 A 可以访问 B 的所有 Provider，只能访问 B 的 exports。
- Module A 导入 B，B 导入 C，A 不自动获得 C 的全部 Provider；若 B 需要把 C 的能力暴露给 A，B 必须显式 re-export。
- 同一模块内的 Provider 可以互相依赖。
- 导入模块的 Provider 由其所属模块的 Injector 创建和管理，不能因为被导入就复制实例。
- 多个模块导入同一个模块定义时，默认共享同一个 ModuleRef，避免重复创建 Singleton。
- 若确实需要模块多实例，应设计显式 dynamic module / module instance identity，不要靠重复 import 猜测。

### 8.4 Module 编译

`ModuleCompiler` 在 Application 初始化前把 ModuleDefinition 编译为 ModuleGraph。

建议阶段：
1. 从 Root Module 开始遍历。
2. 规范化 ModuleDefinition。
3. 按对象身份识别已访问模块，避免重复编译。
4. 检查模块导入循环。
5. 建立 ModuleRef。
6. 注册各模块 Provider。
7. 验证 exports 是否引用本模块 Provider 或合法的 imported export。
8. 建立每个 ModuleRef 的可见 Provider 索引。
9. 编译 Provider 依赖。
10. 生成启动顺序和销毁顺序。

模块图建议使用 `Map<ModuleDefinition, ModuleRef>` 记录定义到运行时模块的映射；不要用模块名称作为唯一身份，因为名称可能重复或缺失。

### 8.5 动态模块

动态模块适用于数据库连接、缓存实例、日志配置等需要参数化配置的模块。

建议后续支持：

```ts
interface DynamicModule extends ModuleDefinition {
  readonly module: ModuleDefinition;
}
```

示意：

```ts
DatabaseModule.forRoot({
  dialect: 'postgres',
  url: process.env.DATABASE_URL!,
});
```

设计要求：
- `forRoot()` 返回声明，不应直接连接数据库。
- 同一动态模块配置是否复用，由明确的模块实例身份决定。
- `forRoot()` / `forFeature()` 是上层包的约定，不应硬编码进 Core。
- Core 只负责编译动态模块定义及其 Provider。
- 第一版可以先支持普通 Module，确认模块图与生命周期稳定后再实现动态模块。

### 8.6 Global Module

不建议第一版提供全局模块。全局 Provider 会弱化模块边界，容易形成隐式依赖。

若确有需求，后续应使用显式 `global: true`，并要求：
- 只对应用内明确范围生效。
- 依赖图和诊断输出中标明来源。
- 不允许全局 Provider 静默覆盖局部 Provider。
- 文档鼓励业务模块通过 imports/exports 显式依赖。

---

## 9. Application：应用创建与运行

Application 是框架运行时的顶层对象，负责组装模块、容器和通用子系统。

### 9.1 创建入口

建议：

```ts
const app = await createApp(AppModule, {
  environment: process.env.NODE_ENV,
});
```

也可以拆分为同步创建与异步初始化：

```ts
const app = createApp(AppModule, options);

await app.init();
await app.start();
```

推荐采用第二种形式，便于测试只初始化而不监听端口。

### 9.2 Application 状态

```ts
export type ApplicationState =
  | 'created'
  | 'initializing'
  | 'initialized'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed';
```

状态转换必须受控：

```text
created
  -> initializing
  -> initialized
  -> starting
  -> running
  -> stopping
  -> stopped
```

任何初始化或启动阶段失败：
- 状态进入 `failed`。
- 记录原始错误和失败阶段。
- 释放已经成功创建的资源。
- 不允许继续进入 `running`。
- 重试行为第一版建议不支持；重新创建 Application 实例重试，避免部分初始化状态难以恢复。

### 9.3 生命周期 API

```ts
interface Application {
  readonly state: ApplicationState;
  readonly container: Container;

  init(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;

  resolve<T>(token: InjectionToken<T>): Promise<T>;
}
```

语义：
- `init()`：编译模块图、注册 Provider、校验依赖图、创建需要 eager 初始化的实例、执行模块初始化钩子。
- `start()`：执行应用启动钩子；通知扩展模块启动；完成后进入 running。
- `stop()`：停止接收新工作（由 HTTP / Scheduler 等扩展模块完成），执行停止钩子。
- `close()`：幂等地释放所有资源，销毁实例并清理事件订阅等。
- `close()` 应允许从 `initialized`、`running`、`failed` 等状态调用。

`stop()` 和 `close()` 应区分：停止服务不一定立即释放全部资源；关闭则必须完成资源释放。

### 9.4 最小启动示例

```ts
const app = createApp(AppModule);

try {
  await app.init();
  await app.start();
} catch (error) {
  await app.close();
  throw error;
}
```

HTTP 模块可以在自己的启动钩子中启动 Bun.serve；Core 不需要知道端口、路由或 Server 类型。

---

## 10. Lifecycle：生命周期钩子与资源释放

生命周期系统决定 Provider 何时初始化、何时启动、何时停止和销毁。它必须是明确、可预测且幂等的。

### 10.1 建议生命周期接口

```ts
export interface OnModuleInit {
  onModuleInit(): void | Promise<void>;
}

export interface OnApplicationBootstrap {
  onApplicationBootstrap(): void | Promise<void>;
}

/** 所有 bootstrap 钩子成功后执行；适合启动调度器、后台消费者等“应用已就绪”的工作。 */
export interface OnApplicationReady {
  onApplicationReady(): void | Promise<void>;
}

export interface OnApplicationShutdown {
  onApplicationShutdown(): void | Promise<void>;
}

export interface OnModuleDestroy {
  onModuleDestroy(): void | Promise<void>;
}
```

还可以支持显式资源释放接口：

```ts
export interface Disposable {
  dispose(): void | Promise<void>;
}
```

`onApplicationBootstrap` 与 `onApplicationReady` 语义不同：前者允许依赖其他模块完成启动，后者表示所有启动钩子已成功，适合开始接收流量或触发后台任务。以上钩子覆盖模块初始化、应用启动与就绪、应用关闭和资源释放。

### 10.2 生命周期执行顺序

建议定义如下顺序：

| 阶段 | 执行对象 | 顺序 |
|---|---|---|
| Module Compile | ModuleCompiler | 依赖模块优先 |
| Provider Instantiate | eager Singleton Provider | 依赖优先 |
| Module Init | 实现 `OnModuleInit` 的实例 | 依赖模块优先 |
| App Bootstrap | 实现 `OnApplicationBootstrap` 的实例 | 依赖优先 |
| App Ready | 实现 `OnApplicationReady` 的实例 | 全部 bootstrap 成功后按创建顺序 |
| Running | Application | 进入运行状态 |
| App Shutdown | 实现 `OnApplicationShutdown` 的实例 | 启动顺序的逆序 |
| Module Destroy | 实现 `OnModuleDestroy` 的实例 | 模块初始化顺序的逆序 |
| Dispose | Disposable 实例 | 创建顺序的逆序 |

需要在实现前确定是否把 `OnApplicationShutdown` 与 `OnModuleDestroy` 合并。无论最终接口如何，关闭顺序必须是确定的，并且在文档和测试中固定。

### 10.3 依赖顺序与销毁顺序

如果 A 依赖 B：
- 创建时先创建 B，再创建 A。
- 初始化时先初始化 B，再初始化 A。
- 销毁时先销毁 A，再销毁 B。

这样可以保证依赖方释放时，被依赖对象仍然可用。

### 10.4 资源释放规则

- Core 只对自己创建并拥有的实例负责释放。
- `useValue` 默认视为外部传入对象，除非显式标记由容器接管，否则不自动销毁。
- `useClass` / `useFactory` 创建的实例由对应 Scope 的 Store 管理。
- 同一实例只允许执行一次销毁流程。
- `close()` 必须幂等。
- 某个资源销毁失败，不应阻止其他资源继续释放。
- 多个销毁错误应聚合为 `AggregateError` 或框架统一的 ShutdownError，并保留每个原始错误。
- 关闭过程应支持可配置超时，但超时后不能假装资源已经成功释放；必须报告未完成项。

---

## 11. Configuration：配置管理

配置系统可以放在 Core，但应保持通用、轻量，不负责 `.env` 文件加载、远程配置中心或复杂 Schema 校验。

### 11.1 Core 配置职责

- 提供配置 Token 和配置 Provider 注册约定。
- 支持通过 `useValue` / `useFactory` 注入配置。
- 提供可选的 `ConfigService` 读取封装。
- 提供类型安全的 `get()` / `getOrThrow()`。
- 支持嵌套路径读取，但不强制 Core 负责配置源合并。

### 11.2 推荐接口

```ts
export interface ConfigReader {
  get<T>(key: string): T | undefined;
  getOrThrow<T>(key: string): T;
}
```

配置来源可以由 `@sunxjs/config` 扩展包提供：
- 环境变量。
- `.env` 文件。
- JSON / TOML。
- 远程配置中心。
- Secret Manager。

不要在 Core 中直接读取 `.env` 或把 `process.env` 作为唯一配置来源。应用创建时传入的配置应作为显式输入。

### 11.3 配置不可变性

初始化完成后，默认配置应视为只读。若支持热更新，应通过单独的配置更新事件和快照机制实现，不要让普通 `get()` 返回一个随时变化且无通知的对象。

---

## 12. Event Bus：进程内事件系统

Core 可以提供轻量的进程内 Event Bus，供模块之间进行低耦合通信。它不是消息队列，不提供跨进程投递和持久化。

### 12.1 功能范围

第一版：
- `on(event, handler)` 订阅。
- `once(event, handler)` 一次性订阅。
- `off(event, handler)` 取消订阅。
- `emit(event, payload)` 同步发布。
- `emitAsync(event, payload)` 等待异步监听器。
- 监听器错误收集与传播策略明确。
- Application 关闭时清理由应用管理的订阅。

### 12.2 类型安全事件

建议使用事件映射：

```ts
interface AppEvents {
  'user.created': { userId: string };
  'order.paid': { orderId: string; amount: number };
}

const events = createEventBus<AppEvents>();
events.on('user.created', (event) => {
  event.userId;
});
```

要求：
- Event Name 和 Payload 建立类型关联。
- 监听器注册返回 unsubscribe 函数。
- 同一事件多个监听器的执行顺序稳定（按注册顺序）。
- `emit()` 不应偷偷等待异步监听器。
- `emitAsync()` 应明确采用顺序或并发执行策略。第一版建议顺序执行，语义更可预测；需要并行时由调用者显式 `Promise.all`。
- 事件名应避免过度依赖字符串拼接；可以由模块统一导出事件类型。

### 12.3 与消息队列的边界

Event Bus 只适用于同一进程内的即时通知：
- 不保证持久化。
- 不保证进程崩溃后重放。
- 不保证跨实例广播。
- 不提供消费确认和重试。
- 不适合承载可靠业务事件。

需要可靠投递时使用独立 Queue / Event Bus Adapter。

---

## 13. Extension：扩展机制

Core 必须允许 HTTP、Cache、Database、Logger 等包以插件方式接入，但不能知道它们的具体实现。

### 13.1 Extension 设计目标

- 外部包可以在应用创建阶段注册模块、Provider 和生命周期钩子。
- 外部包可以向 Application 暴露受类型约束的能力。
- Core 不依赖扩展包。
- 扩展注册顺序和执行顺序明确。
- 扩展启动失败时可以触发应用启动失败与回滚。
- 扩展不能绕过 Module 可见性规则随意读取内部 Provider。

### 13.2 推荐 Extension 契约

```ts
export interface CoreExtension {
  readonly name: string;
  register?(context: ExtensionRegisterContext): void | Promise<void>;
  onApplicationBootstrap?(
    context: ExtensionRuntimeContext,
  ): void | Promise<void>;
  onApplicationShutdown?(
    context: ExtensionRuntimeContext,
  ): void | Promise<void>;
}
```

`ExtensionRegisterContext` 只提供注册所需的受限能力，例如注册 Provider、声明模块或添加生命周期钩子；不要把 Container 的所有内部 API 暴露给扩展。

### 13.3 Extension 与 Module 的关系

推荐让大多数扩展以 Module 的形式接入：
- HTTP 包导出 `HttpModule`。
- Cache 包导出 `CacheModule`。
- Database 包导出 `DatabaseModule`。
- Logger 包导出 `LoggerModule`。

`CoreExtension` 用于那些确实需要在应用级参与启动或关闭的横切扩展，不应与 Module 形成两套重复的 Provider 注册系统。

---

## 14. Error Handling：错误模型

Core 的错误需要帮助开发者定位“哪个模块、哪个 Provider、哪条依赖链、哪个生命周期阶段”出现问题。

### 14.1 错误类型

建议至少定义：

| 错误 | 场景 |
|---|---|
| `CoreError` | Core 错误基类 |
| `ModuleDefinitionError` | Module 定义非法 |
| `ModuleCircularDependencyError` | 模块导入循环 |
| `ProviderRegistrationError` | Provider 重复或定义不合法 |
| `ProviderNotFoundError` | 找不到可见 Provider |
| `ProviderNotExportedError` | Provider 存在但未从模块导出 |
| `CircularDependencyError` | Provider 依赖循环 |
| `DependencyMetadataError` | Transform Metadata 缺失、版本不兼容或 unresolved |
| `ScopeViolationError` | 生命周期依赖违规 |
| `LifecycleError` | 初始化、启动、停止或销毁钩子失败 |
| `ApplicationStateError` | 非法 Application 状态转换 |
| `ExtensionError` | 扩展注册或执行失败 |

### 14.2 错误上下文

错误至少包含：
- `name`：异常类名。
- `message`：可读信息。
- `cause`：原始错误。
- `moduleName`：模块名称（如有）。
- `providerToken`：Provider Token 名称。
- `dependencyPath`：完整依赖链。
- `phase`：compile / resolve / init / start / stop / dispose。
- `suggestion`：可执行的修复建议。

错误消息应面向开发者，而不只是运行时异常。例如：

```text
ProviderNotFoundError

Cannot resolve dependency "UserRepository" at parameter 0
of provider "UserService" in module "UserModule".

Resolution path:
  UserModule.UserService
  -> UserModule.UserRepository

Possible causes:
  - UserRepository is not registered in UserModule.
  - The module that exports UserRepository is not imported.
  - The dependency type cannot be represented as a runtime token.
```

### 14.3 错误传播

- 解析错误保留完整依赖链。
- 生命周期错误保留失败阶段和 Provider。
- 关闭阶段应尽量释放全部资源，再统一报告错误。
- 不要捕获错误后只打印日志并继续启动。
- Core 不内置 Logger；允许用户传入诊断回调或由 Logger 模块订阅诊断事件。

---

## 15. Diagnostics：诊断与可观测性

Core 应提供结构化诊断能力，但不应内置具体日志、指标或 tracing SDK。

### 15.1 诊断事件

建议覆盖：
- `application.state.changed`
- `module.compiled`
- `provider.registered`
- `provider.resolution.started`
- `provider.resolution.completed`
- `provider.resolution.failed`
- `provider.instance.created`
- `provider.instance.disposed`
- `lifecycle.hook.started`
- `lifecycle.hook.completed`
- `lifecycle.hook.failed`

### 15.2 诊断开销

诊断必须可关闭或分级：
- 默认只保留必要错误信息。
- Debug 模式记录依赖链和生命周期细节。
- Performance 模式记录阶段耗时。
- 不要在每次 `resolve()` 时无条件创建大量诊断对象。
- 不要为每个 Provider 实例创建高开销 Span。
- 诊断回调抛错不能影响容器正常工作；应隔离诊断通道异常。

### 15.3 依赖图输出

提供只读依赖图快照，供 CLI / DevTools 使用：

```ts
interface DependencyGraphSnapshot {
  readonly modules: readonly ModuleNode[];
  readonly providers: readonly ProviderNode[];
  readonly edges: readonly DependencyEdge[];
}
```

可用于：
- 输出模块依赖关系。
- 输出 Provider 依赖关系。
- 检测不可达 Provider。
- 发现重复注册和潜在生命周期问题。
- 可视化依赖链。
- 生成启动报告。

Core 只负责提供结构化数据，不负责内置图形界面。

---

## 16. 性能设计要求

性能应以真实工作负载和基准测试验证，不要单纯追求代码短或抽象层少。

### 16.1 启动阶段优化

启动阶段允许做相对昂贵的编译和校验，换取运行阶段更低开销：

- Module 图只编译一次。
- Provider Registry 使用 Map 建立 Token 索引。
- 每个 ModuleRef 预计算可见 Provider 索引。
- 每个 Class 的 Metadata 只读取和校验一次。
- Provider 依赖列表编译为稳定数组。
- 循环依赖和 Scope 违规尽可能在启动阶段发现。
- Lifecycle 执行顺序在启动前计算完成。

### 16.2 运行阶段优化

- Token 查找使用 `Map`，避免遍历 Provider 数组。
- Singleton / Scoped 使用 Map 缓存实例。
- 创建中的 Promise 复用，避免并发重复初始化。
- Transient 不进行无意义缓存。
- 不在热路径中反复解析 Metadata。
- 不在每次解析时重新计算模块可见性。
- 不为每次依赖解析创建完整依赖图副本。
- 诊断信息按需生成。
- 避免深层 Proxy、反射扫描和运行时装饰器遍历。

### 16.3 Map 与索引结构

推荐：
- `Map<InjectionToken, CompiledProvider>`：模块本地 Provider 索引。
- `Map<InjectionToken, InstanceEntry>`：Singleton / Scoped 实例缓存。
- `Map<ModuleDefinition, ModuleRef>`：模块定义去重。
- `Set<InjectionToken>`：当前依赖解析链循环检测。
- `WeakMap<Function, Metadata>`：可选 Metadata Reader 缓存。

是否使用 WeakMap 应由实际访问模式决定；Application 生命周期内普通 Map 也可能更快且更容易诊断。不要为了“看起来高级”而到处使用 WeakMap。

### 16.4 避免不必要的异步

- Class 构造函数同步执行。
- `resolve()` 可以统一返回 Promise，简化异步 Factory 语义；但应评估所有同步 Provider 都被 Promise 包装的成本。
- 如果性能测试证明 Promise 开销显著，可考虑内部区分同步/异步解析，但不要一开始维护两套复杂解析引擎。
- 生命周期钩子统一支持同步和异步返回值。
- `useValue` 解析不应额外创建 Promise 链，除非公共 API 的统一异步契约要求如此。

### 16.5 基准测试

至少建立以下 benchmark：
1. 单 Provider 注册与查找。
2. 100 / 1,000 / 10,000 个 Provider 的 Token 查找。
3. 10 层、50 层依赖链的首次实例化。
4. Singleton 热缓存解析。
5. Scoped 热缓存解析。
6. Transient 创建。
7. 多请求并发首次解析同一个 Singleton。
8. Module 图编译。
9. 含大量模块和 exports 的可见性索引构建。
10. 生命周期启动与关闭。

对比基线：
- 手动 `new`。
- 简单 Map + 工厂。
- Core Container。
- 可选与其他 DI 容器比较。

Benchmark 必须报告 Bun 版本、机器信息、样本数和统计方式。不要把单次测量结果当作性能结论。

---

## 17. TypeScript API 与开发体验

Core 的公共 API 应尽量让用户在编写 Provider 和模块时获得类型推导，而不是要求大量泛型手动标注。

### 17.1 类型安全 Provider

目标体验：

```ts
interface Storage {
  get(key: string): Promise<string | null>;
}

const STORAGE = createToken<Storage>('storage');

const storageProvider: FactoryProvider<Storage> = {
  provide: STORAGE,
  useFactory: (config: StorageConfig) => createStorage(config),
  inject: [STORAGE_CONFIG],
};
```

Factory `inject` 与 `useFactory` 参数类型之间的自动关联可以分阶段实现：
- 第一版先保证返回类型和 Token 类型安全。
- 后续通过 tuple 泛型把 `inject` 的 Token 类型映射到工厂参数类型。
- 不要通过 `any` 大面积抹平类型问题。
- 内部实现可以使用受控的类型断言，但公共 API 不应泄露不安全类型。

### 17.2 Class Provider 简写

建议允许：

```ts
providers: [
  UserService,
  UserRepository,
  {
    provide: MAILER,
    useClass: SmtpMailer,
  },
]
```

裸 Class 等价于：

```ts
{
  provide: UserService,
  useClass: UserService,
}
```

如果裸 Class 的构造函数依赖无法解析，应在启动校验阶段给出错误。

### 17.3 可选注入

可选依赖必须显式声明，不能把“Provider 没注册”一律视为可选。

建议后续定义：

```ts
interface OptionalDependency<T> {
  readonly token: InjectionToken<T>;
  readonly optional: true;
}
```

第一版如果暂不实现，可使用 Factory Provider 提供默认值。

### 17.4 多实现 / 多 Provider

第一版同一模块同一个 Token 默认唯一。多实现能力建议后续通过 `multi: true` 或专门的 MultiToken 机制实现，不要直接允许重复 Provider 后返回不确定的某一个。

多实现必须定义：
- 返回类型是只读数组还是迭代器。
- 注册顺序是否稳定。
- 导出时是否整体导出。
- 不同模块的多 Provider 如何合并。
- Scope 是否逐个 Provider 独立计算。

### 17.5 测试覆盖与 Override

Core 应提供独立测试能力：

```ts
const app = createApp(AppModule, {
  overrides: [
    {
      provide: Mailer,
      useValue: fakeMailer,
    },
  ],
});

await app.init();
```

也可以提供 `TestApplication` / `TestingModule`，但第一版不需要额外建设复杂测试 DSL。只要可以创建隔离的 Application、覆盖 Provider、执行初始化并关闭即可。

测试要求：
- 每个测试使用独立 Container / Application。
- 测试结束必须 `close()`。
- Override 只影响当前 Application，不得污染全局注册表。
- 允许覆盖 Class / Factory / Value Provider。
- 默认检测无效 Override Token，避免拼错后测试仍使用真实 Provider。

---

## 18. 建议的包目录结构

建议初期采用职责清晰但不过度拆分的结构：

```text
packages/core/
  src/
    application/
      application.ts
      application-options.ts
      application-state.ts
      create-application.ts

    container/
      container.ts
      injector.ts
      resolution-context.ts
      instance-store.ts
      provider-registry.ts
      compiled-provider.ts

    module/
      module-definition.ts
      define-module.ts
      module-compiler.ts
      module-ref.ts
      module-graph.ts

    provider/
      provider.ts
      provider-scope.ts
      provider-validator.ts

    token/
      injection-token.ts
      create-token.ts
      token-name.ts

    metadata/
      metadata-symbol.ts
      metadata-reader.ts
      metadata-types.ts

    lifecycle/
      lifecycle-manager.ts
      lifecycle-hooks.ts
      disposable.ts

    context/
      scope-context.ts
      resolution-context.ts

    config/
      config-reader.ts

    event/
      event-bus.ts
      event-types.ts

    extension/
      core-extension.ts
      extension-registry.ts

    diagnostics/
      diagnostic.ts
      diagnostic-reporter.ts
      dependency-graph.ts

    errors/
      core-error.ts
      error-codes.ts
      provider-errors.ts
      module-errors.ts
      lifecycle-errors.ts

    utils/
      deferred.ts
      is-promise-like.ts

    index.ts

  test/
    token.test.ts
    provider-registry.test.ts
    injector.test.ts
    scope.test.ts
    module-compiler.test.ts
    lifecycle.test.ts
    application.test.ts
    event-bus.test.ts
    integration/
      constructor-injection.test.ts
      module-visibility.test.ts
      application-shutdown.test.ts

  package.json
  tsconfig.json
```

说明：
- `ResolutionContext` 只保留一个真实实现，目录结构中不要在 `container/` 和 `context/` 各维护一份；可选择放在 `container/`，`context/` 只放 ScopeContext。
- 第一版可以暂不实现 `config/`、`event/`、`extension/` 的完整功能，先保证 Container / Module / Application / Lifecycle。
- 不要为了目录看起来完整而创建大量只有一个空导出文件的目录。
- `index.ts` 只导出稳定公共 API，不要把内部类全部暴露。

---

## 19. 公共 API 草案

以下为目标 API 形态，不要求第一轮一次性实现全部内容。

```ts
// Application
export { createApp } from './application/create-application';
export type {
  Application,
  ApplicationOptions,
  ApplicationState,
} from './application/application';

// Module
export { defineModule } from './module/define-module';
export type { ModuleDefinition } from './module/module-definition';

// Token
export { createToken } from './token/create-token';
export type { InjectionToken } from './token/injection-token';

// Provider
export type {
  Provider,
  ClassProvider,
  ValueProvider,
  FactoryProvider,
  AliasProvider,
  ProviderScope,
} from './provider/provider';

// Lifecycle
export type {
  OnModuleInit,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleDestroy,
  Disposable,
} from './lifecycle/lifecycle-hooks';

// Context
export type { ScopeContext } from './context/scope-context';

// Event
export { createEventBus } from './event/event-bus';

// Errors
export {
  CoreError,
  ProviderNotFoundError,
  CircularDependencyError,
  DependencyMetadataError,
} from './errors';
```

建议第一版先对外稳定以下 API：
- `createApp`
- `defineModule`
- `createToken`
- Provider 类型
- 生命周期接口
- Scope 类型
- 核心错误类型

Container、Injector、ModuleRef 是否导出应谨慎决定。若要导出，优先暴露窄接口，不要把内部 Registry、InstanceStore 等实现细节变成公共 API。

---

## 20. 关键行为约定（必须形成测试）

AI Agent 实现时必须把以下行为固化为测试，避免不同模块各自理解。

### 20.1 Provider

- [ ] Class Provider 可以通过 Transform Metadata 自动注入。
- [ ] Value Provider 返回注册的同一引用。
- [ ] Factory Provider 按 inject 顺序解析参数。
- [ ] Alias Provider 与目标 Token 返回同一实例。
- [ ] 同一模块重复注册 Token 会报错。
- [ ] Override 只影响当前 Application。
- [ ] Provider 缺失时错误包含模块和依赖链。

### 20.2 Scope

- [ ] Singleton 在同一个 Application 内只创建一次。
- [ ] 不同 Application 不共享 Singleton 实例。
- [ ] Scoped 在同一 ScopeContext 内只创建一次。
- [ ] 不同 ScopeContext 不共享 Scoped 实例。
- [ ] Transient 每次解析创建新实例。
- [ ] 并发首次解析 Singleton 不会重复创建。
- [ ] Singleton 依赖 Scoped 会被拒绝。
- [ ] ScopeContext.dispose() 只销毁本上下文拥有的实例。

### 20.3 Module

- [ ] 本模块可以解析自己的 Provider。
- [ ] 导入模块只能访问 exports。
- [ ] 未导出的 Provider 不可见。
- [ ] Re-export 行为明确。
- [ ] 同一个模块定义被多个模块导入时默认只编译一次。
- [ ] Module 导入循环在 init 阶段报错。
- [ ] Provider 由声明它的模块拥有，不因导入而重复创建。

### 20.4 Lifecycle

- [ ] 依赖先创建、先初始化、后销毁。
- [ ] 生命周期钩子支持同步和异步。
- [ ] 同一实例销毁钩子最多执行一次。
- [ ] close() 幂等。
- [ ] 某个实例销毁失败不阻止其他实例释放。
- [ ] init/start 失败时回滚已创建资源。
- [ ] Application 状态转换非法时抛出明确错误。

### 20.5 Transform 协作

- [ ] Core 能读取 Transform 生成的 Metadata。
- [ ] Metadata 版本不兼容时抛出明确错误。
- [ ] unresolved 参数不会被静默忽略。
- [ ] Metadata 缺失时提示 preload/build transform 配置。
- [ ] 显式 Factory Provider 不依赖 Transform。
- [ ] 循环模块引用和循环 Provider 依赖分别测试。

### 20.6 Event / Diagnostics

- [ ] 事件监听顺序稳定。
- [ ] once 监听器只触发一次。
- [ ] unsubscribe 后不再触发。
- [ ] 异步监听器错误传播策略明确。
- [ ] Diagnostics 关闭时不产生明显热路径开销。
- [ ] 诊断回调异常不会破坏应用运行。

---

## 21. 实现优先级与开发路线

不要一次性把 Core 所有子系统都实现。先做正确的 DI / Module / Lifecycle 主干，再扩展辅助能力。

### P0：运行内核最小闭环

目标：能启动一个模块化应用，并完成构造函数自动注入。

1. Token 类型与 `createToken()`。
2. Provider 类型与注册校验。
3. Transform Metadata Contract / Reader。
4. InstanceStore。
5. ResolutionContext。
6. Injector 基础解析。
7. Singleton Scope。
8. ModuleDefinition / `defineModule()`。
9. ModuleCompiler 与 imports / providers / exports。
10. Application `init()` / `close()`。
11. Provider 缺失、循环依赖、Metadata 错误。
12. Bun 真实运行环境集成测试。

验收示例：

```ts
class UserRepository {}

class UserService {
  constructor(readonly repository: UserRepository) {}
}

const UserModule = defineModule({
  providers: [UserRepository, UserService],
  exports: [UserService],
});

const AppModule = defineModule({
  imports: [UserModule],
});

const app = createApp(AppModule);

await app.init();

const userService = await app.resolve(UserService);
// userService.repository 是 UserRepository 实例

await app.close();
```

### P1：生命周期和作用域完善

1. 生命周期接口与执行顺序。
2. 初始化失败回滚。
3. Scoped ScopeContext。
4. Transient Scope。
5. 创建中 Promise 去重。
6. Scope 依赖规则。
7. Application 状态机。
8. Provider Override / 测试支持。

### P2：模块能力与扩展性

1. 动态模块。
2. Re-export。
3. Extension Registry。
4. Event Bus。
5. ConfigReader。
6. 依赖图快照。
7. 结构化 Diagnostics。
8. 可选依赖。

### P3：高级能力（有明确需求后再做）

1. Multi Provider。
2. Global Module。
3. 条件 Provider。
4. 延迟 Provider / Provider Handle。
5. 更丰富的应用上下文。
6. 容器热更新。
7. DevTools 可视化。

不要在 P0 阶段实现 `forwardRef`、字段注入、自动属性注入、复杂装饰器系统、全局模块和多容器继承。这些功能会扩大状态空间，且不是构造函数 DI 的必要条件。

---

## 22. 给 AI Agent 的实施约束

AI Agent 开发 Core 时必须遵循：

1. **先检查仓库现状**：阅读根目录 `AGENTS.md`、`package.json`、workspace 配置、TypeScript 配置、Transform 包和现有测试；不要假设目录或工具链。
2. **先写设计再改代码**：开始每个阶段前，先列出要新增/修改的文件、公开 API 和测试范围。
3. **分阶段提交实现**：严格按 P0 → P1 → P2 推进；不要一次生成整个 Core。
4. **不擅自扩大依赖**：Core 不增加第三方运行时依赖；如确实需要，先说明原因和替代方案。
5. **保持 Transform / Core 契约一致**：先确认 Metadata Symbol、版本、字段和 unresolved 语义，再实现 Reader。
6. **不把内部实现暴露为公共 API**：只导出必要类型和函数。
7. **类型优先**：避免公共 API 中出现宽泛 `any`；确需使用时将其限制在实现边界并添加说明。
8. **不要静默降级**：依赖缺失、Metadata 不完整、模块不可见和 Scope 违规必须明确报错。
9. **所有资源都有所有者**：每个创建的实例必须能确定由 Application、ScopeContext 还是外部调用者负责释放。
10. **并发场景必须测试**：尤其是 Singleton 首次创建、Scoped 首次创建和并发 close。
11. **先正确再优化**：先建立可读、可验证的实现，再通过 Bun benchmark 优化热路径。
12. **不为未来臆造抽象**：没有真实需求的接口、工厂、基类和配置项不要提前创建。
13. **每个阶段必须运行检查**：类型检查、单元测试、集成测试和构建；具体命令以仓库现有脚本为准。
14. **文档同步更新**：公共 API、错误行为、生命周期顺序或 Metadata 协议发生变化时同步更新文档和测试。

---

## 23. 关键架构决策总结

| 决策 | 第一版建议 | 原因 |
|---|---|---|
| DI 元数据 | Transform 生成，Core 读取 | Core 不承担 TS AST 分析 |
| Token | Class / Symbol / String | 覆盖自动注入和显式注入 |
| Provider | Class / Value / Factory / Alias | 满足绝大多数对象注册场景 |
| Scope | Singleton / Scoped / Transient | 简洁且覆盖常见生命周期 |
| 默认 Scope | Singleton | 符合常见 Service 使用习惯 |
| Module | 显式 imports / providers / exports | 依赖关系清晰 |
| Module 编译 | init 阶段一次性编译 | 减少运行时查找和校验 |
| 循环依赖 | 第一版禁止并给出依赖链 | 避免半初始化对象复杂性 |
| 异步依赖 | Factory 可异步；Class 构造同步 | 生命周期语义更清晰 |
| 资源释放 | 按实例所有权和 Scope 管理 | 防止泄漏和重复销毁 |
| Application | 显式状态机 | 启停行为可预测 |
| Event Bus | 进程内、非持久化 | 不与消息队列混淆 |
| Configuration | Core 提供读取契约，外部包提供来源 | 避免 Core 变成配置平台 |
| Extension | 以 Module 为主，少量应用级 Hook | 避免两套注册系统 |
| Runtime Dependency | 零第三方依赖 | 保持内核轻量、可控 |
| 高级功能 | 延后到真实需求出现 | 控制复杂度和维护成本 |

**最终目标：Core 应该是一个小而可靠的运行时内核。** 它只负责模块化应用运行所必需的对象管理、依赖解析、生命周期和扩展契约。所有具体基础设施都通过 Module、Provider 和明确的扩展接口接入。这样既能保持性能和边界清晰，也能让框架后续持续演进，而不被 Core 的历史实现限制。
