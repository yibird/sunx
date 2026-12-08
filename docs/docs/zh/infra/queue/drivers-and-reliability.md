# 驱动选型、重试与死信队列

把任务队列推向生产，最核心的挑战在于三件事：**选对底层驱动而不踩“虚假兼容”的坑**、**合理设计重试退避与不可恢复失败的分流**，以及**在超时、故障和发布停机时保住每一条关键任务**。本章将逐一拆解。

## 诚实能力矩阵与四驱动对比

不同消息中间件的底层数据模型差异极大——例如 Redis Stream 是严格按 ID 追加的日志，不支持按优先级插队；AMQP 0-9-1 协议天然不支持按 `jobId` 随机查状态或撤回消息。

`@sunx/queue` 坚持**诚实能力声明（Honest Capabilities）**原则：每个 `QueueDriver` 都必须暴露冻结的 `capabilities: QueueDriverCapabilities` 对象。一旦调用方在 `capabilities.<cap> === false` 的驱动上请求对应能力（例如在 `RedisQueueDriver` 上传入 `priority`，或在 `RabbitMQQueueDriver` 上调用 `getJob()` / 传 `jobId` 去重），运行时会**在入队或调用阶段立即抛出 `QueueCapabilityError`（`SXQ8005`）**，绝不静默忽略或伪造语义。

| 驱动 | 导入子路径 | 第三方依赖 | `delay` | `priority` | `deduplication` | `jobLookup` | `deadLetter` | `stats` | `nativeRetry` | 典型适用场景 |
|---|---|---|---|---|---|---|---|---|---|---|
| `MemoryQueueDriver` | `@sunx/queue` | 无 | 是 | 是 | 是 | 是 | 是 | 是 | 否（托管重试） | 本地开发、单机脚本、配合虚拟时钟做 0ms 确定性单测 |
| `RedisQueueDriver` | `@sunx/queue/redis` | 无（Bun 1.4+ 原生 `Bun.RedisClient`） | 是（ZSET + Lua） | **否**（诚实声明） | 是（`SET NX PX`） | 是（Hash） | 是（DLQ Stream） | 是 | 否（托管重试） | 零依赖直连 Redis / Valkey 的轻量可靠分布式队列 |
| `BullMQQueueDriver` | `@sunx/queue/bullmq` | 可选 `bullmq >=5.0.0` | 是 | 是 | 是 | 是 | 是（failed 集合重放） | 是 | **是**（原子 Lua 重试） | 需要任务优先级 + 成熟 Redis 队列生态与可视化控制台 |
| `RabbitMQQueueDriver` | `@sunx/queue/rabbitmq` | 可选 `amqplib >=0.10.0` | 可选（`x-delayed-message` / `ttl-dlx`） | 可选（`maxPriority > 0`） | **否**（诚实声明） | **否**（诚实声明） | 是（DLX + DLQ） | 是 | 否（托管重试） | 已有 AMQP 0-9-1 Broker、需要 Exchange / RoutingKey 路由与协议背压 |

### `QueueDriverCapabilities` 七项能力说明

| 能力字段 | 含义 | 不支持时的行为 |
|---|---|---|
| `delay` | 支持 `enqueue(..., { delayMs > 0 })` 延迟投递 | 传 `delayMs > 0` 立即抛 `QueueCapabilityError`（托管重试退避时会自动退化为进程内可中断等待） |
| `priority` | 支持 `enqueue(..., { priority })` 优先级排序（数值越小优先级越高） | 传 `priority` 立即抛 `QueueCapabilityError` |
| `deduplication` | 支持按 `jobId`（`deduplicationKey`）去重并返回 `deduplicated: true` | 传 `jobId` 立即抛 `QueueCapabilityError` |
| `jobLookup` | 支持 `getJob(id)` 随机查状态与 `removeJob(id)` 移除任务 | 调用 `getJob()` / `removeJob()` 立即抛 `QueueCapabilityError` |
| `deadLetter` | 支持死信队列落库以及 `listDeadLetters()`、`replayDeadLetter()`、`purgeDeadLetters()` | 调用 DLQ 方法立即抛 `QueueCapabilityError`；终态失败仅记为 `failed` |
| `stats` | 支持 `getStats()` 读取实时统计快照 | 调用 `getStats()` 立即抛 `QueueCapabilityError` |
| `nativeRetry` | 驱动底层是否原生接管重试调度与锁续租（如 BullMQ 的 Redis Lua 引擎） | 为 `true` 时运行时不重复托管退避延迟，仅做单次执行、作用域、超时与观测 |

## 生产驱动详解与配置示例

### 1. `RedisQueueDriver`（`@sunx/queue/redis`，零第三方依赖）

`RedisQueueDriver` 直接构建在 Bun 1.4+ 原生 `Bun.RedisClient` 与 Redis Streams Consumer Group 之上，无需安装 `ioredis` 或 `node-redis`。其内部具备完善的工程可靠性设计：

- **三条 `EVALSHA` 缓存原子 Lua 脚本**（自动处理 `NOSCRIPT` 回退）：
  - `PROMOTE_DELAYED_LUA`：原子地将到期延迟任务从 ZSET 晋升回主 Stream；
  - `START_JOB_LUA`：将任务启动时的 `HGET` + `HSET` + `HINCRBY`（或缺失记录清理）合并为 1 次 RTT；
  - `ACK_JOB_LUA`：将终态确认、有界淘汰、统计计数更新与 `XACK` / `XDEL` 合并为 1 次 RTT。
- **崩溃接管（`XAUTOCLAIM`）**：当某个 Worker 崩溃导致 PEL 中存在超时未确认消息时，按 `claimIntervalMs` 定期巡检并接管空闲超过 `claimIdleMs` 的消息。
- **Redis 内存有界保护**：
  - `removeOnComplete`（默认 `false`）：设为 `true` 后，任务完成即从 `{prefix}:{queue}:jobs` 删除，彻底避免完成态记录占内存；
  - `maxCompletedJobs`（默认 `10_000`）与 `completedJobTtlMs`（默认 `86_400_000`，即 24 小时；传 `0` 表示仅按数量上限淘汰）：通过 `{prefix}:{queue}:completed` ZSET 自动淘汰最旧与过期记录；
  - `maxDeadLetters`（默认 `10_000`）：写入死信流 `{prefix}:{queue}:dlq` 时附带 `MAXLEN ~ <maxDeadLetters>`。

```ts
import { RedisQueueDriver } from "@sunx/queue/redis";

// 方式 A：由驱动内部创建并管理 Bun.RedisClient（driver.ownsClient === true）
const redisDriver = new RedisQueueDriver({
  url: process.env.REDIS_URL!,
  keyPrefix: "prod:queue",          // 默认 "sunx:queue"
  consumerGroup: "billing-workers", // 默认 "sunx-workers"
  consumerName: `pod-${process.env.HOSTNAME ?? "local"}`,
  pollIntervalMs: 50,               // 默认 50ms
  claimIdleMs: 30_000,              // PEL 空闲接管阈值，默认 30_000ms
  claimIntervalMs: 5_000,           // XAUTOCLAIM 巡检间隔，默认 5_000ms
  promoteBatchSize: 100,            // 单次延迟晋升批量，默认 100
  defaultDeduplicationTtlMs: 86_400_000, // 默认 24h
  removeOnComplete: false,          // 高吞吐且无需 getJob 查历史时建议设为 true
  maxCompletedJobs: 10_000,
  completedJobTtlMs: 24 * 60 * 60_000,
  maxDeadLetters: 10_000,
});

// 方式 B：复用应用共享的 Bun.RedisClient（driver.ownsClient === false）
const sharedRedis = new Bun.RedisClient(process.env.REDIS_URL!);
const sharedDriver = new RedisQueueDriver({
  client: sharedRedis,
  keyPrefix: "prod:queue",
});
// sharedDriver.close() 绝不会关闭 sharedRedis
```

### 2. `BullMQQueueDriver`（`@sunx/queue/bullmq`，可选 peer `bullmq >=5`）

当你的业务需要**任务优先级排序**，或团队已经在使用 BullMQ / BullBoard 生态时，推荐 `BullMQQueueDriver`。该驱动仅在首次真正执行队列操作时延迟 `import("bullmq")`，并声明 `nativeRetry: true`：重试调度、退避和锁续租交由 BullMQ 原子 Lua 引擎处理，而 `UnrecoverableJobError` 会自动映射为 BullMQ 的 `UnrecoverableError` / `discard()`，杜绝双重重试。

```ts
import { BullMQQueueDriver } from "@sunx/queue/bullmq";

const bullDriver = new BullMQQueueDriver({
  connection: {
    host: process.env.REDIS_HOST ?? "127.0.0.1",
    port: Number(process.env.REDIS_PORT ?? 6379),
    password: process.env.REDIS_PASSWORD,
  },
  prefix: "prod", // 默认 "sunx"
  defaultJobOptions: {
    removeOnComplete: { age: 3600, count: 5000 },
  },
  workerOptions: {
    lockDuration: 30_000,
  },
});
```

### 3. `RabbitMQQueueDriver`（`@sunx/queue/rabbitmq`，可选 peer `amqplib >=0.10`）

适合企业基础设施已标准化 AMQP 0-9-1 的场景。延迟与优先级默认关闭，按需显式开启：

- `delayStrategy`（默认 `"none"`）：
  - `"none"`：`capabilities.delay === false`；
  - `"x-delayed-message"`：依赖 RabbitMQ Delayed Message Exchange 插件；
  - `"ttl-dlx"`：利用延迟等待队列的 `expiration` + DLX 自动回流主队列。
- `maxPriority`（默认 `0`）：设为 `1–255` 时自动声明 `x-max-priority` 并启用 `capabilities.priority = true`。
- 通过 `EnqueueOptions.driverOptions`（类型 `RabbitMQEnqueueDriverOptions`）可透传 `{ exchange, routingKey, headers, persistent }` 逃生口参数。

```ts
import { RabbitMQQueueDriver } from "@sunx/queue/rabbitmq";

const rabbitDriver = new RabbitMQQueueDriver({
  url: process.env.AMQP_URL!,
  prefix: "prod",                   // 默认 "sunx"
  delayStrategy: "x-delayed-message", // "none" | "x-delayed-message" | "ttl-dlx"
  maxPriority: 10,                  // 0–255；> 0 自动开启 capabilities.priority
  durable: true,                    // 默认 true
  maxDeadLetterMeta: 10_000,        // 进程内缓存死信元信息条数上限，默认 10_000
});

// 使用 AMQP 专有逃生口投递到自定义 Exchange / RoutingKey
await ordersQueue.enqueue(
  "order.paid",
  { orderId: "ORD-9001" },
  {
    priority: 2,
    delayMs: 5_000,
    driverOptions: {
      exchange: "domain.events",
      routingKey: "orders.paid",
      persistent: true,
      headers: { "x-source": "checkout" },
    },
  },
);
```

:::info 连接与驱动所有权边界（`ownsDriver` / `ownsClient`）

Sunx 严格区分**外部注入资源**与**内部自建资源**的生命周期，防止停机时误关共享连接池：

1. **`QueueModuleOptions.ownsDriver`**（兼容别名 `closeDriver`，默认 `false`）：仅在显式设为 `true` 时，`QueueManager.stop()` / `dispose()` 才会调用外部传入 `driver.close()`；若省略 `driver`，管理器内部创建的默认 `MemoryQueueDriver` 始终自动关闭。
2. **`RedisQueueDriver.ownsClient`**（只读属性）：传入外部 `options.client` 时为 `false`（`driver.close()` 不关闭该客户端）；使用 `url` / `redisOptions` 内部创建 `Bun.RedisClient` 时为 `true`（随 `driver.close()` 关闭）。
3. **`RabbitMQQueueDriver`**：不关闭通过 `options.connection` 或 `options.channel` 外部注入的 AMQP 连接/通道，只关闭自身通过 `url` 创建的连接与通道。

:::

## 重试、退避策略与不可恢复错误

### 策略继承与优先级

重试次数（`maxAttempts`）、退避策略（`backoff`）与单次超时（`timeout`）遵循从细粒度到粗粒度的明确覆盖链：

**单次 `enqueue()` 选项 → `registerWorker()` 路由选项 → `@Processor` 类选项 → 模块 `defaults`**

### 固定退避、指数退避与抖动（Jitter）

`QueueBackoffOptions` 支持两种退避模式与防惊群抖动：

- `type: "fixed"`：每次失败等待固定 `delayMs`。
- `type: "exponential"`：第 `attempt`（1-based）次失败后等待 `min(delayMs * 2^(attempt - 1), maxDelayMs)`。
- `jitter: true`：在截断后的基础延迟上叠加 `[0%, +25%]` 随机抖动，防止下游短暂抖动后所有 Worker 在同一毫秒齐发重试导致“惊群效应”。

计算函数 `calculateBackoffDelay(attempt, backoff, random?)` 也已从 `@sunx/queue` 直接导出，方便单元测试或自定义调度复用：

```ts
import { calculateBackoffDelay, type QueueBackoffOptions } from "@sunx/queue";

const backoff: QueueBackoffOptions = {
  type: "exponential",
  delayMs: 1_000,
  maxDelayMs: 30_000,
  jitter: true,
};

// 第 1 次失败 → 1000..1250ms；第 2 次 → 2000..2500ms；第 6 次 → 封顶 30000..37500ms
const nextDelay = calculateBackoffDelay(3, backoff); // 4000..5000ms
```

:::tip 当驱动不支持 `delay` 时的退避行为

如果在 `capabilities.delay === false` 且 `nativeRetry !== true` 的驱动上（例如 `RabbitMQQueueDriver({ delayStrategy: "none" })`）触发了带退避延迟的重试，`QueueManager` 会在当前 Worker 进程内执行一段**可被停机信号中断的等待**，然后再立即 `nack({ requeue: true, delayMs: 0 })`，避免触发 `QueueCapabilityError` 同时保障优雅停机不被阻塞。

:::

### 不可恢复错误（`UnrecoverableJobError`）

临时故障（网络抖动、数据库死锁、第三方限流 429/503）值得重试；但永久性业务错误（订单不存在、收件人格式非法、第三方返回 400/404）继续重试只会浪费算力并推迟告警。

抛出 `UnrecoverableJobError`——或者任意携带 `{ unrecoverable: true }` 属性的自定义业务错误（运行时通过导出的 `isUnrecoverableError(error)` 判定）——会**立即跳过全部剩余重试次数**，直接将任务标记为终态失败并路由至死信队列（若驱动支持 `deadLetter`）：

```ts
import {
  isUnrecoverableError,
  Process,
  Processor,
  UnrecoverableJobError,
  type JobContext,
} from "@sunx/queue";

@Processor("billing", {
  maxAttempts: 5,
  backoff: { type: "exponential", delayMs: 1_000, maxDelayMs: 60_000, jitter: true },
})
class BillingProcessor {
  @Process("charge")
  async handleCharge(job: JobContext<{ orderId: string; cardToken: string }>): Promise<void> {
    const res = await fetch("https://payments.example.com/charge", {
      method: "POST",
      body: JSON.stringify(job.data),
      signal: job.signal, // 协作响应超时与停机取消
    });

    if (res.status === 400 || res.status === 422) {
      // 永久性参数/卡片错误：跳过剩余 4 次重试，立即进入死信队列等待人工排查
      throw new UnrecoverableJobError(`Payment rejected permanently (${res.status})`);
    }

    if (!res.ok) {
      // 5xx / 429 等瞬时故障：抛出普通 Error，自动按指数退避重试
      throw new Error(`Transient payment gateway error (${res.status})`);
    }
  }
}

// 也可自定义带 unrecoverable 标记的业务异常
class CardRevokedError extends Error {
  readonly unrecoverable = true;
}
console.log(isUnrecoverableError(new CardRevokedError("revoked"))); // true
```

## 超时与协作取消（`job.signal`）

当配置了 `timeout`（单位毫秒）时，`QueueManager` 会把任务执行与超时定时器竞态执行：

1. 一旦超过 `timeout`，管理器构造 `QueueTimeoutError`（`SXQ8006`），并将其作为 `reason` 触发 `job.signal`（`AbortSignal`）；
2. 发布 `QUEUE_EVENTS.JobTimedOut` 事件并通知 `QueueObserver`；
3. 超时错误按普通异常进入重试判定流程（未达 `maxAttempts` 则退避重试，否则进入死信）；
4. 即使发生超时，已惰性创建的 `job.scope` 仍会在物理执行结束后的 `finally` 中安全 `dispose()`。

建议在处理器中**始终把 `job.signal` 透传给下游异步 I/O**，并在多步循环中主动检查 `job.signal.aborted`：

```ts
async function exportReport(job: JobContext<{ rows: string[] }>): Promise<void> {
  for (const rowId of job.data.rows) {
    if (job.signal.aborted) {
      // 及时退出循环，避免超时或停机后继续空耗 CPU / DB 连接
      throw job.signal.reason;
    }
    await fetch(`https://api.internal/rows/${rowId}`, { signal: job.signal });
  }
}
```

## 死信队列（DLQ）运维与队列流控

在声明 `capabilities.deadLetter === true` 的驱动上，可以通过类型化的 `Queue<T>` 门面完成死信排查、定点重放与批量清空；同时还提供状态查询、统计快照与在线暂停/恢复：

```ts
const billing = queues.queue<{ orderId: string; cardToken: string }>("billing");

// 1. 分页查询死信记录（默认 limit: 100, offset: 0）
const deadLetters = await billing.listDeadLetters({ limit: 50, offset: 0 });
for (const record of deadLetters) {
  console.log({
    id: record.id,
    name: record.name,
    attempts: record.attempts,
    maxAttempts: record.maxAttempts,
    reason: record.reason,
    failedAt: new Date(record.failedAt).toISOString(),
    data: record.data,
  });
}

// 2. 修复根因后将指定死信重新投递回主队列（成功返回 true）
if (deadLetters.length > 0) {
  const replayed = await billing.replayDeadLetter(deadLetters[0]!.id);
  console.log("replayed:", replayed);
}

// 3. 批量清空队列死信，返回实际清除条数
const purgedCount = await billing.purgeDeadLetters();

// 4. 在线流控与实时快照
await billing.pause();                 // 暂停拉取新任务（同时通知本地订阅与底层驱动）
const stats = await billing.getStats(); // { queue, waiting, delayed, active, completed, failed, deadLettered, paused }
const job = await billing.getJob("job-123"); // 要求 capabilities.jobLookup === true
await billing.removeJob("job-123");          // 要求 capabilities.jobLookup === true
await billing.resume();                // 恢复消费
```

## 领域事件（`QUEUE_EVENTS`）

`QueueManager` 会向 `@sunx/core` 的 `EVENT_BUS` 发布 9 类冻结的领域事件（全部监听器同步与异步异常都会被隔离，绝不影响队列主链路）：

| 常量键 | 事件名 | 负载类型（`QueueEventPayloadMap`） | 关键字段 |
|---|---|---|---|
| `QUEUE_EVENTS.JobEnqueued` | `queue.job.enqueued` | `QueueJobEnqueuedEvent` | `queue`, `jobId`, `jobName`, `delayMs`, `deduplicated`, `timestamp` |
| `QUEUE_EVENTS.JobStarted` | `queue.job.started` | `QueueJobStartedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `startedAt` |
| `QUEUE_EVENTS.JobCompleted` | `queue.job.completed` | `QueueJobCompletedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `durationMs`, `finishedAt` |
| `QUEUE_EVENTS.JobRetrying` | `queue.job.retrying` | `QueueJobRetryingEvent` | `queue`, `jobId`, `jobName`, `attempt`, `nextAttempt`, `maxAttempts`, `delayMs`, `reason`, `timestamp` |
| `QUEUE_EVENTS.JobFailed` | `queue.job.failed` | `QueueJobFailedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `durationMs`, `reason`, `unrecoverable`, `finishedAt` |
| `QUEUE_EVENTS.JobDeadLettered` | `queue.job.deadLettered` | `QueueJobDeadLetteredEvent` | `queue`, `jobId`, `jobName`, `attempts`, `maxAttempts`, `reason`, `failedAt` |
| `QUEUE_EVENTS.JobTimedOut` | `queue.job.timedOut` | `QueueJobTimedOutEvent` | `queue`, `jobId`, `jobName`, `attempt`, `timeout`, `timestamp` |
| `QUEUE_EVENTS.WorkerStarted` | `queue.worker.started` | `QueueWorkerStartedEvent` | `queue`, `concurrency`, `driver`, `timestamp` |
| `QUEUE_EVENTS.WorkerStopped` | `queue.worker.stopped` | `QueueWorkerStoppedEvent` | `queue`, `driver`, `timestamp` |

## 优雅停机与在途任务排空

`QueueManager` 完整接入了 `@sunx/core` 应用生命周期：

1. `onApplicationBootstrap`：扫描并校验全部 `@Processor` / `@Process` 元数据（如有重复路由立刻暴露，暂不拉取消息）。
2. `onApplicationReady`：若 `autoStart !== false` 且 `mode === "all"`，启动全部 Worker 订阅；若任一队列启动失败，自动回滚已启动订阅。
3. `onApplicationShutdown` → `stop()`：
   - 状态切为 `"stopping"`，新的 `enqueue()` / `registerWorker()` / `start()` 调用立即抛 `QueueStoppedError`（`SXQ8008`）；
   - 若 `shutdown.abortRunning === true`（默认），向全部在途任务的 `job.signal` 发送 `QueueStoppedError` 协作取消信号；
   - 关闭所有驱动订阅，停止拉取新任务；
   - 在 `shutdown.timeout`（默认 `10_000`ms）内等待所有订阅关闭及在途任务完成；
   - 发布 `queue.worker.stopped`，并至多关闭一次自有驱动（幂等）；
   - 状态切为 `"stopped"`。
4. `onModuleDestroy` → `dispose()`：兜底释放资源（包括启动失败回滚场景）。

手动调用时也可以针对单次停机覆盖参数：

```ts
// 滚动发布时允许在途长任务平滑跑完，最多等 30 秒且不立刻 abort signal
await queueManager.stop({ timeout: 30_000, abortRunning: false });
```

## 错误码速查表（`QUEUE_ERROR_CODES`）

`@sunx/queue` 分配了稳定的 `SXQ8000`–`SXQ8999` 错误码段。调用方应优先按 `error.code` 或 `instanceof` 分支，不要匹配错误消息文本：

| 错误码 | 常量名 | 错误类 | 关键扩展属性 | 典型触发场景 |
|---|---|---|---|---|
| `SXQ8000` | `QUEUE_ERROR_CODES.Queue` | `QueueError` / `UnrecoverableJobError` | `UnrecoverableJobError.unrecoverable === true` | 队列错误基类；抛出 `UnrecoverableJobError` 跳过剩余重试直达死信 |
| `SXQ8001` | `QUEUE_ERROR_CODES.Configuration` | `QueueConfigurationError` | — | 模块选项、退避配置、驱动实现非法，或缺失可选 peer 依赖（`bullmq` / `amqplib`） |
| `SXQ8002` | `QUEUE_ERROR_CODES.Definition` | `QueueDefinitionError` | — | `@Processor`/`@Process` 修饰目标非法、队列名/任务名/`jobId`/headers 校验失败、处理器未声明 `@Process` |
| `SXQ8003` | `QUEUE_ERROR_CODES.Driver` | `QueueDriverError` | `driver`, `operation`, `queue`, `cause` | 底层驱动在入队、消费、确认、查询或连接管理时失败 |
| `SXQ8004` | `QUEUE_ERROR_CODES.Serialization` | `QueueSerializationError` | `operation: "serialize" \| "deserialize"`, `cause` | 负载序列化或反序列化失败（如 `undefined`、循环引用、`BigInt`、非法 JSON） |
| `SXQ8005` | `QUEUE_ERROR_CODES.Capability` | `QueueCapabilityError` | `driver`, `capability`, `queue` | 在未声明对应能力的驱动上请求 `delay`、`priority`、`deduplication`、`jobLookup`、`deadLetter` 或 `stats` |
| `SXQ8006` | `QUEUE_ERROR_CODES.Timeout` | `QueueTimeoutError` | `queue`, `jobId`, `timeout` | 单次执行超过 `timeout`（同时作为 `job.signal.reason` 传递） |
| `SXQ8007` | `QUEUE_ERROR_CODES.NotFound` | `QueueNotFoundError` | `queue`, `jobId` | 指定的队列或任务不存在 |
| `SXQ8008` | `QUEUE_ERROR_CODES.Stopped` | `QueueStoppedError` | — | 管理器处于 `"stopping"` / `"stopped"` 时尝试入队、注册、重放死信或启动；停机取消时作为 `job.signal.reason` |
| `SXQ8009` | `QUEUE_ERROR_CODES.DuplicateProcessor` | `DuplicateProcessorError` | `queue`, `jobName` | 同一队列的同一任务名（含 `"*"`）重复注册处理器 |

## 下一步

- [自定义驱动、拦截器与契约测试](./custom-extensions)：扩展全局上下文拦截器、编写持久化 SQLite 队列驱动、自定义序列化器、打造 0ms 确定性测试，并用官方契约套件验证自定义驱动。
