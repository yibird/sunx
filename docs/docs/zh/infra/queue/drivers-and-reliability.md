---
title: 内置驱动与可靠性
---

# 内置驱动与可靠性

把后台任务队列推向生产，核心在于三件事：**选对底层驱动而不踩“虚假兼容”的坑**、**精准区分瞬时退避重试与永久性业务失败**，以及**在节点崩溃、超时和滚动发布时守住每一条关键任务**。

## 诚实能力矩阵与四驱动对比

不同底层存储与消息中间件的数据模型差异极大——例如 Redis Streams 是严格按 ID 追加的日志，天然不支持优先级插队；AMQP 0-9-1 协议无法按 `jobId` 随机查状态或撤回消息。

`@sunxjs/queue` 坚持**诚实能力声明（Honest Capabilities）**原则：每个 `QueueDriver` 必须暴露冻结的 `capabilities: QueueDriverCapabilities` 对象。在 `capabilities.<cap> === false` 的驱动上请求对应特性时，运行时会**立即抛出 `QueueCapabilityError`**，绝不静默忽略或伪造语义。

| 驱动 | 导入子路径 | 第三方依赖 | `delay` | `priority` | `deduplication` | `jobLookup` | `deadLetter` | `stats` | `nativeRetry` | 典型适用场景 |
|---|---|---|---|---|---|---|---|---|---|---|
| `MemoryQueueDriver` | `@sunxjs/queue` | 无 | 是 | 是 | 是 | 是 | 是 | 是 | 否（托管重试） | 本地开发、单机脚本、配合虚拟时钟做 0ms 确定性单元测试 |
| `RedisQueueDriver` | `@sunxjs/queue/redis` | 无（Bun 原生 `Bun.RedisClient`） | 是（ZSET + Lua） | **否**（诚实声明） | 是（`SET NX PX`） | 是（Hash） | 是（DLQ Stream） | 是 | 否（托管重试） | 零依赖直连 Redis / Valkey 的轻量可靠分布式队列 |
| `BullMQQueueDriver` | `@sunxjs/queue/bullmq` | 可选 `bullmq >=5.0.0` | 是 | 是 | 是 | 是 | 是（`failed` 集合重放） | 是 | **是**（原生 Lua 重试） | 需要任务优先级 + 成熟 BullMQ 生态与可视化控制台 |
| `RabbitMQQueueDriver` | `@sunxjs/queue/rabbitmq` | 可选 `rabbitmq-client >=4.0.0` | 可选（`x-delayed-message` / `ttl-dlx`） | 可选（`maxPriority > 0`） | **否**（诚实声明） | **否**（诚实声明） | 是（DLX + DLQ） | 是 | 否（托管重试） | 已有 AMQP 0-9-1 Broker、需要 Exchange / RoutingKey 路由与协议背压 |

### `QueueDriverCapabilities` 七项能力详解

| 能力字段 | 含义 | 不支持时的行为 |
|---|---|---|
| `delay` | 支持 `enqueue(..., { delay > 0 })` 延迟投递 | 传 `delay > 0` 立即抛 `QueueCapabilityError`（托管重试退避时自动退化为进程内可中断等待） |
| `priority` | 支持 `enqueue(..., { priority })` 优先级排序（数值越小优先级越高） | 传 `priority` 立即抛 `QueueCapabilityError` |
| `deduplication` | 支持按 `jobId`（`deduplicationKey`）去重并返回 `deduplicated: true` | 传 `jobId` 立即抛 `QueueCapabilityError` |
| `jobLookup` | 支持 `getJob(id)` 随机查询状态与 `removeJob(id)` 移除任务 | 调用 `getJob()` / `removeJob()` 立即抛 `QueueCapabilityError` |
| `deadLetter` | 支持死信归档及 `listDeadLetters()`、`replayDeadLetter()`、`purgeDeadLetters()` | 调用 DLQ 方法立即抛 `QueueCapabilityError`；终态失败仅记为 `failed` |
| `stats` | 支持 `getStats()` 读取实时统计快照 | 调用 `getStats()` 立即抛 `QueueCapabilityError` |
| `nativeRetry` | 驱动底层是否原生接管重试调度与锁续租（如 BullMQ 的 Redis Lua 引擎） | 为 `true` 时运行时不重复托管退避延迟，仅做单次执行、作用域、超时与观测 |

## 四大内置驱动详解与生产配置

### 1. `MemoryQueueDriver`（`@sunxjs/queue`，零依赖）

基于二叉最小堆（`O(log N)` 入队、移除与到期晋升）实现的进程内全能力驱动，所有内部定时器自动 `unref()` 并在 `close()` 时彻底清理，同时提供等待队列上限背压保护与有界历史淘汰：

| 选项（`MemoryQueueDriverOptions`） | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `clock` | `QueueClock` | `systemQueueClock` | 可注入时钟（测试中可用假时钟实现 0ms 确定性推进） |
| `maxCompletedJobs` | `number` | `10_000` | 单队列保留已完成/失败记录的最大条数（供 `getJob()` 查询） |
| `maxDeadLetters` | `number` | `10_000` | 单队列保留死信记录的最大条数 |
| `maxWaitingJobs` | `number \| undefined` | `undefined`（不限制） | 单队列最大等待任务上限；超限时 `enqueue()` 抛 `QueueDriverError` |
| `defaultDeduplicationTtl` | `number` | `86_400_000`（24h） | 未传 `deduplicationTtl` 时的默认去重键过期毫秒数 |

```ts
import { MemoryQueueDriver, QueueModule } from "@sunxjs/queue";

const memoryDriver = new MemoryQueueDriver({
  maxWaitingJobs: 50_000,
  maxCompletedJobs: 5_000,
  maxDeadLetters: 5_000,
  defaultDeduplicationTtl: 3_600_000, // 1 小时
});

export const queueModule = QueueModule.forRoot({
  driver: memoryDriver,
  ownsDriver: true,
});
```

### 2. `RedisQueueDriver`（`@sunxjs/queue/redis`，零第三方依赖）

直接构建在 Bun 原生 `Bun.RedisClient` 与 Redis Streams Consumer Group 之上，无需安装 `ioredis` 或 `node-redis`，具备完整的分布式工程可靠性设计：

- **8 个 `EVALSHA` 缓存原子 Lua 脚本**（自动处理 `NOSCRIPT` 回退，均从 `@sunxjs/queue/redis` 导出）：`ENQUEUE_JOB_LUA`、`ENQUEUE_BATCH_LUA`、`PROMOTE_DELAYED_LUA`、`START_JOB_LUA`、`ACK_JOB_LUA`、`REQUEUE_JOB_LUA`、`DEAD_LETTER_JOB_LUA`、`REMOVE_JOB_LUA`，将入队、批量入队、延迟晋升、启动、确认、重投、死信与移除压缩至单次原子 RTT，杜绝半状态与并发复活。
- **崩溃接管（`XAUTOCLAIM`）**：当某个 Worker 崩溃导致 PEL 中残留未确认消息时，按 `claimInterval` 定期使用分页游标巡检并接管空闲超过 `claimIdle` 的消息，避免 PEL 头部阻塞。
- **跨实例暂停同步与指数错误退避**：通过 `{prefix}:{queue}:stats` 中的 `paused` 标志在多节点间同步暂停状态（按 `pauseSyncInterval` 刷新缓存）；遇到临时网络抖动时轮询自动指数退避，恢复后自动归零。
- **有界内存保护**：`removeOnComplete`、`maxCompletedJobs`、`completedJobTtl` 与 `maxDeadLetters` 全面防止 Redis 内存无限增长。

| 选项（`RedisQueueDriverOptions`） | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `client` | `RedisQueueClient` | `undefined` | 外部传入的 `Bun.RedisClient` 或兼容客户端（`ownsClient === false`，关闭驱动时不关闭它） |
| `url` / `redisOptions` | `string` / `Bun.RedisOptions` | `undefined` | 未传 `client` 时内部创建 `Bun.RedisClient`（`ownsClient === true`） |
| `keyPrefix` | `string` | `"sunx:queue"` | Redis Key 命名空间前缀 |
| `consumerGroup` | `string` | `"sunx-workers"` | Redis Stream 消费者组名称 |
| `consumerName` | `string` | `"worker-<uuid>"` | 当前消费者实例名 |
| `pollInterval` | `number` | `50` | 消费轮询间隔（ms） |
| `claimIdle` | `number` | `30_000` | PEL 未确认消息超时接管阈值（ms） |
| `claimInterval` | `number` | `5_000` | `XAUTOCLAIM` 巡检周期（ms） |
| `promoteInterval` | `number` | `100` | 延迟任务晋升（`ZSET -> Stream`）最小间隔（ms） |
| `promoteBatchSize` | `number` | `100` | 单次延迟晋升最大任务数 |
| `pauseSyncInterval` | `number` | `1_000` | 跨实例暂停标志缓存刷新间隔（ms） |
| `defaultDeduplicationTtl` | `number` | `86_400_000` | 默认去重键 `SET NX PX` 过期时间（ms） |
| `removeOnComplete` | `boolean` | `false` | 任务完成后是否立即从 `{prefix}:{queue}:jobs` 删除记录 |
| `maxCompletedJobs` | `number` | `10_000` | 单队列最多保留的终态任务条数 |
| `completedJobTtl` | `number` | `86_400_000` | 终态任务最大保留毫秒数（传 `0` 表示不按时间过期） |
| `maxDeadLetters` | `number` | `10_000` | 单队列死信流最大保留条数 |
| `logger` / `clock` | `Logger` / `QueueClock` | 自动注入 / `systemQueueClock` | 驱动内部故障日志出口与可注入时钟 |

```ts
import { RedisQueueDriver } from "@sunxjs/queue/redis";

// 方式 A：驱动自建并拥有内部 Bun.RedisClient（redisDriver.ownsClient === true）
const redisDriver = new RedisQueueDriver({
  url: process.env.REDIS_URL!,
  keyPrefix: "prod:queue",
  consumerGroup: "billing-workers",
  consumerName: `pod-${process.env.HOSTNAME ?? "local"}`,
  pollInterval: 50,
  claimIdle: 30_000,
  claimInterval: 5_000,
  promoteInterval: 100,
  promoteBatchSize: 100,
  pauseSyncInterval: 1_000,
  defaultDeduplicationTtl: 86_400_000,
  removeOnComplete: false, // 无需查询已完成任务时建议设为 true
  maxCompletedJobs: 10_000,
  completedJobTtl: 86_400_000,
  maxDeadLetters: 10_000,
});

// 方式 B：复用应用共享的 Bun.RedisClient（sharedDriver.ownsClient === false）
const sharedRedis = new Bun.RedisClient(process.env.REDIS_URL!);
const sharedDriver = new RedisQueueDriver({
  client: sharedRedis,
  keyPrefix: "prod:queue",
});
// sharedDriver.close() 绝不会关闭 sharedRedis
```

### 3. `BullMQQueueDriver`（`@sunxjs/queue/bullmq`，可选 peer `bullmq >=5.0.0`）

当业务需要**任务优先级排序**或团队已部署 BullMQ / BullBoard 生态时推荐选用。驱动在首次实际操作时才延迟加载 `bullmq`：

- 声明 `nativeRetry: true`：重试调度、退避与锁续租由 BullMQ 原子 Redis Lua 引擎原生负责，`QueueManager` 不重复叠加托管重试；
- `UnrecoverableJobError` 会自动调用 `bullJob.discard()` 并抛出 BullMQ `UnrecoverableError`，跳过剩余原生重试直接转入 `failed`（死信集合）；
- 支持通过 `options.bullmq` 或 `options.loader` 注入替身模块，便于无 Redis 单元测试。

| 选项（`BullMQQueueDriverOptions`） | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `connection` | `unknown` | `undefined` | 传给 BullMQ `Queue` / `Worker` 的 Redis 连接配置 |
| `prefix` | `string` | `"sunx"` | BullMQ Redis Key 前缀 |
| `defaultJobOptions` | `Readonly<Record<string, unknown>>` | `undefined` | 追加到每条任务的默认 BullMQ `JobsOptions` |
| `queueOptions` | `Readonly<Record<string, unknown>>` | `undefined` | 透传给 `new Queue(name, opts)` 的额外选项 |
| `workerOptions` | `Readonly<Record<string, unknown>>` | `undefined` | 透传给 `new Worker(name, processor, opts)` 的额外选项（如 `lockDuration`） |
| `bullmq` / `loader` | `BullMQModuleLike` / `() => Promise<BullMQModuleLike>` | `undefined` | 跳过动态 `import("bullmq")`，用于自定义加载或单测注入 |

```ts
import { BullMQQueueDriver } from "@sunxjs/queue/bullmq";

const bullDriver = new BullMQQueueDriver({
  connection: {
    host: process.env.REDIS_HOST ?? "127.0.0.1",
    port: Number(process.env.REDIS_PORT ?? 6379),
    password: process.env.REDIS_PASSWORD,
  },
  prefix: "prod",
  defaultJobOptions: {
    removeOnComplete: { age: 3_600, count: 5_000 },
  },
  workerOptions: {
    lockDuration: 30_000,
  },
});
```

### 4. `RabbitMQQueueDriver`（`@sunxjs/queue/rabbitmq`，可选 peer `rabbitmq-client >=4.0.0`）

基于 `rabbitmq-client` 构建的 AMQP 0-9-1 生产级适配器：

- **原生断线重连与拓扑自动重建**：利用 `rabbitmq-client` 自动指数退避重连、恢复交换机/队列绑定与重新订阅消费者；
- **托管 `Publisher` 默认开启 Publisher Confirms（`confirm: true`）** 与发送重试（`publishMaxAttempts: 2`），确保 Broker 确认落盘后才返回入队成功；
- **隔离的消费者 Channel 与 QoS**：每个 `Consumer` 独占独立 Channel 与 `prefetchCount: concurrency`，互不阻塞；DLQ 巡检与重放通过 `connection.acquire()` 借用短生命周期 Channel 并在 `finally` 关闭；
- **按需启用延迟与优先级**：默认关闭（`delayStrategy: "none"`、`maxPriority: 0`），按 Broker 插件与队列配置显式开启；自动将 Sunx 优先级（数值越小越高）映射为 AMQP 优先级（`0..maxPriority`，数值越大越高）；
- **AMQP 路由逃生口**：通过 `EnqueueOptions.driverOptions`（`RabbitMQEnqueueDriverOptions`）透传 `{ exchange, routingKey, headers, persistent }`。

| 选项（`RabbitMQQueueDriverOptions`） | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `url` | `string` | `undefined` | AMQP Broker 连接串（如 `"amqp://guest:guest@127.0.0.1:5672"`） |
| `connectionOptions` | `Readonly<Record<string, unknown>>` | `undefined` | 透传给 `new Connection(connectionOptions)` 的重连、TLS、心跳等配置 |
| `connection` | `RabbitConnectionLike` | `undefined` | 外部复用的共享 `Connection`（`ownsConnection === false`，关闭驱动时不关闭连接） |
| `prefix` | `string` | `"sunx"` | 物理队列与交换机名称前缀 |
| `delayStrategy` | `"none" \| "x-delayed-message" \| "ttl-dlx"` | `"none"` | 延迟投递策略；非 `"none"` 时自动开启 `capabilities.delay` |
| `maxPriority` | `number`（`0..255`） | `0` | 队列 `x-max-priority`；`> 0` 时自动开启 `capabilities.priority` |
| `durable` | `boolean` | `true` | 队列与消息是否持久化 |
| `confirm` | `boolean` | `true` | 托管 `Publisher` 是否启用 Publisher Confirms |
| `publishMaxAttempts` | `number`（`1..100`） | `2` | 发布遇临时通道异常时的自动重试次数 |
| `maxDeadLetterMeta` | `number` | `10_000` | 进程内死信元信息缓存上限（超限按 FIFO 淘汰） |
| `onError` | `(error: unknown) => void` | `undefined` | 接收后台连接与消费者异步错误的回调 |
| `rabbitmqClient` / `loader` / `clock` | 兼容模块 / 加载器 / `QueueClock` | `undefined` | 便于无 Broker 单元测试注入 |

```ts
import { RabbitMQQueueDriver } from "@sunxjs/queue/rabbitmq";

const rabbitDriver = new RabbitMQQueueDriver({
  url: process.env.AMQP_URL!,
  prefix: "prod",
  delayStrategy: "x-delayed-message", // "none" | "x-delayed-message" | "ttl-dlx"
  maxPriority: 10,                    // 0–255；> 0 开启 capabilities.priority
  durable: true,
  confirm: true,
  publishMaxAttempts: 3,
  onError: (err) => console.error("[rabbitmq]", err),
});

// 使用 AMQP 专有逃生口投递到自定义 Exchange / RoutingKey
await ordersQueue.enqueue(
  "order.paid",
  { orderId: "ORD-9001" },
  {
    priority: 2,
    delay: 5_000,
    driverOptions: {
      exchange: "domain.events",
      routingKey: "orders.paid",
      persistent: true,
      headers: { "x-source": "checkout" },
    },
  },
);
```

:::info 资源所有权边界（`ownsDriver` / `ownsClient` / `ownsConnection`）

Sunx 严格区分**外部注入资源**与**内部自建资源**的生命周期，避免停机时误关共享连接池：

1. **`QueueModuleOptions.ownsDriver`**（兼容别名 `closeDriver`，默认 `false`）：仅在显式设为 `true` 时，`QueueManager.stop()` / `dispose()` 才会关闭外部传入的 `driver`；未传 `driver` 时内部创建的默认 `MemoryQueueDriver` 始终自动关闭。
2. **`RedisQueueDriver.ownsClient`**：传入外部 `options.client` 时为 `false`；由 `url` / `redisOptions` 内部创建时为 `true`。
3. **`RabbitMQQueueDriver.ownsConnection`**：传入外部 `options.connection` 时为 `false`；由 `url` / `connectionOptions` 内部创建时为 `true`。

:::

## 重试、退避策略与不可恢复错误

### 固定退避、指数退避与防惊群抖动（Jitter）

`QueueBackoffOptions` 支持两种退避模式：

- `type: "fixed"`：每次失败等待固定 `delay`（毫秒）。
- `type: "exponential"`：第 `attempt`（1-based）次失败后等待 `min(delay * 2^(attempt - 1), maxDelay)`（受 32-bit 定时器上限 `2_147_483_647`ms 保护）。
- `jitter: true`：在截断后的基础延迟上叠加 `[0%, +25%]` 随机抖动，防止下游短暂故障恢复瞬间所有 Worker 同步重试引发“惊群效应”。

纯函数 `calculateBackoffDelay(attempt, backoff, random?)` 直接从 `@sunxjs/queue` 导出：

```ts
import { calculateBackoffDelay, type QueueBackoffOptions } from "@sunxjs/queue";

const backoff: QueueBackoffOptions = {
  type: "exponential",
  delay: 1_000,
  maxDelay: 30_000,
  jitter: true,
};

// attempt 1 -> 1000..1250ms；attempt 2 -> 2000..2500ms；attempt 3 -> 4000..5000ms
const nextDelay = calculateBackoffDelay(3, backoff);
```

:::tip 驱动不支持 `delay` 时的退避降级

在 `capabilities.delay === false` 且 `nativeRetry !== true` 的驱动上（如 `RabbitMQQueueDriver({ delayStrategy: "none" })`）触发带延迟的重试时，`QueueManager` 会在当前 Worker 内执行一段**可被停机信号立即打断的协作等待**，随后调用 `nack({ requeue: true, delay: 0 })`，既不触发 `QueueCapabilityError`，也不会阻塞优雅停机。

:::

### 不可恢复错误（`UnrecoverableJobError`）

临时故障（超时、数据库死锁、HTTP 429/503）应通过退避重试自愈；而永久性业务错误（参数非法、卡片已注销、HTTP 400/422）继续重试只会浪费资源并延迟告警。

抛出 `UnrecoverableJobError`——或任意带有 `{ unrecoverable: true }` 标记的自定义错误（通过导出的 `isUnrecoverableError(error)` 判定）——会**立即跳过剩余全部重试次数**，直接转入终态失败并路由至死信队列（若驱动支持 `deadLetter`）：

```ts
import {
  isUnrecoverableError,
  Process,
  Processor,
  UnrecoverableJobError,
  type JobContext,
} from "@sunxjs/queue";

@Processor("billing", {
  maxAttempts: 5,
  backoff: { type: "exponential", delay: 1_000, maxDelay: 60_000, jitter: true },
})
class BillingProcessor {
  @Process("charge")
  async handleCharge(job: JobContext<{ orderId: string; cardToken: string }>): Promise<void> {
    const res = await fetch("https://payments.example.com/charge", {
      method: "POST",
      body: JSON.stringify(job.data),
      signal: job.signal,
    });

    if (res.status === 400 || res.status === 422) {
      // 永久性业务拒绝：立即跳过剩余 4 次重试，直达死信队列
      throw new UnrecoverableJobError(`Payment rejected permanently (${res.status})`);
    }

    if (!res.ok) {
      // 5xx / 429 瞬时故障：普通 Error 触发指数退避重试
      throw new Error(`Transient payment gateway error (${res.status})`);
    }
  }
}

// 自定义领域异常也可通过 unrecoverable 属性标记
class CardRevokedError extends Error {
  readonly unrecoverable = true;
}
console.log(isUnrecoverableError(new CardRevokedError("revoked"))); // true
```

## 优雅停机与在途任务排空

`QueueManager` 完整接入了 `@sunxjs/core` 应用生命周期：

1. **`onApplicationBootstrap`**：扫描并校验全部 `@Processor` / `@Process` 元数据（重复路由、非法定义提前失败，此时尚未拉取消息）。
2. **`onApplicationReady`**：当 `autoStart !== false` 且 `mode === "all"` 时启动全部 Worker 订阅；若任一队列启动失败，自动回滚已启动订阅并恢复状态为 `"idle"`。
3. **`onApplicationShutdown` → `stop()`**：
   - 状态切为 `"stopping"`，新的 `enqueue()`、`registerWorker()`、`replayDeadLetter()` 或 `start()` 调用立即抛 `QueueStoppedError`；
   - 若 `shutdown.abortRunning === true`（默认），向所有在途任务的 `job.signal` 发送 `QueueStoppedError`；
   - 关闭全部驱动订阅，停止拉取新任务；
   - 在 `shutdown.timeout`（默认 `10_000`ms）内等待所有订阅关闭及在途物理执行结束；
   - 发布 `QUEUE_EVENTS.WorkerStopped`，并至多关闭一次自有驱动（幂等）；
   - 状态切为 `"stopped"`。
4. **`onModuleDestroy` → `dispose()`**：兜底中止所有在途任务并释放资源（含启动失败回滚场景）。

手动停机时可按需覆盖排空参数：

```ts
// 滚动发布时允许长任务最多平滑跑完 30 秒，且不立刻中止 job.signal
await queueManager.stop({ timeout: 30_000, abortRunning: false });
```

## 下一步

- **[拦截器、事件、错误与自定义驱动](/infra/queue/custom-extensions)**：学习 `QueueInterceptor`、`QueueObserver`、全部 9 个 `QUEUE_EVENTS`、全部 11 个 `QueueError`、自定义序列化器与持久化 SQLite 驱动。
- **[契约测试](/infra/queue/testing)**：用 `@sunxjs/queue/testing` 与虚拟时钟验证自定义驱动的完整语义契约。
