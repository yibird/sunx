# `@sunx/queue` 架构评估与设计文档

> 版本：1.0
> 状态：已评估并定稿实施
> 包名：`@sunx/queue`
> 运行时基线：Bun 1.4.4+（原生支持 `Bun.RedisClient` Streams / ZSET / Lua）
> 错误码段：`SXQ8000`–`SXQ8999`（`QUEUE_ERROR_CODES`）

---

## 1. 核心架构评估：RabbitMQ、Redis、BullMQ 差异与抽象边界

队列模块是后端框架中最容易“过度抽象”或“抽象泄漏”的基础设施，因为 **RabbitMQ**、**Redis**、**BullMQ** 并非同一类系统的简单换壳，它们在底层模型、持久化语义和能力边界上有本质差异：

### 1.1 三类后端的本质差异对比

| 维度 | RabbitMQ（AMQP 0-9-1 Broker） | Redis Streams + ZSET（Bun 原生） | BullMQ（基于 Redis 的任务队列） |
|---|---|---|---|
| **核心模型** | Exchange → Binding → Queue → Consumer（消息代理 / 路由拓扑） | Stream（消费组 `XREADGROUP`/`XACK`）+ ZSET（延迟调度）+ Hash（状态） | Queue / Worker / Job 状态机（waiting/delayed/active/completed/failed） |
| **投递语义** | 协议级 `ack`/`nack`/`reject` + QoS `prefetch` + DLX 死信交换机 | 消费组 PEL（Pending Entries List）+ `XACK` + `XAUTOCLAIM` 超时接管 | Redis 原子 Lua 脚本驱动锁续租（lock renewal）+ stalled 检测 |
| **延迟投递** | 原生不支持任意单消息延迟（需 `x-delayed-message` 插件或 TTL+DLX 阶梯队列） | 通过 ZSET 按到期时间戳有序存储 + 定时轮询/Lua 原子晋升 | 原生一等公民支持任意毫秒 `delay` |
| **任务查询/取消** | **不支持**按 `jobId` 随机查状态或撤回队列中的消息 | 可通过辅助 Hash 支持 `getJob` / `removeJob` | 原生完整支持 `getJob(id)`、状态查询、进度更新、移除 |
| **重试与退避** | 需结合 header 计数 + 重发布或 DLX TTL 路由 | 应用/驱动层计算退避并重新入队延迟集合 | 原生支持固定/指数退避、自定义策略、attempts 计数 |
| **优先级队列** | 支持队列级 `x-max-priority`（整数范围） | 需多流或 ZSET 模拟（非 Stream 原生） | 原生支持 `priority` |
| **高级路由（Topic/Fanout）** | **核心优势**：通配符路由键、扇出广播、Header 交换机 | 仅 Pub/Sub（不持久）或多 Stream | 不面向 Topic 广播路由 |
| **运行时依赖** | 需 `rabbitmq-client`（零传递依赖 TS 客户端） | **零第三方依赖**（Bun 1.4+ 原生 `Bun.RedisClient`） | 需 `bullmq` + `ioredis`（较重） |

### 1.2 三种常见设计路线的利弊评估

| 方案 | 做法 | 优点 | 致命缺陷 | 结论 |
|---|---|---|---|---|
| **方案 A：强绑定单一产品（如 dunx 绑 BullMQ）** | `@sunx/queue` 直接封装 `bullmq` | 上手快、功能全 | 强绑 Redis + `bullmq`/`ioredis` 重依赖；使用 RabbitMQ 的团队完全无法接入；单元测试离不开外部 Redis | **不采用** |
| **方案 B：最大公约数 / 强行抹平差异** | 统一暴露 Exchange、Job State、Flow、Delay，并在不支持的后端用脆弱模拟强行补齐 | 接口看起来“无所不能” | 在 RabbitMQ 上伪造 `getJob()` / 任意延迟极易在生产出事故；在 BullMQ 上伪造 AMQP Exchange 毫无意义 | **不采用** |
| **方案 C：语义聚焦 + 能力显式声明的驱动分层（Sunx 方案）** | 将 `@sunx/queue` 明确聚焦为**可靠后台任务队列（Background Job Queue）**；核心包零第三方依赖，定义稳定 `QueueDriver` 契约与诚实的 `capabilities` 声明；内置 Memory 驱动 + Bun 原生 Redis 驱动，通过独立子路径 + 可选 peer 提供 BullMQ / RabbitMQ 适配器 | 1. 业务代码统一依赖 `Queue` / `@Processor`；<br>2. 零依赖即可开发测试（Memory）或直连 Redis（Bun 原生）；<br>3. 生产无缝切 BullMQ / RabbitMQ；<br>4. 不支持的能力显式报错 `QueueCapabilityError`，绝不静默降级或伪造语义；<br>5. 通过 `driverOptions` / `escape hatch` 保留后端专有能力（如 RabbitMQ Exchange/RoutingKey） | 需要明确区分“任务队列”与“事件流/广播路由”边界（若业务需要复杂 AMQP Topic 路由拓扑，应作为独立消息总线或通过 RabbitMQ 驱动专有选项显式配置） | **采用** |

### 1.3 关键边界决策

1. **为什么定位为“可靠后台任务队列”而不是“通用消息总线”？**
   - 85% 以上的 Web 后端需求是异步任务解耦（发邮件、生成报表、Webhook 回调、订单超时关单、数据处理）：需要**入队、并发消费、重试退避、超时取消、死信隔离、优雅排空**。
   - `@sunx/schedule` 设计文档已明确：“需要持久化、重试、跨实例单次执行的任务应交给 Queue”。
   - 这一语义下，**Memory、Redis Streams、BullMQ、RabbitMQ 均能以各自最自然、最可靠的方式落地**，同时不掩盖各自的能力差异。

2. **能力矩阵诚实声明（`QueueDriverCapabilities`）**
   与 `@sunx/cache` 的可选方法哲学一致，每个驱动显式声明只读 `capabilities`：
   ```ts
   export interface QueueDriverCapabilities {
     readonly delay: boolean;          // 是否支持 delayMs 延迟投递
     readonly priority: boolean;       // 是否支持 priority 优先级
     readonly deduplication: boolean;  // 是否支持按 jobId 去重
     readonly jobLookup: boolean;      // 是否支持 getJob / removeJob
     readonly deadLetter: boolean;     // 是否支持查询/重放死信队列
     readonly stats: boolean;          // 是否支持队列统计快照
   }
   ```
   - 当调用方在 `capabilities.delay === false` 的驱动上传递 `delayMs > 0` 时，框架在入队阶段**立即抛出 `QueueCapabilityError`（`SXQ8005`）**，绝不静默立刻执行！
   - RabbitMQ 驱动默认 `jobLookup: false`，若未启用延迟插件则 `delay: false`（配置 `delayStrategy: "x-delayed-message" | "ttl-dlx"` 后为 `true`），完全诚实透明。

3. **重试与死信由谁负责？**
   - **托管模式（Managed Retry，Memory / Redis / RabbitMQ）**：由 `@sunx/queue` 运行时统一控制 `maxAttempts`、退避算法（`fixed` / `exponential` + 可选 `jitter`）、超时协作取消（`AbortSignal`）、以及超过最大尝试次数后自动投递到死信队列（DLQ）。
   - **原生委派模式（Native Retry，BullMQ）**：BullMQ 自身具备成熟的 Redis Lua 原子重试与退避引擎，驱动声明 `nativeRetry: true` 时由 BullMQ 原生完成重试调度，避免双重重试。

4. **按需子路径 + 可选 Peer 依赖（对齐 `@sunx/openapi` & `@sunx/http/typebox`）**
   ```text
   @sunx/queue           → 核心运行时 + Queue / QueueManager / QueueModule / @Processor / MemoryQueueDriver（零第三方依赖）
   @sunx/queue/redis     → RedisQueueDriver（基于 Bun 1.4+ 原生 Bun.RedisClient，零第三方依赖！）
   @sunx/queue/bullmq    → BullMQQueueDriver（可选 peer: bullmq，支持注入实例/构造函数便于无 Redis 单测）
   @sunx/queue/rabbitmq  → RabbitMQQueueDriver（可选 peer: rabbitmq-client，支持注入共享 Connection 便于连接复用与无 Broker 单测）
   @sunx/queue/testing   → verifyQueueDriverContract() 驱动契约测试套件
   ```

5. **与 `@sunx/core` 深度集成（原生支持 `kind: "job"` 作用域！）**
   - `design/core.md` 早就预留了 `ScopeContext.kind = "job"`。
   - 每次消费任务时，Worker 自动为该任务创建独立的 `ScopeContext("job")`（由处理器所在 `ModuleRef` 创建），任务完成/失败/超时后自动 `scope.dispose()` 释放本次任务的 Scoped Provider（如请求/任务级日志上下文、数据库事务单元等）。
   - 遵循 Core 生命周期：
     - `onApplicationBootstrap`：发现与校验所有 `@Processor` / `@Process` 与显式 Worker，检查重复处理器与驱动能力。
     - `onApplicationReady`：当 `autoStart !== false` 时启动所有 Worker 消费（支持纯 Producer 模式 `mode: "producer"` 不启动任何消费者）。
     - `onApplicationShutdown`：停止拉取新任务，向协作任务发出 `AbortSignal`（可配置），按 `shutdown.timeout` 等待在途任务排空，最后安全关闭所拥有的驱动连接。
     - `onModuleDestroy` / `dispose`：确保启动失败回滚时也彻底清理资源。

---

## 2. 总体架构

```text
Producer Service                         Processor Class (@Processor("emails"))
       │                                          │
       ▼                                          │ @Process("welcome")
  Queue<EmailJob>                                 │ async send(job: JobContext<EmailJob>)
  (enqueue / enqueueBatch / getJob / stats)       │
       │                                          ▼
       └──────────────► QueueManager ◄────────────┘
                             │  ├─ Core DI + ScopeContext("job")
                             │  ├─ Retry / Backoff / Timeout / AbortSignal
                             │  ├─ EventBus (QUEUE_EVENTS) & QueueObserver
                             │  └─ Graceful Drain & Lifecycle
                             ▼
                        QueueDriver
       ┌──────────────┬──────┴───────┬───────────────┐
       ▼              ▼              ▼               ▼
    Memory          Redis          BullMQ         RabbitMQ
   (内置零依赖)   (Bun原生零依赖)   (可选 peer)     (可选 peer)
```

---

## 3. 公共 API 设计

### 3.1 快速使用（极低心智负担）

```ts
import { createApp, defineModule, Injectable } from "@sunx/core";
import { Process, Processor, QueueManager, QueueModule, type JobContext } from "@sunx/queue";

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
    // 发送欢迎邮件；可通过 job.scope 解析任务级 Scoped Provider
  }
}

const emailModule = defineModule({
  name: "Email",
  providers: [EmailProcessor],
});

const queueModule = QueueModule.forRoot({
  // 默认使用 MemoryQueueDriver；生产切换只需替换一行 driver：
  // driver: new RedisQueueDriver({ url: process.env.REDIS_URL })
  // driver: new BullMQQueueDriver({ connection: { host: "127.0.0.1", port: 6379 } })
  // driver: new RabbitMQQueueDriver({ url: process.env.AMQP_URL })
  modules: [emailModule],
});

const app = createApp(defineModule({
  name: "Root",
  imports: [emailModule, queueModule],
}));

await app.init();
await app.start();

const queues = app.get(QueueManager);
const emails = queues.queue<WelcomeEmail>("emails");
await emails.enqueue("welcome", { userId: "u1", to: "ada@example.com" }, {
  maxAttempts: 3,
  backoff: { type: "exponential", delayMs: 500 },
});
```

### 3.2 装饰器与处理器发现
- `@Processor(queueName, options?)`：类装饰器，声明队列名与默认 Worker 参数（`concurrency`、`timeout`、`maxAttempts`、`backoff`）。
- `@Process(jobName?)`：方法装饰器，声明某个任务名对应的处理方法；省略 `jobName`（或 `"*"`）时作为该队列的默认/兜底处理器。
- 发现策略对齐 `@sunx/http` 与 `@sunx/schedule`：
  - 未传 `processors` 与 `modules` 时，默认自动发现应用图中所有带 `@Processor` 的 class Provider；
  - 传入 `modules: [mod]` 仅扫描指定模块；
  - 显式传入 `processors: [...]` 进入精确模式；
  - 也支持运行时通过 `queueManager.registerWorker(queueName, handler, options)` 注册函数式消费者。

### 3.3 `JobContext<T>`（每次消费的任务上下文）
```ts
export interface JobContext<T = unknown> {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly data: T;
  readonly headers: Readonly<Record<string, string>>;
  readonly attempt: number;        // 当前尝试次数（从 1 开始）
  readonly maxAttempts: number;    // 最大允许尝试次数
  readonly createdAt: number;      // 入队时间戳（epoch ms）
  readonly startedAt: number;      // 本次开始消费时间（epoch ms）
  readonly signal: AbortSignal;    // 超时或应用关闭时的协作取消信号
  readonly scope: ScopeContext;    // Core 创建的 kind: "job" 独立作用域
  log(message: string, context?: Record<string, unknown>): void;
}
```

### 3.4 退避策略（Backoff）
```ts
export interface QueueBackoffOptions {
  readonly type: "fixed" | "exponential";
  readonly delayMs: number;
  readonly maxDelayMs?: number;
  /** 是否叠加随机抖动（0–0.25 比例），默认 false；分布式重试建议开启避免惊群。 */
  readonly jitter?: boolean;
}
```
- `fixed`: `delayMs`
- `exponential`: `min(delayMs * 2^(attempt - 1), maxDelayMs)`
- 任何业务异常均可抛出 `UnrecoverableJobError`（或标记 `{ unrecoverable: true }`）跳过剩余重试，直接进入 DLQ。

---

## 4. 四种驱动实现要点

### 4.1 `MemoryQueueDriver`（内置，零依赖）
- 优先级小顶堆/有序队列 + 延迟定时器（支持注入 `Clock` 做 0ms 确定性单元测试）。
- 完整支持：`delay`、`priority`、`deduplication`（按 `jobId` 去重）、`jobLookup`、`deadLetter`（列表/重放/清空）、`stats`、并发限流、暂停/恢复。
- 所有内部定时器均支持 `unref()`，关闭时 100% 清理无残留。

### 4.2 `RedisQueueDriver`（`@sunx/queue/redis`，基于 Bun 原生 `Bun.RedisClient`，零第三方依赖）
- 数据结构（按 `keyPrefix` 隔离，默认 `sunx:queue`）：
  - 主任务流：`{prefix}:{queue}:stream`（Redis Stream，`XADD` / `XGROUP CREATE ... MKSTREAM` / `XREADGROUP` / `XACK`）
  - 延迟集合：`{prefix}:{queue}:delayed`（Redis Sorted Set，score = 可执行时间戳，通过定时轮询 + Lua 原子弹出晋升回主 Stream）
  - 任务状态表：`{prefix}:{queue}:jobs`（Redis Hash，存储 Job 序列化状态，支持 `getJob` / `removeJob`）
  - 去重键：`{prefix}:{queue}:dedup:{jobId}`（`SET ... NX PX`）
  - 死信流：`{prefix}:{queue}:dlq`（Redis Stream，支持 `listDeadLetters` / `replayDeadLetter` / `purgeDeadLetters`）
- 消费循环支持 `XAUTOCLAIM` 接管崩溃消费者遗留的超时 PEL 消息，保障 At-Least-Once 可靠性。
- 支持直接传入 `Bun.RedisClient`（或任意兼容子集接口，便于单元测试和自定义连接池），清晰界定连接所有权（外部传入的不由驱动关闭）。

### 4.3 `BullMQQueueDriver`（`@sunx/queue/bullmq`，可选 peer `bullmq`）
- 声明 `nativeRetry: true`，完整支持 `delay`、`priority`、`deduplication`、`jobLookup`、`deadLetter`（映射 BullMQ failed 队列重放）、`stats`（`getJobCounts()`）。
- 通过延迟动态 `import("bullmq")`（或用户注入 `{ Queue, Worker }` 构造器）避免主包引入任何第三方依赖。
- 将 Sunx `JobContext` 与 BullMQ `Job` 无缝桥接，支持退避配置透传与优雅关闭（`worker.close()` + `queue.close()`）。

### 4.4 `RabbitMQQueueDriver`（`@sunx/queue/rabbitmq`，可选 peer `rabbitmq-client`）
- 基于 `rabbitmq-client` 原生能力实现自动断线重连、拓扑自动恢复、托管 `Publisher`（默认开启 `confirm: true` 与重试）以及每消费者独立 `Consumer`/Channel；
- 每个逻辑队列自动声明：
  - 主队列（`durable: true`，绑定死信交换机 `x-dead-letter-exchange`）；
  - 死信交换机 & 死信队列 `{prefix}.{queue}.dlq`；
  - 消费端通过 `createConsumer({ qos: { prefetchCount: concurrency }, concurrency })` 精确控制背压；
  - 处理成功返回 `ConsumerStatus.ACK`；可重试失败先通过确认发布者重投再 ACK；超过最大次数返回 `ConsumerStatus.DROP`（协议级 `basicNack(requeue=false)`）路由至 DLQ；
  - DLQ 巡检与重放通过 `connection.acquire()` 获取独立短生命周期 Channel 并在 `finally` 及时关闭，避免影响在线消费者。
- 延迟策略显式可配：
  - `delayStrategy: "none"`（默认）：`capabilities.delay = false`，传 `delayMs > 0` 立即报 `QueueCapabilityError`；
  - `delayStrategy: "x-delayed-message"`：声明 `x-delayed-message` 交换机并通过 `headers["x-delay"]` 投递，`capabilities.delay = true`；
  - `delayStrategy: "ttl-dlx"`：通过延迟等待队列的 `expiration` + DLX 回流主队列，`capabilities.delay = true`。
- 诚实声明 `capabilities.jobLookup = false`（不伪造 `getJob`），并支持通过 `driverOptions: { exchange, routingKey, headers }` 暴露 AMQP 专有逃生口。

---

## 5. 错误码与事件约定

### 错误码（`QUEUE_ERROR_CODES`）
| 错误码 | 错误类 | 说明 |
|---|---|---|
| `SXQ8000` | `QueueError` | 队列错误基类 |
| `SXQ8001` | `QueueConfigurationError` | 模块/驱动配置非法 |
| `SXQ8002` | `QueueDefinitionError` | 装饰器、队列名、任务名或处理器定义非法 |
| `SXQ8003` | `QueueDriverError` | 底层驱动入队/消费/连接失败 |
| `SXQ8004` | `QueueSerializationError` | 任务负载序列化或反序列化失败 |
| `SXQ8005` | `QueueCapabilityError` | 当前驱动不支持所请求的能力（如 delay / jobLookup） |
| `SXQ8006` | `QueueTimeoutError` | 任务执行超时（写入 `job.signal.reason`） |
| `SXQ8007` | `QueueNotFoundError` | 指定的队列或任务不存在 |
| `SXQ8008` | `QueueStoppedError` | 管理器/队列已停止后尝试入队或启动消费 |
| `SXQ8009` | `DuplicateProcessorError` | 同一队列+任务名重复注册处理器 |

### 事件（`QUEUE_EVENTS`）
- `queue.job.enqueued`
- `queue.job.started`
- `queue.job.completed`
- `queue.job.retrying`
- `queue.job.failed`
- `queue.job.deadLettered`
- `queue.job.timedOut`
- `queue.worker.started`
- `queue.worker.stopped`
