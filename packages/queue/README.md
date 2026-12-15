# `@sunxjs/queue`

`@sunxjs/core` 集成的可靠后台任务队列（Background Job Queue）。核心包零第三方运行时依赖，通过诚实的 `capabilities` 能力矩阵统一接入 **Memory**、**Redis Streams（Bun 原生）**、**BullMQ** 与 **RabbitMQ** 四种驱动。

## 安装

核心包与内置 Memory / Bun 原生 Redis 驱动无需额外第三方依赖：

```bash
bun add @sunxjs/core @sunxjs/queue
```

按需安装可选生产驱动 peer 依赖：

```bash
# 使用 BullMQ 驱动时
bun add bullmq

# 使用 RabbitMQ（AMQP 0-9-1）驱动时
bun add rabbitmq-client
```

## 驱动选型指南

| 驱动 | 导入子路径 | 第三方依赖 | `delay` | `priority` | `deduplication` | `jobLookup` | `deadLetter` | `stats` | 重试模式 | 适用场景 |
|---|---|---|---|---|---|---|---|---|---|---|
| `MemoryQueueDriver` | `@sunxjs/queue` | 无 | 是 | 是 | 是 | 是 | 是 | 是 | 托管重试 | 本地开发、单机脚本、0ms 确定性单测 |
| `RedisQueueDriver` | `@sunxjs/queue/redis` | 无（Bun 1.4+ 原生 `Bun.RedisClient`） | 是（ZSET + Lua） | 否（诚实声明） | 是（`SET NX PX`） | 是（Hash） | 是（DLQ Stream） | 是 | 托管重试 | 零依赖直连 Redis / Valkey 的轻量分布式队列 |
| `BullMQQueueDriver` | `@sunxjs/queue/bullmq` | 可选 `bullmq >=5` | 是 | 是 | 是 | 是 | 是（failed 重放） | 是 | 原生重试（`nativeRetry: true`） | 已有 Redis + BullMQ 生态、需要完善任务状态机与控制台 |
| `RabbitMQQueueDriver` | `@sunxjs/queue/rabbitmq` | 可选 `rabbitmq-client >=4.0` | 可选（`x-delayed-message` / `ttl-dlx`） | 可选（`maxPriority > 0`） | 否（诚实声明） | 否（诚实声明） | 是（DLX + DLQ） | 是 | 托管重试 | 已有 AMQP Broker、需要自动重连、Publisher Confirms 与 Exchange/RoutingKey 逃生口 |

> **诚实能力原则**：在 `capabilities.<cap> === false` 的驱动上请求对应能力（例如在默认 RabbitMQ 上设置 `delayMs > 0` 或调用 `getJob()`，或在 Redis Stream 驱动上设置 `priority`）会立即抛出 `QueueCapabilityError`，绝不静默降级或伪造语义。

## 快速上手（集成 `@sunxjs/core`）

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  Process,
  Processor,
  QueueManager,
  QueueModule,
  type JobContext,
} from "@sunxjs/queue";

interface WelcomeEmail {
  readonly userId: string;
  readonly to: string;
}

@Injectable()
@Processor("emails", { concurrency: 4, timeout: 10_000 })
class EmailProcessor {
  @Process("welcome")
  async handleWelcome(job: JobContext<WelcomeEmail>): Promise<void> {
    if (job.signal.aborted) return;
    // 可通过 job.scope（kind: "job"）解析本次任务独占的 Scoped Provider
    job.log("Sending welcome email", { to: job.data.to });
  }
}

const emailModule = defineModule({
  name: "Email",
  providers: [EmailProcessor],
});

const queueModule = QueueModule.forRoot({
  // 默认使用 MemoryQueueDriver；切换生产驱动只需替换 driver：
  // driver: new RedisQueueDriver({ url: process.env.REDIS_URL })
  // driver: new BullMQQueueDriver({ connection: { host: "127.0.0.1", port: 6379 } })
  // driver: new RabbitMQQueueDriver({ url: process.env.AMQP_URL })
  modules: [emailModule],
});

const app = createApp(
  defineModule({
    name: "Root",
    imports: [emailModule, queueModule],
  }),
);

await app.init();
await app.start();

const queues = app.get(QueueManager);
const emails = queues.queue<WelcomeEmail>("emails");
await emails.enqueue(
  "welcome",
  { userId: "u1", to: "ada@example.com" },
  {
    maxAttempts: 3,
    backoff: { type: "exponential", delayMs: 500, maxDelayMs: 10_000, jitter: true },
  },
);
```

## 关键特性

### 1. 处理器发现策略
- 未传 `processors` 与 `modules`：自动扫描全应用图中所有带 `@Processor` 的 class Provider；
- 传入 `modules: [EmailModule]`：仅扫描指定模块（支持 `defineModule`、`@Module` 类与动态模块）；
- 传入 `processors: [EmailProcessor]`：精确注册指定处理器；
- 运行时函数式注册：`queueManager.registerWorker("emails", handler, { jobName: "welcome" })`。

### 2. 任务作用域（`ScopeContext("job")`）
每次消费任务时，管理器自动通过处理器所属 `ModuleRef.createScope("job")` 创建独立作用域并挂载到 `job.scope`，任务完成、失败或超时后自动 `scope.dispose()` 释放该任务的 Scoped 资源（如数据库事务单元、请求上下文）。

### 3. 重试、退避、不可恢复错误与死信队列
- 支持 `fixed` 与 `exponential` 退避，可选 `maxDelayMs` 上限与 `jitter`（0–25% 随机抖动）；
- 抛出 `UnrecoverableJobError`（或携带 `{ unrecoverable: true }` 的错误）会跳过剩余重试，直接路由至死信队列（DLQ）；
- 通过 `queue.listDeadLetters()`、`queue.replayDeadLetter(id)`、`queue.purgeDeadLetters()` 运维死信队列。

### 4. 纯生产端模式（Producer-Only）
Web API 进程只需投递任务、由独立 Worker 进程消费时，设置 `mode: "producer"` 即可跳过启动任何消费者：

```ts
QueueModule.forRoot({
  driver: new RedisQueueDriver({ url: process.env.REDIS_URL }),
  mode: "producer",
});
```

Redis Streams 升级时，应先排空旧 worker 的在途任务和消费组待确认消息，再切换版本。新驱动按每次投递的租约结算；不要让不检查租约的旧 worker 与新 worker 同时消费同一队列。该机制只保护队列状态，不保证业务操作只执行一次。

### 5. 驱动切换示例

```ts
// 1. Bun 原生 Redis Streams（零第三方依赖）
import { RedisQueueDriver } from "@sunxjs/queue/redis";
const redisDriver = new RedisQueueDriver({ url: "redis://127.0.0.1:6379" });

// 2. BullMQ（可选 peer）
import { BullMQQueueDriver } from "@sunxjs/queue/bullmq";
const bullDriver = new BullMQQueueDriver({ connection: { host: "127.0.0.1", port: 6379 } });

// 3. RabbitMQ（可选 peer）
import { RabbitMQQueueDriver } from "@sunxjs/queue/rabbitmq";
const rabbitDriver = new RabbitMQQueueDriver({
  url: "amqp://guest:guest@127.0.0.1:5672",
  delayStrategy: "x-delayed-message",
  maxPriority: 10,
});
```

### 6. 自定义驱动契约测试

```ts
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";

await verifyQueueDriverContract(myDriver, { close: true });
```

## 错误与事件

- 错误体系：所有队列错误继承自 `QueueError`（含 `QueueConfigurationError`、`QueueDefinitionError`、`QueueDriverError`、`QueueSerializationError`、`QueueCapabilityError`、`QueueTimeoutError`、`QueueNotFoundError`、`QueueStoppedError`、`DuplicateProcessorError`、`UnrecoverableJobError`），分支判断请使用 `instanceof`
- 事件常量：`QUEUE_EVENTS`（`queue.job.enqueued`、`queue.job.started`、`queue.job.completed`、`queue.job.retrying`、`queue.job.failed`、`queue.job.deadLettered`、`queue.job.timedOut`、`queue.worker.started`、`queue.worker.stopped`）
- 详细稳定契约见 [COMPATIBILITY.md](./COMPATIBILITY.md)。
