# 事件总线 (EventBus)

当系统模块增多，订单支付成功后往往需要同时触发审计记录、内存缓存刷新与指标统计，但 `OrderService` 不应反向依赖五六个下游模块。`@sunxjs/core` 原生内置了零依赖的进程内事件总线 `EventBus` 与全局内建 Token `EVENT_BUS`，让跨模块通信保持清晰的单向依赖。

## 全局 `EVENT_BUS` 与类型化 `createEventBus()`

每个 `Application` 都自带一个应用级事件总线：

- 任何模块无需额外导入，直接注入内建 Token `EVENT_BUS` 即可订阅或发布事件；
- 在容器外部也可以直接通过 `app.events` 访问（如在启动脚本或测试中订阅框架事件）；
- 在 `app.close()` 销毁阶段，容器会自动对 `app.events` 调用 `clear()` 清理全部订阅，防止内存泄漏。

如果你希望在业务域内部获得**严格类型约束的事件映射**，推荐用 `createEventBus<MyEvents>()` 创建专属总线并注册为模块 Provider：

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
    // 返回幂等退订函数，也可通过 bus.off(event, handler) 移除
    this.unsubscribe = this.bus.on("order.payment.captured", async (payload) => {
      // payload 自动推导为 { readonly orderId: string; readonly amountCents: number }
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

## 完整 API 与执行语义

| 方法 | 行为与边界 |
|---|---|
| `on(event, handler)` | 注册持久化监听器，返回幂等的退订函数 `() => void` |
| `once(event, handler)` | 注册单次监听器，在调用处理器**之前**移除自身，返回退订函数 |
| `off(event, handler)` | 按函数引用移除该事件下匹配的所有监听器 |
| `emit(event, payload)` | **同步**按注册顺序调用所有监听器，不等待返回的 Promise；同步抛错会立即中断后续监听器 |
| `emitAsync(event, payload)` | 按注册顺序**串行 `await`** 每个监听器；任一监听器拒绝会停止后续投递并向外抛出该错误 |
| `clear()` | 移除全部订阅并立即中止当前进行中的后续投递；`app.close()` 会自动对 `app.events` 调用 `clear()` |

:::info 写时复制（Copy-on-Write）与命名约定

- 内部采用 Copy-on-Write 监听器快照与墓碑标记：`emit()` / `emitAsync()` 热路径零数组分配，且在监听器内部安全调用 `unsubscribe()` 或 `clear()` 不会错乱遍历。
- 跨包事件名遵循统一格式 `` `<domain>.<subject>.<action>` ``（lowerCamelCase、过去时，如 `schedule.run.timedOut`、`queue.job.completed`、`idempotency.record.replayed`），详见 [错误、事件与日志契约](/reference/conventions)。

:::

## 订阅框架内置事件

`@sunxjs/schedule`、`@sunxjs/queue`、`@sunxjs/idempotency` 等基础设施包都会把运行期事实通过冻结负载发布到应用级 `EVENT_BUS`，业务代码只需引用包导出的事件常量即可监听：

```ts
import { createApp } from "@sunxjs/core";
import { QUEUE_EVENTS } from "@sunxjs/queue";
import { RootModule } from "./app.module.ts";

const app = createApp(RootModule);
app.events.on(QUEUE_EVENTS.JobDeadLettered, (payload) => {
  // 推送告警或记录工单
  console.error("Job entered DLQ:", payload);
});
```

## `EventBus` 与 `@sunxjs/queue` 的选型

这是后端设计中最容易混用的两个工具。**核心分水岭在于：如果进程此刻突然被 `SIGKILL` 杀掉，丢掉这条消息会不会造成业务错误？**

| 对比维度 | `@sunxjs/core` `EventBus` | `@sunxjs/queue` 任务队列 |
|---|---|---|
| **投递范围** | 仅限当前进程内存 | 跨进程 / 多副本 Worker（Redis Streams / BullMQ / RabbitMQ） |
| **持久化与崩溃恢复** | 无（重启即丢失） | 支持持久化，重启后自动续跑 |
| **失败重试与死信（DLQ）** | 无 | 内置指数退避重试、超时控制与死信队列 |
| **延迟与吞吐** | 纳秒级内存函数调用 | 毫秒级网络 I/O，支持水平扩容削峰 |
| **典型适用场景** | 进程内模块解耦、内存缓存失效通知、审计/指标旁路钩子、框架生命周期事实广播 | 发确认邮件、扣款对账、生成 PDF 报表、调用不稳定第三方 Webhook |

:::tip 简单选型法则

**能承受“发版重启时丢失”的进程内通知，用 `EventBus`；绝不能丢失、需要重试或跨机器消费的业务任务，用 [`@sunxjs/queue`](/infra/queue)。**

:::

## 下一步

- 导出模块依赖图、接入诊断回调与错误体系：[依赖诊断与错误体系](/guide/core/diagnostics)
- 了解如何用 OXC AST 插件省去 `@Injectable(...)` 声明：[自动依赖注入 (Transform)](/guide/core/transform)
