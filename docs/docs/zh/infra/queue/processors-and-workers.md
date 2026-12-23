---
title: 处理器装饰器与 Worker
---

# 处理器装饰器与 Worker

`@sunxjs/queue` 同时提供**声明式装饰器（`@Processor` / `@Process`）**与**函数式注册（`queueManager.registerWorker()`）**两套消费编程模型。两者在运行时走完全一致的执行管道——共享相同的并发控制、超时取消、退避重试、惰性任务作用域、全局拦截器与领域事件。

## 声明式处理器：`@Processor` 与 `@Process`

### 基本用法

- `@Processor(queueName | QueueDefinition, options?: ProcessorOptions)`：标记在类上，将该类绑定到指定队列，并可设置类级默认 `concurrency`、`timeout`、`maxAttempts`、`backoff`。
- `@Process(jobName = "*")`：标记在公开实例方法上，按任务名精确路由；省略 `jobName` 或传入 `"*"` 时，该方法作为该队列未匹配任务的兜底处理器。

```ts
import { Injectable } from "@sunxjs/core";
import { defineQueue, Process, Processor, type JobContext } from "@sunxjs/queue";

interface BillingJobs {
  readonly "charge": { readonly orderId: string; readonly amountCents: number };
  readonly "refund": { readonly orderId: string; readonly reason: string };
}

export const BillingQueue = defineQueue<BillingJobs>("billing");

@Injectable()
class PaymentGateway {
  async charge(orderId: string, amountCents: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    // 调用支付网关 API
  }
}

@Injectable(PaymentGateway)
@Processor(BillingQueue, {
  concurrency: 4,
  timeout: 15_000,
  maxAttempts: 5,
  backoff: { type: "exponential", delay: 500, maxDelay: 30_000, jitter: true },
})
export class BillingProcessor {
  constructor(private readonly gateway: PaymentGateway) {}

  @Process("charge")
  async handleCharge(job: JobContext<BillingJobs["charge"]>): Promise<void> {
    job.log("Charging order", { orderId: job.data.orderId, attempt: job.attempt });
    await this.gateway.charge(job.data.orderId, job.data.amountCents, job.signal);
  }

  @Process("refund")
  async handleRefund(job: JobContext<BillingJobs["refund"]>): Promise<void> {
    job.log("Refunding order", { orderId: job.data.orderId, reason: job.data.reason });
  }

  @Process("*")
  async handleFallback(job: JobContext<unknown>): Promise<void> {
    job.log("Unhandled billing job", { jobName: job.name });
  }
}
```

:::info `@Processor` / `@Process` 严格校验规则

- `@Processor` 只能修饰类，不能在同一类上重复应用；类元数据保存在类自身 `WeakMap` 中，**不会沿继承链隐式继承**到子类。
- `@Process` 只能修饰公开、字符串命名的实例方法（拒绝 `static` 方法、私有 `#method`、Symbol 方法以及同一方法重复修饰）。
- 沿原型链扫描 `@Process` 时使用 `Object.getOwnPropertyDescriptor`，绝不触发原型上的 getter；若子类覆写了父类同名方法且未加 `@Process`，会遮蔽父类的处理方法。
- 一个 `@Processor` 类若未声明任何 `@Process` 方法，会在启动阶段抛出 `QueueDefinitionError`。
- 同一 `(queue, jobName)` 组合重复注册处理器（包括两个 `"*"`）会立即抛出 `DuplicateProcessorError`。

:::

## 四种处理器发现与注册策略

`@sunxjs/queue` 支持四种灵活的消费者接入方式，可按应用规模自由组合：

| 策略 | 配置方式 | 适用场景 |
|---|---|---|
| **1. 全应用图自动发现（默认）** | 不传 `processors` 与 `modules` | 中小型单体应用；`onApplicationBootstrap` 自动扫描应用图中全部带 `@Processor` 的 class Provider |
| **2. 模块级限定发现** | `QueueModule.forRoot({ modules: [billingModule] })` | 多节点部署时，不同 Worker Pod 只消费指定业务模块的队列（兼容 `defineModule`、`@Module` 类与动态模块） |
| **3. 精确列表注册** | `processors: [BillingProcessor]` 或 `processors: [{ provider: BillingProcessor, module: billingModule }]` | 精确控制启用的处理器，或同名 Token 分布在多个模块时显式消除歧义 |
| **4. 函数式 `registerWorker()`** | `queues.registerWorker(...)` | 零类样板、动态按需注册队列、无容器 `createQueueManager()` 场景 |

:::tip `processors` 与 `modules` 可并存

一旦提供了 `processors` 或 `modules` 任意一项，管理器就会退出全应用图自动发现模式，仅注册显式列出的处理器与指定模块内的处理器。

:::

## 函数式 Worker：`queueManager.registerWorker()`

`registerWorker()` 提供三种重载，既支持 `defineQueue()` 强类型路由，也支持传统字符串队列名：

```ts
// 重载 1：强类型队列 + 精确任务名（job.data 自动推导为 BillingJobs["charge"]）
queues.registerWorker(
  BillingQueue,
  "charge",
  async (job) => {
    console.log(job.data.orderId, job.data.amountCents);
  },
  {
    concurrency: 4,
    timeout: 10_000,
    maxAttempts: 3,
    backoff: { type: "exponential", delay: 200, jitter: true },
    module: billingModule, // 可选：赋予 job.scope 该模块的 DI 可见性
  },
);

// 重载 2：强类型队列 + 通配/选项指定 jobName（job.data 为联合类型）
queues.registerWorker(BillingQueue, async (job) => {
  job.log("Fallback billing handler", { name: job.name });
});

// 重载 3：字符串队列名 + 泛型负载
queues.registerWorker<{ url: string; event: string }>(
  "webhooks",
  async (job) => {
    const res = await fetch(job.data.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: job.data.event }),
      signal: job.signal,
    });
    if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
  },
  {
    jobName: "deliver", // 省略或 "*" 表示该队列默认兜底处理器
    concurrency: 8,
    timeout: 10_000,
    maxAttempts: 4,
    backoff: { type: "exponential", delay: 500, jitter: true },
  },
);
```

### `WorkerOptions` 与 `ProcessorOptions` 参数

| 选项 | 适用范围 | 类型 | 说明 |
|---|---|---|---|
| `concurrency` | `@Processor` / `registerWorker` | `number`（整数 `>= 1`） | 单队列消费者最大并发处理数；同一队列多个路由注册时取最大值 |
| `timeout` | `@Processor` / `registerWorker` | `number`（整数 `>= 1`） | 单次执行超时毫秒数 |
| `maxAttempts` | `@Processor` / `registerWorker` | `number`（整数 `>= 1`） | 最大尝试次数（含首次执行） |
| `backoff` | `@Processor` / `registerWorker` | `QueueBackoffOptions` | 失败重试退避策略 |
| `jobName` | 仅 `registerWorker` | `string` | 绑定的任务名，默认 `"*"` |
| `module` | 仅 `registerWorker` | `ModuleInput` | 绑定的 Core 业务模块，使 `job.scope` 具备该模块的 DI 可见性 |

:::tip 运行期动态注册

如果在 `QueueManager` 处于 `"running"` 且 `mode === "all"` 时调用 `registerWorker()` 为一个全新队列注册处理器，管理器会自动立即启动该队列的底层驱动订阅，无需重启应用。

:::

## 策略优先级继承链

`maxAttempts`、`backoff` 与 `timeout` 遵循**越细粒度越优先**的确定性覆盖链：

**单次 `enqueue()` 选项 → `registerWorker()` 路由选项 → `@Processor` 类选项 → 模块 `defaults`**

## `JobContext<T>` 完整参考

每次消费任务时，处理器都会收到一个冻结的 `JobContext<T>` 对象：

| 成员 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 当前任务 ID |
| `queue` | `string` | 所属队列名称 |
| `name` | `string` | 任务名称 |
| `data` | `T` | 已反序列化的任务负载 |
| `headers` | `Readonly<Record<string, string>>` | 冻结的只读字符串元数据头（含拦截器注入的 `traceparent`、租户头等） |
| `attempt` | `number` | 当前尝试序号（**从 `1` 开始**） |
| `maxAttempts` | `number` | 最大允许尝试次数 |
| `createdAt` | `number` | 任务入队时间戳（epoch ms） |
| `startedAt` | `number` | 本次消费开始时间戳（epoch ms） |
| `signal` | `AbortSignal` | 超时（`reason` 为 `QueueTimeoutError`）或停机（`reason` 为 `QueueStoppedError`）时触发的协作取消信号 |
| `scope` | `ScopeContext` | `kind: "job"` 的 Core 任务作用域（**首次访问时惰性创建**，任务结束自动 `dispose()`） |
| `log(message, context?)` | `void` | 写入自动附带 `queue`、`jobId`、`jobName`、`attempt` 的结构化日志（日志异常自动隔离） |

## 零开销惰性作用域（`job.scope`）与 DI 生命周期

`@sunxjs/queue` 针对不同生命周期的处理器做了精细性能优化：

1. **Singleton 处理器快路径**：若 `@Processor` 类注册为默认的单例（`singleton`）或值（`useValue`），管理器会缓存该处理器实例，**只要业务代码不读取 `job.scope`，整个任务执行期间完全不会创建或销毁 `ScopeContext`**，零分配开销。
2. **Scoped / Transient 处理器按需作用域**：若 `@Processor` 类注册为 `scoped` / `transient`，或处理器在方法体内主动访问 `job.scope.resolve(Token)`，运行时才会调用 `moduleRef.createScope("job")` 创建独立作用域。
3. **可靠的 `finally` 清理**：无论任务正常完成、抛出异常还是发生超时，已创建的 `job.scope` 都会在底层物理执行真正结束后的 `finally` 块中调用 `scope.dispose()`（销毁失败会记录错误日志而不会影响主流程）。

```ts
// scoped-processor-demo.ts — 运行命令：bun run scoped-processor-demo.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { Process, Processor, QueueManager, QueueModule, type JobContext } from "@sunxjs/queue";

@Injectable()
class PerJobUnitOfWork {
  readonly id = crypto.randomUUID().slice(0, 6);
  committed = false;

  commit(): void {
    this.committed = true;
  }

  dispose(): void {
    console.log(`[uow:${this.id}] disposed (committed=${this.committed})`);
  }
}

@Injectable()
@Processor("orders", { concurrency: 2 })
class OrderProcessor {
  @Process("fulfill")
  async fulfill(job: JobContext<{ orderId: string }>): Promise<void> {
    // 每次任务执行都会解析出全新的 PerJobUnitOfWork 实例
    const uow = await job.scope.resolve(PerJobUnitOfWork);
    job.log("Fulfilling order", { orderId: job.data.orderId, uowId: uow.id });
    uow.commit();
  }
}

const ordersModule = defineModule({
  name: "Orders",
  providers: [
    { provide: PerJobUnitOfWork, useClass: PerJobUnitOfWork, scope: "scoped" },
    OrderProcessor,
  ],
});

const queueModule = QueueModule.forRoot();
const app = createApp(defineModule({ name: "App", imports: [ordersModule, queueModule] }));
await app.init();
await app.start();

await app.get(QueueManager).queue<{ orderId: string }>("orders").enqueue("fulfill", {
  orderId: "ORD-777",
});
await Bun.sleep(50);
await app.close();
```

## 超时与协作取消（`job.signal`）

当配置了 `timeout`（毫秒）时，管理器会将处理器执行与超时定时器竞态执行：

1. 一旦超时，构造 `QueueTimeoutError(queue, jobId, timeout)` 并调用 `controller.abort(timeoutError)` 触发 `job.signal`；
2. 发布 `QUEUE_EVENTS.JobTimedOut` 事件并通知所有 `QueueObserver`；
3. 按普通异常进入重试判定（未耗尽 `maxAttempts` 则退避重试，否则进入终态失败/死信）；
4. **物理执行追踪**：即使超时提前结算，运行时仍会继续等待底层物理执行彻底结束才释放 `inFlight` 计数与 `job.scope`，确保停机排空与资源清理的严谨性。

在处理器中，建议**始终把 `job.signal` 透传给下游 I/O**并在循环步骤前检查 `job.signal.aborted`：

```ts
async function exportBatch(job: JobContext<{ ids: string[] }>): Promise<void> {
  for (const id of job.data.ids) {
    if (job.signal.aborted) {
      // 超时时 reason 为 QueueTimeoutError；停机取消时为 QueueStoppedError
      throw job.signal.reason;
    }
    await fetch(`https://internal.api/records/${id}`, { signal: job.signal });
  }
}
```

:::warning 缺失路由与反序列化失败属于不可恢复终态

- 如果队列收到的任务名既没有精确匹配的 `@Process(name)` / `registerWorker(..., { jobName })`，也没有 `"*"` 兜底处理器，管理器会将其视为不可恢复的 `QueueDefinitionError`，直接进入终态失败（支持 DLQ 时转入死信队列），避免无效无限重试。
- 负载反序列化失败（`QueueSerializationError`）同样视为不可恢复终态直接结算。

:::

## 下一步

- **[内置驱动与可靠性](/infra/queue/drivers-and-reliability)**：选择最适合生产的驱动（Memory / Redis Streams / BullMQ / RabbitMQ），掌握退避重试、`UnrecoverableJobError` 与优雅停机。
- **[拦截器、事件、错误与自定义驱动](/infra/queue/custom-extensions)**：编写横切拦截器（租户恢复 / 链路追踪）覆盖全部装饰器与函数式 Worker。
