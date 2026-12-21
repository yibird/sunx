# 循环依赖 (Circular Dependency)

在许多 DI 框架里，一旦 `OrdersModule` 和 `BillingModule`（或 `OrderService` 和 `BillingService`）相互引用，文档通常会让你套上一层 `forwardRef(() => ...)` 把错误压下去。**Sunx 刻意不提供 `forwardRef()`**——而是把所有循环依赖视为架构边界设计信号，在 `app.init()` 阶段直接拦截并打印完整环路路径。

相关基础概念请参阅 [模块引用与发现](/guide/core/module-reference)、[事件总线](/guide/core/event-bus) 与 [诊断与错误](/guide/core/diagnostics)。

## 为什么 Sunx 拒绝循环依赖，而不是提供 `forwardRef()`？

使用 `forwardRef()` 往往会在短期内“跑通启动”，却在长期埋下更隐蔽的线上故障：

- **构造期出现未初始化的 `undefined`**：被代理延迟回填的属性在构造函数体或字段初始化器执行时仍可能是 `undefined`，只在某条偶发路径崩溃。
- **启动顺序与销毁顺序不再确定**：一旦依赖图不再是有向无环图（DAG），“谁先初始化、启动失败谁先回滚、关闭时谁先释放”就失去了严格拓扑语义。
- **削弱类型与静态分析**：`forwardRef` 绕过了编译期依赖图校验，让模块边界腐化成相互纠缠的网状结构。

在 `@sunxjs/core` 中，所有循环都会在编译或同步构造期间立刻失败，并附带精确路径：

| 错误类 | 触发时机 | 典型环路场景 | 错误输出格式 |
| --- | --- | --- | --- |
| `ModuleCircularDependencyError` | `app.init()` 模块图遍历 | `OrdersModule` `imports` `BillingModule`，后者又 `imports` `OrdersModule` | `Module import cycle detected:` + `OrdersModule -> BillingModule -> OrdersModule` |
| `CircularDependencyError` | `app.init()` 依赖图链接（及构造期 `inject()` 同步调用栈） | `ServiceA` 依赖 `ServiceB`，`ServiceB` 又依赖 `ServiceA`；或 `useAlias` 形成别名环 | `Circular dependency detected:` + `OrdersModule.OrderService -> BillingModule.BillingService -> OrdersModule.OrderService` |

:::info 可选依赖与别名也会参与成环检测

即使某条边标记为 `{ token, optional: true }`（且目标 Token 在当前模块可见），或者环路经过了 `useAlias` 别名转发，编译器依然会准确检出并抛出 `CircularDependencyError`。

:::

## 三种标准解耦重构模式

遇到循环依赖报错时，请按以下**推荐优先级**选择重构方式。

### 模式 1（最推荐）：抽取共享的只读查询 / 仓储 Provider

绝大多数业务循环并不是真的需要双向交互，而是**两个服务各自都需要对方的一部分基础数据能力**。把它抽成一个只往下依赖的叶子服务（如 `OrderQueryService`），依赖图立刻恢复清晰的 DAG：

```
重构前（成环）：OrdersService <──> BillingService
重构后（DAG）： OrdersService ──> OrderQueryService <── BillingService
```

**重构前（`app.init()` 抛出 `CircularDependencyError`）：**

```ts
import { defineModule } from "@sunxjs/core";

class OrderService {
  // 使用 getter 延迟求值以避开同文件 TDZ，真实循环会在 app.init() 被静态拦截
  static get inject() {
    return [BillingService];
  }
  constructor(private readonly billing: BillingService) {}

  findOrderAmount(orderId: string) {
    return orderId === "o1" ? 1000 : 0;
  }

  createOrder(orderId: string) {
    return this.billing.charge(orderId);
  }
}

class BillingService {
  static readonly inject = [OrderService];
  constructor(private readonly orders: OrderService) {}

  charge(orderId: string) {
    const amount = this.orders.findOrderAmount(orderId);
    return { orderId, amount, paid: true };
  }
}

export const BrokenModule = defineModule({
  name: "BrokenModule",
  providers: [OrderService, BillingService],
});
```

**重构后（抽取 `OrderQueryService` 恢复无环图）：**

```ts
import { defineModule, Injectable } from "@sunxjs/core";

/** 叶子查询服务：零反向依赖，可安全放在共享模块并对外 exports */
@Injectable()
class OrderQueryService {
  findOrderAmount(orderId: string) {
    return orderId === "o1" ? 1000 : 0;
  }
}

@Injectable(OrderQueryService) // BillingService 只依赖底层查询能力
class BillingService {
  constructor(private readonly orderQuery: OrderQueryService) {}

  charge(orderId: string) {
    const amount = this.orderQuery.findOrderAmount(orderId);
    return { orderId, amount, paid: true };
  }
}

@Injectable(OrderQueryService, BillingService) // OrderService 单向编排二者
class OrderService {
  constructor(
    private readonly orderQuery: OrderQueryService,
    private readonly billing: BillingService,
  ) {}

  createOrder(orderId: string) {
    const amount = this.orderQuery.findOrderAmount(orderId);
    return amount > 0 ? this.billing.charge(orderId) : null;
  }
}

export const OrdersModule = defineModule({
  name: "OrdersModule",
  providers: [OrderQueryService, BillingService, OrderService],
  exports: [OrderService, OrderQueryService],
});
```

### 模式 2：通过内建 `EVENT_BUS` 做事件驱动解耦

当“模块 A 完成某个动作后需要通知模块 B 执行副作用”（如订单创建后触发账单开票、积分发放、缓存失效）时，**发布方根本不需要知道订阅方的存在**。双方各自只注入内建全局 Token `EVENT_BUS`：

- 发布方调用 `emit()`（同步通知，不等待异步结果）或 `await emitAsync()`（按注册顺序串行 `await`）；
- 订阅方实现 `OnModuleInit` 在启动期完成订阅，并实现 `Disposable` 释放退订函数。

**重构前（`OrdersModule` 与 `BillingModule` 互相 `imports`，抛出 `ModuleCircularDependencyError`）：**

```ts
// orders.module.ts
import { defineModule } from "@sunxjs/core";
import { BillingModule } from "./billing.module.ts";
import { OrderService } from "./order.service.ts";

export const OrdersModule = defineModule({
  name: "OrdersModule",
  imports: [BillingModule], // 1. OrdersModule 导入 BillingModule
  providers: [OrderService],
  exports: [OrderService],
});

// billing.module.ts
import { defineModule } from "@sunxjs/core";
import { OrdersModule } from "./orders.module.ts";
import { BillingService } from "./billing.service.ts";

export const BillingModule = defineModule({
  name: "BillingModule",
  imports: [OrdersModule], // 2. BillingModule 又反向导入 OrdersModule → ModuleCircularDependencyError
  providers: [BillingService],
  exports: [BillingService],
});
```

**重构后（双方都只依赖内建 `EVENT_BUS`，零模块间反向依赖）：**

```ts
import {
  defineModule,
  EVENT_BUS,
  Injectable,
  type Disposable,
  type EventBus,
  type OnModuleInit,
} from "@sunxjs/core";

export const ORDER_CONFIRMED = "order.status.confirmed";

export interface OrderConfirmedPayload {
  readonly orderId: string;
  readonly amountCents: number;
}

@Injectable(EVENT_BUS)
export class OrderService {
  constructor(private readonly bus: EventBus) {}

  async confirm(orderId: string, amountCents: number) {
    // 1. 完成自身状态持久化
    const payload: OrderConfirmedPayload = { orderId, amountCents };

    // 2. 发布进程内事件：同步非阻塞用 emit()；需要等待下游串行完成用 await emitAsync()
    await this.bus.emitAsync(ORDER_CONFIRMED, payload);
  }
}

@Injectable(EVENT_BUS)
export class BillingSubscriber implements OnModuleInit, Disposable {
  private unsubscribe?: () => void;

  constructor(private readonly bus: EventBus) {}

  onModuleInit() {
    // 在 onModuleInit 订阅，确保所有 eager Singleton 已构造完成
    this.unsubscribe = this.bus.on(ORDER_CONFIRMED, async (raw) => {
      const payload = raw as OrderConfirmedPayload;
      // 生成账单或写入台账
      console.log(`Generating invoice for ${payload.orderId}: ${payload.amountCents}`);
    });
  }

  dispose() {
    // 退订函数是幂等的
    this.unsubscribe?.();
  }
}

export const OrdersModule = defineModule({
  name: "OrdersModule",
  providers: [OrderService],
  exports: [OrderService],
});

export const BillingModule = defineModule({
  name: "BillingModule",
  providers: [BillingSubscriber],
});
```

:::tip 想要强类型事件负载？

如果需要对事件名与 payload 做编译期约束，可用 `createEventBus<OrderEvents>()` 创建专属总线并放到独立共享模块（如 `OrderEventsModule`）中导出；如果消息**绝不能因进程重启而丢失**，请改用 `@sunxjs/queue`。详见 [事件总线](/guide/core/event-bus)。

:::

### 模式 3（最后手段）：在 `onModuleInit` 或方法体内通过 `MODULES` 延迟解析

极少数基础设施或插件扩展场景（例如路由发现、审计桥接器、历史代码渐进迁移）在编译期无法消解反向调用。此时可以注入内建 `MODULES`（`ModuleRegistry`），**在 `init()` 完成构造后的 `onModuleInit()` 或方法调用期**，按模块定义对象取得目标模块的窄句柄 `ModuleRef`：

**重构前（构造期互相注入，抛出 `CircularDependencyError`）：**

```ts
import { defineModule } from "@sunxjs/core";

class AuditService {
  // 使用 getter 避开同文件 TDZ，让真实循环在 app.init() 报错
  static get inject() {
    return [PluginRegistry];
  }
  constructor(private readonly plugins: PluginRegistry) {}
}

class PluginRegistry {
  static readonly inject = [AuditService];
  constructor(private readonly audit: AuditService) {}
}

export const CorePluginsModule = defineModule({
  name: "CorePluginsModule",
  providers: [AuditService, PluginRegistry],
});
```

**重构后（构造期不形成环，在 `onModuleInit()` 后通过 `MODULES.module(Def)` 按需获取）：**

```ts
import {
  defineModule,
  Injectable,
  MODULES,
  type ModuleRegistry,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable()
export class AuditService {
  record(action: string) {
    console.log(`[audit] ${action}`);
  }
}

export const AuditModule = defineModule({
  name: "AuditModule",
  providers: [AuditService],
  exports: [AuditService],
});

@Injectable(MODULES)
export class PluginRegistry implements OnModuleInit {
  private audit?: AuditService;

  constructor(private readonly registry: ModuleRegistry) {}

  onModuleInit() {
    // 仅在 onModuleInit（所有 eager Singleton 构造完成后）或方法调用期获取 ModuleRef
    const auditRef = this.registry.module(AuditModule);
    this.audit = auditRef.get(AuditService);
  }

  register(pluginName: string) {
    this.audit?.record(`registered:${pluginName}`);
  }
}

export const PluginsModule = defineModule({
  name: "PluginsModule",
  imports: [AuditModule], // 确保 AuditModule 确实存在于当前应用依赖图中
  providers: [PluginRegistry],
  exports: [PluginRegistry],
});
```

:::warning 谨慎使用 `MODULES`

- **不要**在构造函数体里通过 `this.registry.module(...)` 反向读取正在构造的依赖——同步路径依然会触发运行时 `CircularDependencyError`。
- **不要**把 `MODULES` 当作全局 Service Locator。它仅适用于框架集成包或极少数无法建立静态 DAG 的扩展边界；业务服务请始终优先使用模式 1 或模式 2。
- 目标模块定义必须在当前应用依赖图中被导入，否则 `registry.module(Def)` 会抛出 `ModuleDefinitionError`。

:::

## 下一步

- 深入理解 `ModuleRef` 与框架级模块发现机制：[模块引用与发现](/guide/core/module-reference)
- 掌握 `EVENT_BUS`、`createEventBus()` 与队列选型：[事件总线](/guide/core/event-bus)
- 使用 `app.graph()` 在 CI 中自动拦截越界依赖：[诊断与错误](/guide/core/diagnostics)
