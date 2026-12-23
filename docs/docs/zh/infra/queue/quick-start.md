---
title: 快速开始与模块配置
---

# 快速开始与模块配置

本章带你用 5 分钟跑通第一条端到端任务流水线，并掌握 `@sunxjs/queue` 的三种接线方式（`QueueModule.forRoot`、`QueueModule.forRootAsync`、`createQueueManager`）、`QueueManager` 核心 API 以及生产环境的 API/Worker 分离部署模式。

## 安装

```bash
bun add @sunxjs/core @sunxjs/queue

# 按需安装可选第三方驱动 peer 依赖
# bun add bullmq
# bun add amqplib
```

## 5 分钟端到端示例

下面的完整示例**无需任何外部服务或第三方依赖**（默认使用内置 `MemoryQueueDriver`），一次性展示强类型队列 `defineQueue()`、`@Processor` / `@Process` 装饰器、单例注入、惰性任务级作用域 `job.scope`、去重/延迟/批量入队与优雅停机：

```ts
// order-notifications.ts — 运行命令：bun run order-notifications.ts
import {
  createApp,
  defineModule,
  EVENT_BUS,
  Injectable,
  type EventBus,
} from "@sunxjs/core";
import {
  defineQueue,
  Process,
  Processor,
  QUEUE_EVENTS,
  QueueManager,
  QueueModule,
  type JobContext,
  type QueueJobCompletedEvent,
} from "@sunxjs/queue";

// 1. 定义强类型队列契约：统一约束生产者与消费者
interface NotificationJobs {
  readonly "send-receipt": {
    readonly orderId: string;
    readonly email: string;
    readonly totalCents: number;
  };
}

const NotificationQueue = defineQueue<NotificationJobs>("notifications");

// 2. 单例服务（全应用共享）
@Injectable()
class ReceiptMailer {
  readonly sent: string[] = [];

  async send(email: string, subject: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    // 真实场景中可将 signal 直接传给 fetch(url, { signal })
    this.sent.push(`${email} :: ${subject}`);
  }
}

// 3. 任务级作用域（Scoped）对象：每个任务独立实例，任务结束后自动 dispose()
@Injectable()
class JobAuditTracker {
  readonly traceId = crypto.randomUUID().slice(0, 8);
  readonly steps: string[] = [];

  record(step: string): void {
    this.steps.push(step);
  }

  dispose(): void {
    // 若持有临时缓冲、事务句柄等，可在此释放
  }
}

// 4. 声明式队列处理器（直接绑定 NotificationQueue 定义）
@Injectable(ReceiptMailer)
@Processor(NotificationQueue, {
  concurrency: 2,
  timeout: 5_000,
  maxAttempts: 3,
  backoff: { type: "exponential", delay: 50, maxDelay: 1_000, jitter: true },
})
class NotificationProcessor {
  constructor(private readonly mailer: ReceiptMailer) {}

  @Process("send-receipt")
  async handleReceipt(job: JobContext<NotificationJobs["send-receipt"]>): Promise<void> {
    if (job.signal.aborted) return;

    // 首次读取 job.scope 时惰性创建 ScopeContext("job")，任务结束自动 dispose()
    const audit = await job.scope.resolve(JobAuditTracker);
    audit.record(`start:${job.data.orderId}`);

    job.log("Sending order receipt", {
      orderId: job.data.orderId,
      trace: audit.traceId,
      channel: job.headers["x-channel"] ?? "email",
    });

    const amount = (job.data.totalCents / 100).toFixed(2);
    await this.mailer.send(
      job.data.email,
      `Order #${job.data.orderId} Confirmed ($${amount})`,
      job.signal,
    );
    audit.record("delivered");
  }

  // 省略任务名或传入 "*" 表示该队列的兜底处理器
  @Process("*")
  async handleFallback(job: JobContext<unknown>): Promise<void> {
    job.log("Received unhandled notification job", { jobName: job.name });
  }
}

// 5. 组装业务模块与队列模块
const notificationModule = defineModule({
  name: "Notifications",
  providers: [
    ReceiptMailer,
    { provide: JobAuditTracker, useClass: JobAuditTracker, scope: "scoped" },
    NotificationProcessor,
  ],
  exports: [ReceiptMailer],
});

const queueModule = QueueModule.forRoot({
  // 省略 driver 时自动创建并托管 MemoryQueueDriver
  defaults: { concurrency: 2, maxAttempts: 3 },
});

const app = createApp(
  defineModule({
    name: "OrderApp",
    imports: [notificationModule, queueModule],
  }),
);

await app.init();

const events = app.get<EventBus>(EVENT_BUS);
let completedCount = 0;
events.on(QUEUE_EVENTS.JobCompleted, (payload) => {
  const event = payload as QueueJobCompletedEvent;
  completedCount += 1;
  console.log(
    `[completed] queue=${event.queue} job=${event.jobName} id=${event.jobId} duration=${event.duration}ms`,
  );
});

await app.start();

// 6. 获取强类型 TypedQueue 门面并入队
const queues = app.get(QueueManager);
const notifications = queues.queue(NotificationQueue);

// (a) 带 jobId 幂等去重 + 优先级入队（数值越小优先级越高）
const first = await notifications.enqueue(
  "send-receipt",
  { orderId: "ORD-1001", email: "vip@example.com", totalCents: 19900 },
  {
    jobId: "receipt:ORD-1001",
    deduplicationTtl: 60_000,
    priority: 1,
    headers: { "x-channel": "vip-email" },
  },
);
const duplicate = await notifications.enqueue(
  "send-receipt",
  { orderId: "ORD-1001", email: "vip@example.com", totalCents: 19900 },
  { jobId: "receipt:ORD-1001" },
);
console.log("deduplicated:", first.deduplicated, duplicate.deduplicated); // false, true

// (b) 延迟投递（80ms 后进入就绪队列）
await notifications.enqueue(
  "send-receipt",
  { orderId: "ORD-1002", email: "alice@example.com", totalCents: 4900 },
  { delay: 80, priority: 5 },
);

// (c) 批量入队（提交前一次性校验全部条目的参数、能力与序列化）
await notifications.enqueueBatch([
  {
    name: "send-receipt",
    data: { orderId: "ORD-1003", email: "bob@example.com", totalCents: 2900 },
    options: { priority: 10 },
  },
  {
    name: "send-receipt",
    data: { orderId: "ORD-1004", email: "carol@example.com", totalCents: 8900 },
    options: { priority: 2 },
  },
]);

// 等待全部 4 条唯一任务完成
const deadline = Date.now() + 2_000;
while (completedCount < 4 && Date.now() < deadline) {
  await Bun.sleep(20);
}

console.log("Sent receipts:", app.get(ReceiptMailer).sent);
console.log("Queue stats:", await notifications.getStats());

await app.close();
```

## 三种模块接线与实例化方式

### 1. 同步模块：`QueueModule.forRoot(options?)`

适合配置在启动前已知，或在本地开发与单元测试中快速启用。省略 `driver` 时自动创建并托管一个 `MemoryQueueDriver`：

```ts
import { QueueModule } from "@sunxjs/queue";

export const queueModule = QueueModule.forRoot({
  mode: "all",
  defaults: {
    concurrency: 4,
    maxAttempts: 3,
    backoff: { type: "exponential", delay: 500, maxDelay: 30_000, jitter: true },
    timeout: 15_000,
  },
  shutdown: { timeout: 10_000, abortRunning: true },
});
```

### 2. 异步模块：`QueueModule.forRootAsync(options)`

生产环境通常从强类型 `AppConfig`（或 `Config` / 外部模块）异步读取连接地址、共享客户端与观测组件。`forRootAsync()` 会在调用期立即校验 `useFactory` / `inject` / `imports` 结构，并在工厂返回后立刻对配置执行 Fail-Closed 校验：

```ts
import { QueueModule } from "@sunxjs/queue";
import { RedisQueueDriver } from "@sunxjs/queue/redis";
import { queueTraceInterceptor } from "@sunxjs/logger/queue";
import { AppConfig } from "./config.ts";

export const queueModule = QueueModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    driver: new RedisQueueDriver({
      url: config.getOrThrow("redis.url"),
      keyPrefix: config.values.queue.prefix,
    }),
    // 驱动由本工厂专有创建，交由 QueueManager 在停机时负责关闭
    ownsDriver: true,
    interceptors: [queueTraceInterceptor()],
    defaults: {
      concurrency: 8,
      maxAttempts: 5,
      backoff: { type: "exponential", delay: 1_000, maxDelay: 60_000, jitter: true },
    },
    shutdown: { timeout: 20_000, abortRunning: true },
  }),
});
```

:::tip 显式模块可见性与受控 `global` 选项

默认 `global: false`：Sunx 推荐一个应用只调用一次 `QueueModule.forRoot()` 或 `QueueModule.forRootAsync()`，并将**同一个返回的 `DynamicModule` 引用**导入根模块及需要注入 `QueueManager` 的业务模块中（详见[模块边界与依赖注入](/guide/core/modules-and-di)）。

如果希望在整个应用内免重复导入直接注入 `QueueManager`，可显式设置 `global: true`。

:::

### 3. 脱离容器独立工厂：`createQueueManager(options?)`

在 CLI 脚本、一次性迁移工具、极简服务或单元测试中，可以脱离 `@sunxjs/core` 容器直接创建独立的 `QueueManager`。`QueueManager` 实现了 `Disposable` 与 `[Symbol.asyncDispose]()`，原生支持 `await using` 语法：

```ts
import { createEventBus } from "@sunxjs/core";
import { createQueueManager, defineQueue } from "@sunxjs/queue";

const ThumbnailQueue = defineQueue<{ resize: { path: string } }>("thumbnails");
const events = createEventBus();

await using manager = createQueueManager({
  events, // 可选：接入自定义 EventBus 以监听 QUEUE_EVENTS
  defaults: { maxAttempts: 3, backoff: { type: "fixed", delay: 100 } },
});

manager.registerWorker(ThumbnailQueue, "resize", async (job) => {
  job.log("Generating thumbnail", { path: job.data.path });
});

await manager.start();
await manager.queue(ThumbnailQueue).enqueue("resize", { path: "/uploads/hero.png" });
// 离开作用域自动调用 manager[Symbol.asyncDispose]()，优雅排空并关闭默认驱动
```

:::warning 独立工厂的无容器边界

通过 `createQueueManager()` 创建的管理器没有 `@sunxjs/core` `ModuleRegistry`：无法发现模块内的 `@Processor` 类，也无法在 `registerWorker()` 中传入 `module` 选项或在 `job.scope.resolve()` 中解析容器 Provider。需要 DI 能力时请使用 `QueueModule.forRoot()` / `forRootAsync()`。

:::

## `QueueModuleOptions` 完整配置参考

所有时间参数单位均为**毫秒（ms）**，不带 `Ms` 后缀：

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `driver` | `QueueDriver` | 内置 `MemoryQueueDriver` | 底层队列驱动；省略时内部创建内存驱动并由管理器托管关闭 |
| `ownsDriver` | `boolean` | `false`（内部默认驱动恒为 `true`） | 停机时是否由 `QueueManager` 关闭外部传入的 `driver`（与 `closeDriver` 等价，同时指定时 `ownsDriver` 优先） |
| `closeDriver` | `boolean` | `false` | `ownsDriver` 的兼容别名 |
| `serializer` | `QueueSerializer` | `JsonQueueSerializer` | 任务负载序列化器 |
| `mode` | `"all" \| "producer"` | `"all"` | `"all"` 同时生产与消费；`"producer"` 仅允许入队、查询与死信运维，绝不启动任何 Worker |
| `autoStart` | `boolean` | `true` | 是否在 `onApplicationReady` 自动调用 `start()` |
| `defaults` | `QueueDefaultsOptions` | `{ concurrency: 1, maxAttempts: 1, backoff: { type: "fixed", delay: 0 } }` | 全局默认 `concurrency`、`maxAttempts`、`backoff` 与可选 `timeout` |
| `processors` | `readonly ProcessorProviderInput[]` | `undefined` | 精确注册 `@Processor` 提供者列表（传 Token 或 `{ provider, module? }`） |
| `modules` | `readonly ModuleInput[]` | `undefined` | 限定扫描 `@Processor` 的业务模块列表（兼容 `defineModule`、`@Module` 类与动态模块） |
| `imports` | `readonly ModuleInput[]` | `[]` | 一并纳入模块图的依赖模块 |
| `observers` | `readonly QueueObserver[]` | `[]` | 可观测性钩子列表（同步与异步异常均完全隔离） |
| `interceptors` | `readonly QueueInterceptor[]` | `[]` | 全局入队与消费拦截器列表 |
| `logger` | `Logger` | Core 注入的 `LOGGER` | 自定义日志器覆盖 |
| `shutdown` | `QueueShutdownOptions` | `{ timeout: 10_000, abortRunning: true }` | 优雅停机排空等待上限与是否中止在途任务 `job.signal` |
| `clock` | `QueueClock` | `systemQueueClock` | 可注入时钟（用于 0ms 确定性单元测试） |
| `global` | `boolean` | `false` | 是否注册为受控全局模块（仅 `QueueModule.forRoot()` / `forRootAsync()` 支持） |

## `QueueManager` 核心属性与方法一览

| 成员 | 签名 / 类型 | 说明 |
|---|---|---|
| `state` | `"idle" \| "running" \| "stopping" \| "stopped"` | 当前运行时生命周期状态 |
| `mode` | `"all" \| "producer"` | 当前运行模式 |
| `driver` | `QueueDriver` | 底层驱动实例 |
| `capabilities` | `QueueDriverCapabilities` | 底层驱动只读能力矩阵 |
| `queue(nameOrDef)` | `Queue<T> \| TypedQueue<Jobs>` | 获取按队列名缓存的生产者与运维门面 |
| `listQueues()` | `readonly string[]` | 返回已注册 Worker 的队列名列表（按字典序排序并冻结） |
| `registerWorker(...)` | `void` | 注册函数式 Worker（支持队列名或 `QueueDefinition` 重载） |
| `pause(queueName)` | `Promise<void>` | 暂停指定队列消费（同时暂停本地订阅并通知底层驱动） |
| `resume(queueName)` | `Promise<void>` | 恢复指定队列消费 |
| `start()` | `Promise<void>` | 完成处理器发现并启动所有 Worker 订阅（幂等） |
| `stop(options?)` | `Promise<void>` | 优雅排空在途任务并关闭订阅与自有驱动（支持单次覆盖 `timeout` / `abortRunning`） |
| `close(options?)` | `Promise<void>` | `stop(options?)` 的别名 |
| `dispose()` | `Promise<void>` | 中止全部在途任务、执行排空并至多关闭一次自有驱动（幂等） |
| `[Symbol.asyncDispose]()` | `Promise<void>` | 调用 `dispose()`，支持 `await using` |

## 生产拓扑：API 节点与 Worker 节点独立扩缩容

在微服务或容器化部署中，建议将低延迟的**在线 API 节点**与高吞吐的**后台 Worker 节点**拆分为不同进程：

```ts
import { QueueModule, QueueManager } from "@sunxjs/queue";
import { RedisQueueDriver } from "@sunxjs/queue/redis";

// 1. Web API 节点：mode: "producer" — 只入队、查询与运维，绝不拉取任务
export const apiQueueModule = QueueModule.forRoot({
  driver: new RedisQueueDriver({ url: process.env.REDIS_URL! }),
  ownsDriver: true,
  mode: "producer",
});

// 2. 专用 Worker 节点：mode: "all" — 用 modules 限定本节点负责消费的业务模块
export const workerQueueModule = QueueModule.forRoot({
  driver: new RedisQueueDriver({ url: process.env.REDIS_URL! }),
  ownsDriver: true,
  mode: "all",
  modules: [notificationModule, billingModule],
  shutdown: { timeout: 20_000, abortRunning: true },
});
```

如果希望应用在 `app.start()` 之后先完成数据库预热或健康检查再开始拉取任务，可配置 `autoStart: false`，随后在合适时机手动启动：

```ts
const queueModule = QueueModule.forRoot({
  driver: redisDriver,
  ownsDriver: true,
  autoStart: false,
});

// 预热完成后手动拉起消费者
await app.start();
await warmupCaches();
await app.get(QueueManager).start();
```

## 下一步

- **[入队、强类型队列与作业管理](/infra/queue/producers-and-jobs)**：掌握 `defineQueue()` 强类型契约、批量入队、延迟/优先级/去重选项、作业状态查询与死信队列运维。
- **[处理器装饰器与 Worker](/infra/queue/processors-and-workers)**：深入了解 `@Processor` / `@Process`、4 种发现策略、`JobContext<T>` 与惰性任务作用域。
