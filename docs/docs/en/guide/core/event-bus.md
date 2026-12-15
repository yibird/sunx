# EventBus

As a modular codebase grows, a single domain action (such as capturing a payment) often needs to trigger audit logs, local cache invalidation, and metrics without forcing `OrderService` to import half a dozen downstream modules. `@sunxjs/core` provides a zero-dependency in-process `EventBus` and built-in `EVENT_BUS` token to keep cross-module collaboration cleanly decoupled.

## Built-In `EVENT_BUS` & Typed `createEventBus()`

Every `Application` ships with a built-in application event bus:

- Any module can inject `EVENT_BUS` directly without importing an event module.
- External bootstrap or test code can access `app.events` directly.
- `app.close()` automatically calls `app.events.clear()` to release subscriptions cleanly.

For **strictly typed domain events**, create a dedicated typed bus with `createEventBus<MyEvents>()` and export it from a feature module:

```ts
import {
  createEventBus,
  createToken,
  defineModule,
  Injectable,
  type EventBus,
  type OnModuleInit,
} from "@sunxjs/core";

export interface OrderEvents {
  "order.payment.captured": {
    readonly orderId: string;
    readonly amountCents: number;
  };
  "order.status.cancelled": {
    readonly orderId: string;
    readonly reason: string;
  };
}

export const ORDER_EVENTS = createToken<EventBus<OrderEvents>>("orders:events");

@Injectable(ORDER_EVENTS)
export class OrderAuditSubscriber implements OnModuleInit {
  private unsubscribe?: () => void;

  constructor(private readonly bus: EventBus<OrderEvents>) {}

  onModuleInit() {
    // Returns an idempotent unsubscribe function; bus.off(event, handler) is also available
    this.unsubscribe = this.bus.on("order.payment.captured", async (payload) => {
      // payload is strictly typed as { readonly orderId: string; readonly amountCents: number }
      console.log(`Audit captured order ${payload.orderId}: ${payload.amountCents}`);
    });
  }

  dispose() {
    this.unsubscribe?.();
  }
}

export const OrderEventsModule = defineModule({
  name: "OrderEventsModule",
  providers: [
    { provide: ORDER_EVENTS, useFactory: () => createEventBus<OrderEvents>() },
    OrderAuditSubscriber,
  ],
  exports: [ORDER_EVENTS],
});
```

## API & Execution Semantics

| Method | Semantics |
|---|---|
| `on(event, handler)` | Registers a persistent listener; returns an idempotent `() => void` unsubscribe callback |
| `once(event, handler)` | Registers a one-shot listener, removing itself **before** invoking `handler`; returns unsubscribe callback |
| `off(event, handler)` | Removes all registrations matching that exact handler reference for `event` |
| `emit(event, payload)` | Invokes listeners **synchronously** in registration order without awaiting Promises; a synchronous throw aborts remaining listeners |
| `emitAsync(event, payload)` | Awaits listeners **serially** in registration order; the first rejection stops subsequent listeners and rejects |
| `clear()` | Removes all subscriptions and cancels pending dispatch to remaining listeners; `app.close()` automatically calls `app.events.clear()` |

:::info Copy-on-Write Snapshots & Naming Convention

- Internally, `EventBus` uses Copy-on-Write listener arrays with active tombstones: `emit()` / `emitAsync()` allocate zero arrays on the hot path, and calling `unsubscribe()` or `clear()` mid-emission never corrupts iteration.
- Cross-package event names follow `` `<domain>.<subject>.<action>` `` in lowerCamelCase past tense (e.g. `schedule.run.timedOut`, `queue.job.completed`, `idempotency.record.replayed`). See [Errors, Events & Logs](/en/reference/conventions).

:::

## Subscribing to Framework Events

Infrastructure packages such as `@sunxjs/schedule`, `@sunxjs/queue`, and `@sunxjs/idempotency` publish frozen fact payloads to the application `EVENT_BUS`. Subscribe using exported event constants:

```ts
import { createApp } from "@sunxjs/core";
import { QUEUE_EVENTS } from "@sunxjs/queue";
import { RootModule } from "./app.module.ts";

const app = createApp(RootModule);
app.events.on(QUEUE_EVENTS.JobDeadLettered, (payload) => {
  console.error("Job entered DLQ:", payload);
});
```

## When to Use `EventBus` vs. `@sunxjs/queue`

The decision comes down to one crisp question: **if the process receives `SIGKILL` right now, does losing this event break business correctness?**

| Dimension | `@sunxjs/core` `EventBus` | `@sunxjs/queue` Task Queue |
|---|---|---|
| **Delivery scope** | In-process memory only | Cross-process / distributed workers (Redis Streams, BullMQ, RabbitMQ) |
| **Durability & crash recovery** | None (lost on restart) | Durable; resumes automatically after restarts |
| **Retries & Dead-Letter Queue** | None | Built-in exponential backoff retries, timeouts & DLQ |
| **Latency & scaling** | Nanosecond in-memory calls | Millisecond network I/O with horizontal worker scaling |
| **Ideal use cases** | In-process decoupling, local cache notifications, audit/metrics hooks, lifecycle facts | Sending transactional emails, billing sync, PDF generation, flaky third-party webhooks |

:::tip Rule of Thumb

Use **`EventBus`** for ephemeral in-process notifications you can afford to lose during a deploy or crash. Use [**`@sunxjs/queue`**](/en/infra/queue) for any business task that must survive restarts, retry on failure, or scale across worker replicas.

:::

## Next Steps

- Inspect compiled dependency graphs, hook diagnostics, and typed errors: [Diagnostics & Errors](/en/guide/core/diagnostics)
- Eliminate manual `@Injectable(...)` lists with OXC AST analysis: [Auto DI (Transform)](/en/guide/core/transform)
