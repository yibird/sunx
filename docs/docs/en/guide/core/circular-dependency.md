# Circular Dependency

When `OrdersModule` and `BillingModule` (or `OrderService` and `BillingService`) reference each other, many DI frameworks ask you to suppress the error with `forwardRef(() => ...)`. **Sunx deliberately omits `forwardRef()`** — circular dependencies are treated as architectural design feedback and rejected at `app.init()` with exact cycle paths.

For related background, see [Module reference](/en/guide/core/module-reference), [EventBus](/en/guide/core/event-bus), and [Diagnostics & errors](/en/guide/core/diagnostics).

## Why Sunx Rejects Cycles Instead of Offering `forwardRef()`

`forwardRef()` gets an app past startup quickly, at the cost of subtler production bugs:

- **`undefined` references during construction**: lazily patched properties can still be `undefined` inside constructors or field initializers, failing only on cold paths.
- **Undefined startup and teardown order**: once a dependency graph stops being a directed acyclic graph (DAG), initialization order, startup rollback order, and shutdown order lose strict topological semantics.
- **Weaker typing and static guarantees**: `forwardRef` hides architectural coupling instead of keeping module boundaries clean and verifiable.

`@sunxjs/core` fails fast during compilation or synchronous construction with full paths:

| Error Class | When Thrown | Typical Cycle | Diagnostic Output |
| --- | --- | --- | --- |
| `ModuleCircularDependencyError` | Module graph traversal in `app.init()` | `OrdersModule` imports `BillingModule`, which imports `OrdersModule` | `Module import cycle detected:` + `OrdersModule -> BillingModule -> OrdersModule` |
| `CircularDependencyError` | DAG linking in `app.init()` (and runtime `inject()` sync stack) | `ServiceA` depends on `ServiceB`, which depends on `ServiceA`; or `useAlias` cycles | `Circular dependency detected:` + `OrdersModule.OrderService -> BillingModule.BillingService -> OrdersModule.OrderService` |

:::info Optional dependencies and aliases are still cycle-checked

Even if an edge is marked `{ token, optional: true }` (when visible) or passes through a `useAlias` forwarding provider, the compiler still detects the cycle and throws `CircularDependencyError`.

:::

## Three Refactoring Patterns

When you hit a cycle error, prefer these patterns in order.

### Pattern 1 (Recommended): Extract a Focused Shared Provider / Repository

Most apparent circular dependencies are actually **two services needing the same foundational lookup logic**. Extract that logic into a leaf provider (for example `OrderQueryService`) with zero upward dependencies to restore a clean DAG:

```
Before (cycle): OrdersService <──> BillingService
After  (DAG):   OrdersService ──> OrderQueryService <── BillingService
```

**Before (`app.init()` throws `CircularDependencyError`):**

```ts
import { defineModule } from "@sunxjs/core";

class OrderService {
  // Use a getter to avoid same-file ESM TDZ so the cycle is caught statically at app.init()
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

**After (extract `OrderQueryService` to restore an acyclic graph):**

```ts
import { defineModule, Injectable } from "@sunxjs/core";

/** Leaf query service: zero upward dependencies; safe to export from a shared module */
@Injectable()
class OrderQueryService {
  findOrderAmount(orderId: string) {
    return orderId === "o1" ? 1000 : 0;
  }
}

@Injectable(OrderQueryService) // BillingService depends only on the query leaf
class BillingService {
  constructor(private readonly orderQuery: OrderQueryService) {}

  charge(orderId: string) {
    const amount = this.orderQuery.findOrderAmount(orderId);
    return { orderId, amount, paid: true };
  }
}

@Injectable(OrderQueryService, BillingService) // OrderService orchestrates both unidirectionally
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

### Pattern 2: Event-Driven Decoupling via Built-In `EVENT_BUS`

When module A needs to trigger side effects in module B after an action completes (invoicing, loyalty points, cache invalidation), **the publisher should not know its subscribers exist**. Both depend only on the built-in `EVENT_BUS` token:

- Publishers call `emit()` (synchronous, fire-and-forget) or `await emitAsync()` (serial `await` in registration order);
- Subscribers implement `OnModuleInit` to subscribe once eager singletons exist, and `Disposable` to unsubscribe cleanly.

**Before (mutual references throw `ModuleCircularDependencyError` / `CircularDependencyError`):**

```ts
// orders.module.ts
import { defineModule } from "@sunxjs/core";
import { BillingModule } from "./billing.module.ts";
import { OrderService } from "./order.service.ts";

export const OrdersModule = defineModule({
  name: "OrdersModule",
  imports: [BillingModule], // 1. OrdersModule imports BillingModule
  providers: [OrderService],
  exports: [OrderService],
});

// billing.module.ts
import { defineModule } from "@sunxjs/core";
import { OrdersModule } from "./orders.module.ts";
import { BillingService } from "./billing.service.ts";

export const BillingModule = defineModule({
  name: "BillingModule",
  imports: [OrdersModule], // 2. BillingModule imports OrdersModule back → ModuleCircularDependencyError
  providers: [BillingService],
  exports: [BillingService],
});
```

**After (both sides depend solely on built-in `EVENT_BUS`):**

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
    // 1. Persist local order state
    const payload: OrderConfirmedPayload = { orderId, amountCents };

    // 2. Publish in-process event: emit() for sync fire-and-forget, await emitAsync() for serial awaiting
    await this.bus.emitAsync(ORDER_CONFIRMED, payload);
  }
}

@Injectable(EVENT_BUS)
export class BillingSubscriber implements OnModuleInit, Disposable {
  private unsubscribe?: () => void;

  constructor(private readonly bus: EventBus) {}

  onModuleInit() {
    // Subscribe in onModuleInit after all eager singletons have been constructed
    this.unsubscribe = this.bus.on(ORDER_CONFIRMED, async (raw) => {
      const payload = raw as OrderConfirmedPayload;
      // Generate invoice or append ledger entry
      console.log(`Generating invoice for ${payload.orderId}: ${payload.amountCents}`);
    });
  }

  dispose() {
    // Unsubscribe callbacks are idempotent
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

:::tip Want strongly typed event payloads?

Create a dedicated typed bus with `createEventBus<OrderEvents>()` and export it from a shared module (such as `OrderEventsModule`). For events that **must survive process restarts**, use `@sunxjs/queue` instead. See [EventBus](/en/guide/core/event-bus).

:::

### Pattern 3 (Last Resort): Post-Init Resolution via `MODULES` (`ModuleRegistry`)

In rare extensibility or adapter seams (plugin registries, audit bridges, or incremental migrations) where a static DAG is impractical, inject the built-in `MODULES` (`ModuleRegistry`) token and resolve a narrowed `ModuleRef` **inside `onModuleInit()` or a method call** — never inside the constructor:

**Before (constructor cycle throws `CircularDependencyError`):**

```ts
import { defineModule } from "@sunxjs/core";

class AuditService {
  // Use a getter to avoid same-file ESM TDZ so the cycle fails cleanly at app.init()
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

**After (acyclic construction, lazy module-scoped lookup in `onModuleInit()`):**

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
    // Only call registry.module(...) in onModuleInit (after eager singletons are built) or inside methods
    const auditRef = this.registry.module(AuditModule);
    this.audit = auditRef.get(AuditService);
  }

  register(pluginName: string) {
    this.audit?.record(`registered:${pluginName}`);
  }
}

export const PluginsModule = defineModule({
  name: "PluginsModule",
  imports: [AuditModule], // Ensure AuditModule is part of the compiled application graph
  providers: [PluginRegistry],
  exports: [PluginRegistry],
});
```

:::warning Use `MODULES` sparingly

- **Do not** call `this.registry.module(...)` inside a constructor to reach back into a provider currently being built — synchronous resolution can still trigger a runtime `CircularDependencyError`.
- **Do not** treat `MODULES` as a global Service Locator. Reserve it for framework integrations or narrow plugin boundaries; prefer Pattern 1 or Pattern 2 for domain services.
- The target module definition must be imported somewhere in the application graph, or `registry.module(Def)` throws `ModuleDefinitionError`.

:::

## Next Steps

- Learn `ModuleRef` and module discovery APIs: [Module reference](/en/guide/core/module-reference)
- Compare `EVENT_BUS`, `createEventBus()`, and durable queues: [EventBus](/en/guide/core/event-bus)
- Enforce architecture boundaries in CI with `app.graph()`: [Diagnostics & errors](/en/guide/core/diagnostics)
