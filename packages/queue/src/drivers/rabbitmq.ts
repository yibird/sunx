import { errorMessage, isNonArrayObject, isRecord } from "@sunxjs/core/internal";
import {
  systemQueueClock,
  type DriverConsumeOptions,
  type DriverDeadLetterRecord,
  type DriverDelivery,
  type DriverEnqueueResult,
  type DriverJobEnvelope,
  type DriverNackOptions,
  type DriverSubscription,
  type ListDeadLettersOptions,
  type QueueClock,
  type QueueDriver,
  type QueueDriverCapabilities,
  type QueueStats,
} from "../contracts.ts";
import {
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
} from "../errors.ts";
import { assertBoolean, assertInteger, normalizeListDeadLettersOptions } from "../options.ts";

/** 与 `rabbitmq-client` `ConsumerStatus` 枚举对齐的默认状态码常量。 */
export const RABBITMQ_CONSUMER_STATUS = Object.freeze({
  ACK: 0,
  REQUEUE: 1,
  DROP: 2,
} as const);

/** 与 `rabbitmq-client` `ConsumerStatus` 兼容的枚举结构。 */
export interface RabbitConsumerStatusLike {
  readonly ACK: number;
  readonly REQUEUE: number;
  readonly DROP: number;
}

/** 与 `rabbitmq-client` `AsyncMessage` / `GetMessage` 兼容的最小消息结构。 */
export interface RabbitAsyncMessageLike {
  readonly body: unknown;
  readonly deliveryTag: number;
  readonly redelivered?: boolean;
  readonly exchange?: string;
  readonly routingKey?: string;
  readonly messageId?: string;
  readonly contentType?: string;
  readonly priority?: number;
  readonly expiration?: string;
  readonly headers?: Record<string, unknown>;
}

/** 与 `rabbitmq-client` `Envelope` 兼容的发布信封结构。 */
export interface RabbitEnvelopeLike {
  readonly exchange?: string;
  readonly routingKey?: string;
  readonly durable?: boolean;
  readonly messageId?: string;
  readonly contentType?: string;
  readonly priority?: number;
  readonly expiration?: string;
  readonly headers?: Record<string, unknown>;
}

/** 与 `rabbitmq-client` `ExchangeDeclareParams` 兼容的交换机声明参数。 */
export interface RabbitExchangeDeclareParams {
  readonly exchange: string;
  readonly type?: string;
  readonly durable?: boolean;
  readonly passive?: boolean;
  readonly arguments?: Record<string, unknown>;
}

/** 与 `rabbitmq-client` `QueueDeclareParams` 兼容的队列声明参数。 */
export interface RabbitQueueDeclareParams {
  readonly queue?: string;
  readonly durable?: boolean;
  readonly exclusive?: boolean;
  readonly autoDelete?: boolean;
  readonly passive?: boolean;
  readonly arguments?: Record<string, unknown>;
}

/** 与 `rabbitmq-client` `QueueBindParams` 兼容的队列绑定参数。 */
export interface RabbitQueueBindParams {
  readonly queue?: string;
  readonly exchange: string;
  readonly routingKey?: string;
  readonly arguments?: Record<string, unknown>;
}

/** 与 `rabbitmq-client` `Publisher` 兼容的最小接口。 */
export interface RabbitPublisherLike {
  send(envelope: RabbitEnvelopeLike | string, body: unknown): Promise<void>;
  close(): Promise<void>;
}

/** 与 `rabbitmq-client` `Consumer` 兼容的最小接口。 */
export interface RabbitConsumerLike {
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  close(): Promise<void>;
}

/** 与 `rabbitmq-client` `ConsumerProps` 兼容的消费者配置。 */
export interface RabbitConsumerPropsLike {
  readonly queue: string;
  readonly queueOptions?: Omit<RabbitQueueDeclareParams, "queue">;
  readonly qos?: {
    readonly prefetchCount?: number;
    readonly prefetchSize?: number;
    readonly global?: boolean;
  };
  readonly concurrency?: number;
  readonly requeue?: boolean;
  readonly exchanges?: readonly RabbitExchangeDeclareParams[];
  readonly queueBindings?: readonly RabbitQueueBindParams[];
}

/** 与 `rabbitmq-client` `PublisherProps` 兼容的发布者配置。 */
export interface RabbitPublisherPropsLike {
  readonly confirm?: boolean;
  readonly maxAttempts?: number;
  readonly exchanges?: readonly RabbitExchangeDeclareParams[];
  readonly queues?: readonly RabbitQueueDeclareParams[];
  readonly queueBindings?: readonly RabbitQueueBindParams[];
}

/** 与 `rabbitmq-client` `Channel`（由 `connection.acquire()` 返回）兼容的最小低层通道接口。 */
export interface RabbitChannelLike {
  basicGet(params: {
    readonly queue: string;
    readonly noAck?: boolean;
  }): Promise<RabbitAsyncMessageLike | undefined>;
  basicAck(params: {
    readonly deliveryTag: number;
    readonly multiple?: boolean;
  }): void | Promise<void>;
  basicNack(params: {
    readonly deliveryTag: number;
    readonly multiple?: boolean;
    readonly requeue?: boolean;
  }): void | Promise<void>;
  close(): Promise<void>;
}

/** 与 `rabbitmq-client` `Connection` 兼容的最小连接接口。 */
export interface RabbitConnectionLike {
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  exchangeDeclare(params: RabbitExchangeDeclareParams): Promise<unknown>;
  queueDeclare(params: RabbitQueueDeclareParams): Promise<{
    readonly queue: string;
    readonly messageCount: number;
    readonly consumerCount: number;
  }>;
  queueBind(params: RabbitQueueBindParams): Promise<unknown>;
  queuePurge(params: { readonly queue: string }): Promise<{ readonly messageCount: number }>;
  createPublisher(props?: RabbitPublisherPropsLike): RabbitPublisherLike;
  createConsumer(
    props: RabbitConsumerPropsLike,
    handler: (msg: RabbitAsyncMessageLike) => Promise<number | void> | number | void,
  ): RabbitConsumerLike;
  acquire(): Promise<RabbitChannelLike>;
  close(): Promise<void>;
}

/** 与 `rabbitmq-client` 模块导出兼容的最小接口（不强依赖安装包类型）。 */
export interface RabbitMQClientModuleLike {
  readonly Connection: new (options?: string | Record<string, unknown>) => RabbitConnectionLike;
  readonly ConsumerStatus?: RabbitConsumerStatusLike;
}

/** RabbitMQ 延迟投递策略。 */
export type RabbitMQDelayStrategy = "none" | "x-delayed-message" | "ttl-dlx";

/** `RabbitMQQueueDriver` 配置项。 */
export interface RabbitMQQueueDriverOptions {
  /** AMQP Broker 连接串（例如 `"amqp://guest:guest@127.0.0.1:5672"`）。 */
  readonly url?: string;
  /** 透传给 `new Connection(connectionOptions)` 的附加配置（例如重连退避、TLS、心跳等）。 */
  readonly connectionOptions?: Readonly<Record<string, unknown>>;
  /**
   * 外部注入的 `rabbitmq-client` `Connection` 实例，用于复用应用已有连接。
   * 遵循严格所有权边界：默认 `ownsConnection = false`，`driver.close()` 不会关闭外部传入的共享连接。
   */
  readonly connection?: RabbitConnectionLike;
  /** 直接注入 `{ Connection, ConsumerStatus? }` 替代动态 `import("rabbitmq-client")`，便于无 Broker 单测。 */
  readonly rabbitmqClient?: RabbitMQClientModuleLike;
  /** 自定义异步加载器（用于测试缺失可选 peer 等场景）。 */
  readonly loader?: () => Promise<RabbitMQClientModuleLike>;
  /** 物理队列与交换机名称前缀，默认 `"sunx"`。 */
  readonly prefix?: string;
  /**
   * 延迟投递策略，默认 `"none"`：
   * - `"none"`：`capabilities.delay = false`，入队传 `delayMs > 0` 立即报 `QueueCapabilityError`；
   * - `"x-delayed-message"`：使用 RabbitMQ Delayed Message Exchange 插件；
   * - `"ttl-dlx"`：使用延迟等待队列的 `expiration` + DLX 回流主队列。
   */
  readonly delayStrategy?: RabbitMQDelayStrategy;
  /**
   * 队列最大优先级（AMQP `x-max-priority`，0–255），默认 `0`（不启用优先级，`capabilities.priority = false`）。
   * 设为大于 0 时自动声明 `x-max-priority` 并启用 `capabilities.priority = true`。
   */
  readonly maxPriority?: number;
  /** 队列与消息是否持久化，默认 `true`。 */
  readonly durable?: boolean;
  /** 是否在托管 `Publisher` 上启用 Publisher Confirms，默认 `true`（确保 Broker 确认落盘后再返回成功）。 */
  readonly confirm?: boolean;
  /** 托管 `Publisher` 发送遇到临时断线/通道异常时的最大自动尝试次数，默认 `2`。 */
  readonly publishMaxAttempts?: number;
  /** 可选错误回调，用于接收 `Connection` / `Consumer` 后台重连或异步通道错误日志。 */
  readonly onError?: (error: unknown) => void;
  /** 进程内缓存死信元信息（失败原因/时间/尝试次数）的最大条数，默认 `10_000`；超出后按插入顺序淘汰最旧项。 */
  readonly maxDeadLetterMeta?: number;
  /** 可注入时钟。 */
  readonly clock?: QueueClock;
}

/** 通过 `EnqueueOptions.driverOptions` 透传给 RabbitMQ 的专有逃生口选项。 */
export interface RabbitMQEnqueueDriverOptions {
  readonly exchange?: string;
  readonly routingKey?: string;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly persistent?: boolean;
}

interface WireEnvelope {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  readonly backoff?: DriverJobEnvelope["backoff"];
  readonly timeout?: number;
  readonly createdAt: number;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
}

interface DeadLetterMeta {
  readonly queue: string;
  readonly reason: string;
  readonly failedAt: number;
  readonly attempts: number;
}

interface QueueCounters {
  active: number;
  completed: number;
  failed: number;
}

interface RabbitConsumerRuntime {
  readonly queue: string;
  readonly concurrency: number;
  readonly handler: (delivery: DriverDelivery) => Promise<void>;
  consumer?: RabbitConsumerLike;
  paused: boolean;
  closed: boolean;
  readonly activePromises: Set<Promise<void>>;
}

const decoder = new TextDecoder();

/**
 * RabbitMQ（AMQP 0-9-1）队列驱动适配器（子路径 `@sunxjs/queue/rabbitmq`，可选 peer `rabbitmq-client >=4.0.0`）。
 *
 * 相比传统底层客户端，直接利用 `rabbitmq-client` 的原生生产级能力：
 * - 自动断线重连（指数退避）、拓扑自动重建与消费者自动重订阅；
 * - 托管 `Publisher` 默认启用 Publisher Confirms（`confirm: true`）与发送重试；
 * - 每个 `Consumer` 独占独立 Channel 与 QoS `prefetchCount`，互不干扰；
 * - DLQ 巡检与重放通过 `connection.acquire()` 获取独立短生命周期 Channel 并在 `finally` 及时关闭；
 * - 支持通过 `options.connection` 复用外部共享 `Connection` 实例（严格所有权边界，不误关共享连接）。
 */
export class RabbitMQQueueDriver implements QueueDriver {
  readonly name = "rabbitmq";
  readonly capabilities: QueueDriverCapabilities;

  readonly #options: RabbitMQQueueDriverOptions;
  readonly #prefix: string;
  readonly #delayStrategy: RabbitMQDelayStrategy;
  readonly #maxPriority: number;
  readonly #durable: boolean;
  readonly #confirm: boolean;
  readonly #publishMaxAttempts: number;
  readonly #maxDeadLetterMeta: number;
  readonly #clock: QueueClock;

  #connection?: RabbitConnectionLike;
  #ownsConnection = false;
  #connectionPromise?: Promise<RabbitConnectionLike>;
  #publisher?: RabbitPublisherLike;
  #consumerStatus: RabbitConsumerStatusLike = RABBITMQ_CONSUMER_STATUS;
  #closed = false;

  readonly #assertedQueues = new Set<string>();
  readonly #pausedQueues = new Set<string>();
  readonly #consumers = new Set<RabbitConsumerRuntime>();
  readonly #counters = new Map<string, QueueCounters>();
  readonly #dlqMeta = new Map<string, DeadLetterMeta>();

  constructor(options: RabbitMQQueueDriverOptions = {}) {
    if (!isNonArrayObject(options)) {
      throw new QueueConfigurationError("RabbitMQQueueDriver options must be an object.");
    }
    if (
      options.prefix !== undefined &&
      (typeof options.prefix !== "string" || options.prefix.trim() === "")
    ) {
      throw new QueueConfigurationError("RabbitMQQueueDriver prefix must be a non-empty string.");
    }
    const delayStrategy = options.delayStrategy ?? "none";
    if (
      delayStrategy !== "none" &&
      delayStrategy !== "x-delayed-message" &&
      delayStrategy !== "ttl-dlx"
    ) {
      throw new QueueConfigurationError(
        'RabbitMQQueueDriver delayStrategy must be "none", "x-delayed-message", or "ttl-dlx".',
      );
    }
    const maxPriority =
      options.maxPriority === undefined
        ? 0
        : assertInteger(options.maxPriority, 0, 255, "maxPriority");
    const durable =
      options.durable === undefined ? true : assertBoolean(options.durable, "durable");
    const confirm =
      options.confirm === undefined ? true : assertBoolean(options.confirm, "confirm");
    const publishMaxAttempts =
      options.publishMaxAttempts === undefined
        ? 2
        : assertInteger(options.publishMaxAttempts, 1, 100, "publishMaxAttempts");
    const maxDeadLetterMeta =
      options.maxDeadLetterMeta === undefined
        ? 10_000
        : assertInteger(options.maxDeadLetterMeta, 1, Number.MAX_SAFE_INTEGER, "maxDeadLetterMeta");
    if (options.onError !== undefined && typeof options.onError !== "function") {
      throw new QueueConfigurationError("RabbitMQQueueDriver onError must be a function.");
    }

    this.#options = options;
    this.#prefix = options.prefix ?? "sunx";
    this.#delayStrategy = delayStrategy;
    this.#maxPriority = maxPriority;
    this.#durable = durable;
    this.#confirm = confirm;
    this.#publishMaxAttempts = publishMaxAttempts;
    this.#maxDeadLetterMeta = maxDeadLetterMeta;
    this.#clock = options.clock ?? systemQueueClock;

    this.capabilities = Object.freeze({
      delay: delayStrategy !== "none",
      priority: maxPriority > 0,
      deduplication: false,
      jobLookup: false,
      deadLetter: true,
      stats: true,
      nativeRetry: false,
    });
  }

  /** 返回当前驱动是否拥有并负责关闭底层 `Connection`（供诊断与测试校验）。 */
  get ownsConnection(): boolean {
    return this.#ownsConnection;
  }

  async enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult> {
    this.#assertOpen();
    if (job.delayMs > 0 && !this.capabilities.delay) {
      throw new QueueCapabilityError(this.name, "delay", job.queue);
    }
    if (job.priority !== undefined && !this.capabilities.priority) {
      throw new QueueCapabilityError(this.name, "priority", job.queue);
    }
    if (job.deduplicationKey !== undefined) {
      throw new QueueCapabilityError(this.name, "deduplication", job.queue);
    }

    const connection = await this.#ensureTopology(job.queue);
    const publisher = this.#ensurePublisher(connection);
    const wire: WireEnvelope = {
      id: job.id,
      queue: job.queue,
      name: job.name,
      payload: job.payload,
      headers: job.headers,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      ...(job.priority === undefined ? {} : { priority: job.priority }),
      ...(job.backoff === undefined ? {} : { backoff: job.backoff }),
      ...(job.timeout === undefined ? {} : { timeout: job.timeout }),
      createdAt: job.createdAt,
      ...(job.driverOptions === undefined ? {} : { driverOptions: job.driverOptions }),
    };

    try {
      await this.#publishWire(publisher, wire, job.delayMs);
      return Object.freeze({ id: job.id, deduplicated: false });
    } catch (cause) {
      if (cause instanceof QueueCapabilityError) throw cause;
      throw new QueueDriverError(
        `RabbitMQ failed to publish job "${job.name}" to queue "${job.queue}".`,
        {
          driver: this.name,
          operation: "enqueue",
          queue: job.queue,
          cause,
        },
      );
    }
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    const results: DriverEnqueueResult[] = [];
    for (const job of jobs) {
      results.push(await this.enqueue(job));
    }
    return Object.freeze(results);
  }

  async consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription> {
    this.#assertOpen();
    const concurrency = Math.max(1, options.concurrency);
    const runtime: RabbitConsumerRuntime = {
      queue,
      concurrency,
      handler,
      paused: this.#pausedQueues.has(queue),
      closed: false,
      activePromises: new Set(),
    };
    this.#consumers.add(runtime);

    if (!runtime.paused) {
      await this.#attachConsumer(runtime);
    }

    return {
      pause: async () => {
        if (runtime.closed || runtime.paused) return;
        runtime.paused = true;
        await this.#detachConsumer(runtime);
      },
      resume: async () => {
        if (runtime.closed || !runtime.paused) return;
        runtime.paused = false;
        if (!this.#pausedQueues.has(queue)) {
          await this.#attachConsumer(runtime);
        }
      },
      close: async () => {
        if (runtime.closed) return;
        runtime.closed = true;
        this.#consumers.delete(runtime);
        await this.#detachConsumer(runtime);
        if (runtime.activePromises.size > 0) {
          await Promise.allSettled([...runtime.activePromises]);
        }
      },
    };
  }

  async getStats(queue: string): Promise<QueueStats> {
    const connection = await this.#ensureTopology(queue);
    const mainInfo = await connection.queueDeclare({
      queue: this.#mainQueue(queue),
      passive: true,
    });
    const dlqInfo = await connection.queueDeclare({ queue: this.#dlqQueue(queue), passive: true });
    let delayed = 0;
    if (this.#delayStrategy === "ttl-dlx") {
      const delayInfo = await connection.queueDeclare({
        queue: this.#delayQueue(queue),
        passive: true,
      });
      delayed = delayInfo.messageCount;
    }
    const counters = this.#queueCounters(queue);
    return Object.freeze({
      queue,
      waiting: mainInfo.messageCount,
      delayed,
      active: counters.active,
      completed: counters.completed,
      failed: counters.failed,
      deadLettered: dlqInfo.messageCount,
      paused: this.#pausedQueues.has(queue),
    });
  }

  async listDeadLetters(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    const { limit, offset } = normalizeListDeadLettersOptions(options);
    const connection = await this.#ensureTopology(queue);
    const dlqName = this.#dlqQueue(queue);

    // 独立短生命周期 Channel 巡检 DLQ：逐条 basicGet 后在 finally 统一 basicNack(requeue=true) 归还队列
    const ch = await connection.acquire();
    const fetched: RabbitAsyncMessageLike[] = [];
    const records: DriverDeadLetterRecord[] = [];
    const targetCount = offset + limit;

    try {
      while (fetched.length < targetCount) {
        const msg = await ch.basicGet({ queue: dlqName, noAck: false });
        if (!msg) break;
        fetched.push(msg);
        const wire = this.#decodeMessage(msg, queue);
        if (!wire) continue;
        const meta = this.#dlqMeta.get(wire.id);
        records.push(
          Object.freeze({
            id: wire.id,
            queue,
            name: wire.name,
            payload: wire.payload,
            headers: wire.headers,
            attempts: meta?.attempts ?? Math.max(1, wire.attempt),
            maxAttempts: wire.maxAttempts,
            reason:
              meta?.reason ??
              String(msg.headers?.["x-sunx-failed-reason"] ?? "Dead-lettered by broker"),
            failedAt: meta?.failedAt ?? this.#clock.now(),
            createdAt: wire.createdAt,
          }),
        );
      }
    } finally {
      for (const msg of fetched) {
        await ch.basicNack({ deliveryTag: msg.deliveryTag, multiple: false, requeue: true });
      }
      await ch.close().catch(() => {});
    }

    return Object.freeze(records.slice(offset, offset + limit));
  }

  async replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    const connection = await this.#ensureTopology(queue);
    const publisher = this.#ensurePublisher(connection);
    const dlqName = this.#dlqQueue(queue);
    const ch = await connection.acquire();
    const nonMatching: RabbitAsyncMessageLike[] = [];
    let replayed = false;

    try {
      while (true) {
        const msg = await ch.basicGet({ queue: dlqName, noAck: false });
        if (!msg) break;
        const wire = this.#decodeMessage(msg, queue);
        if (wire && wire.id === id) {
          const resetWire: WireEnvelope = {
            ...wire,
            attempt: 0,
          };
          // 先通过确认发布者重新投递回主队列，再 basicAck 删除 DLQ 原消息
          await this.#publishWire(publisher, resetWire, 0);
          await ch.basicAck({ deliveryTag: msg.deliveryTag, multiple: false });
          this.#dlqMeta.delete(id);
          replayed = true;
          break;
        }
        nonMatching.push(msg);
      }
    } finally {
      for (const msg of nonMatching) {
        await ch.basicNack({ deliveryTag: msg.deliveryTag, multiple: false, requeue: true });
      }
      await ch.close().catch(() => {});
    }

    return replayed;
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    const connection = await this.#ensureTopology(queue);
    const result = await connection.queuePurge({ queue: this.#dlqQueue(queue) });
    // 同步清理已清空队列的进程内死信元信息缓存，避免内存泄漏
    for (const [id, meta] of this.#dlqMeta) {
      if (meta.queue === queue) {
        this.#dlqMeta.delete(id);
      }
    }
    return result.messageCount;
  }

  async pause(queue: string): Promise<void> {
    this.#pausedQueues.add(queue);
    for (const consumer of this.#consumers) {
      if (consumer.queue === queue && !consumer.closed) {
        await this.#detachConsumer(consumer);
      }
    }
  }

  async resume(queue: string): Promise<void> {
    this.#pausedQueues.delete(queue);
    for (const consumer of this.#consumers) {
      if (consumer.queue === queue && !consumer.closed && !consumer.paused) {
        await this.#attachConsumer(consumer);
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    const consumers = [...this.#consumers];
    this.#consumers.clear();
    const pending: Promise<void>[] = [];
    for (const consumer of consumers) {
      consumer.closed = true;
      await this.#detachConsumer(consumer).catch(() => {});
      for (const promise of consumer.activePromises) pending.push(promise);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }

    if (this.#publisher) {
      const pub = this.#publisher;
      this.#publisher = undefined;
      await pub.close().catch(() => {});
    }
    if (this.#ownsConnection && this.#connection) {
      const conn = this.#connection;
      this.#connection = undefined;
      await conn.close().catch(() => {});
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new QueueStoppedError("RabbitMQQueueDriver has been closed.");
    }
  }

  #mainQueue(queue: string): string {
    return `${this.#prefix}.${queue}`;
  }

  #dlxExchange(queue: string): string {
    return `${this.#prefix}.${queue}.dlx`;
  }

  #dlqQueue(queue: string): string {
    return `${this.#prefix}.${queue}.dlq`;
  }

  #delayedExchange(queue: string): string {
    return `${this.#prefix}.${queue}.delayed`;
  }

  #delayQueue(queue: string): string {
    return `${this.#prefix}.${queue}.delay`;
  }

  #queueCounters(queue: string): QueueCounters {
    let counters = this.#counters.get(queue);
    if (!counters) {
      counters = { active: 0, completed: 0, failed: 0 };
      this.#counters.set(queue, counters);
    }
    return counters;
  }

  /** 将 Sunx 优先级（数值越小优先级越高）转换为 AMQP 优先级（0..maxPriority，数值越大优先级越高）。 */
  #mapAmqpPriority(priority: number | undefined): number | undefined {
    if (this.#maxPriority === 0) return undefined;
    if (priority === undefined) return 0;
    return Math.max(0, Math.min(this.#maxPriority, this.#maxPriority - priority));
  }

  #mainQueueArguments(queue: string): Record<string, unknown> {
    return {
      "x-dead-letter-exchange": this.#dlxExchange(queue),
      "x-dead-letter-routing-key": queue,
      ...(this.#maxPriority > 0 ? { "x-max-priority": this.#maxPriority } : {}),
    };
  }

  async #publishWire(
    publisher: RabbitPublisherLike,
    wire: WireEnvelope,
    delayMs: number,
  ): Promise<void> {
    const driverOpts = (wire.driverOptions ?? {}) as RabbitMQEnqueueDriverOptions;
    const amqpPriority = this.#mapAmqpPriority(wire.priority);
    const baseHeaders: Record<string, unknown> = {
      ...wire.headers,
      ...(isRecord(driverOpts.headers) ? driverOpts.headers : {}),
      "x-sunx-job-name": wire.name,
      "x-sunx-attempt": wire.attempt,
    };

    const baseEnvelope: RabbitEnvelopeLike = {
      durable: driverOpts.persistent ?? this.#durable,
      messageId: wire.id,
      contentType: "application/json",
      headers: baseHeaders,
      ...(amqpPriority === undefined ? {} : { priority: amqpPriority }),
    };

    // 逃生口：显式指定 AMQP exchange 时按自定义交换机 + 路由键发布
    if (typeof driverOpts.exchange === "string" && driverOpts.exchange.length > 0) {
      const routingKey =
        typeof driverOpts.routingKey === "string" ? driverOpts.routingKey : wire.queue;
      await publisher.send({ ...baseEnvelope, exchange: driverOpts.exchange, routingKey }, wire);
      return;
    }

    if (delayMs > 0) {
      if (this.#delayStrategy === "x-delayed-message") {
        await publisher.send(
          {
            ...baseEnvelope,
            exchange: this.#delayedExchange(wire.queue),
            routingKey: wire.queue,
            headers: { ...baseHeaders, "x-delay": delayMs },
          },
          wire,
        );
        return;
      }
      if (this.#delayStrategy === "ttl-dlx") {
        await publisher.send(
          {
            ...baseEnvelope,
            routingKey: this.#delayQueue(wire.queue),
            expiration: String(delayMs),
          },
          wire,
        );
        return;
      }
      throw new QueueCapabilityError(this.name, "delay", wire.queue);
    }

    await publisher.send({ ...baseEnvelope, routingKey: this.#mainQueue(wire.queue) }, wire);
  }

  /**
   * 兼容 `rabbitmq-client` 自动解析 JSON 对象、`string` 以及原始 `Uint8Array` / `Buffer` 的消息体解码。
   */
  #decodeMessage(msg: RabbitAsyncMessageLike, queue: string): WireEnvelope | undefined {
    try {
      let rawValue: unknown = msg.body;
      if (rawValue instanceof Uint8Array) {
        rawValue = JSON.parse(decoder.decode(rawValue));
      } else if (typeof rawValue === "string") {
        rawValue = JSON.parse(rawValue);
      }
      if (!isRecord(rawValue)) return undefined;
      const raw = rawValue as Partial<WireEnvelope>;
      if (
        typeof raw.id !== "string" ||
        typeof raw.name !== "string" ||
        typeof raw.payload !== "string"
      ) {
        return undefined;
      }
      return {
        id: raw.id,
        queue: raw.queue ?? queue,
        name: raw.name,
        payload: raw.payload,
        headers: isRecord(raw.headers)
          ? (raw.headers as Record<string, string>)
          : Object.freeze({}),
        attempt: typeof raw.attempt === "number" ? raw.attempt : 0,
        maxAttempts: typeof raw.maxAttempts === "number" ? raw.maxAttempts : 1,
        ...(raw.priority === undefined ? {} : { priority: raw.priority }),
        ...(raw.backoff === undefined ? {} : { backoff: raw.backoff }),
        ...(raw.timeout === undefined ? {} : { timeout: raw.timeout }),
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : this.#clock.now(),
        ...(raw.driverOptions === undefined ? {} : { driverOptions: raw.driverOptions }),
      };
    } catch {
      return undefined;
    }
  }

  async #attachConsumer(runtime: RabbitConsumerRuntime): Promise<void> {
    if (runtime.consumer !== undefined || runtime.closed) return;
    const connection = await this.#ensureTopology(runtime.queue);
    const publisher = this.#ensurePublisher(connection);

    const exchanges: RabbitExchangeDeclareParams[] = [
      { exchange: this.#dlxExchange(runtime.queue), type: "direct", durable: this.#durable },
    ];
    const queueBindings: RabbitQueueBindParams[] = [];

    if (this.#delayStrategy === "x-delayed-message") {
      exchanges.push({
        exchange: this.#delayedExchange(runtime.queue),
        type: "x-delayed-message",
        durable: this.#durable,
        arguments: { "x-delayed-type": "direct" },
      });
      queueBindings.push({
        exchange: this.#delayedExchange(runtime.queue),
        routingKey: runtime.queue,
      });
    }

    const consumer = connection.createConsumer(
      {
        queue: this.#mainQueue(runtime.queue),
        queueOptions: {
          durable: this.#durable,
          arguments: this.#mainQueueArguments(runtime.queue),
        },
        qos: { prefetchCount: runtime.concurrency },
        concurrency: runtime.concurrency,
        requeue: false,
        exchanges,
        ...(queueBindings.length > 0 ? { queueBindings } : {}),
      },
      (msg) => this.#handleMessage(publisher, runtime, msg),
    );
    consumer.on?.("error", (err) => this.#reportError(err));
    runtime.consumer = consumer;
  }

  async #detachConsumer(runtime: RabbitConsumerRuntime): Promise<void> {
    const consumer = runtime.consumer;
    if (!consumer) return;
    runtime.consumer = undefined;
    await consumer.close();
  }

  async #handleMessage(
    publisher: RabbitPublisherLike,
    runtime: RabbitConsumerRuntime,
    msg: RabbitAsyncMessageLike,
  ): Promise<number> {
    const wire = this.#decodeMessage(msg, runtime.queue);
    if (!wire) {
      // 无法解析的损坏消息直接 DROP（basicNack requeue=false），路由到 DLX 避免毒丸死循环
      return this.#consumerStatus.DROP;
    }

    const counters = this.#queueCounters(runtime.queue);
    counters.active += 1;
    const attempt = wire.attempt + 1;
    let settled = false;
    let status: number = this.#consumerStatus.ACK;

    const recordDeadLetter = (reason: string): void => {
      this.#dlqMeta.delete(wire.id);
      this.#dlqMeta.set(wire.id, {
        queue: runtime.queue,
        reason,
        failedAt: this.#clock.now(),
        attempts: attempt,
      });
      while (this.#dlqMeta.size > this.#maxDeadLetterMeta) {
        const oldestKey = this.#dlqMeta.keys().next().value;
        if (oldestKey === undefined) break;
        this.#dlqMeta.delete(oldestKey);
      }
    };

    const delivery: DriverDelivery = Object.freeze({
      id: wire.id,
      queue: runtime.queue,
      name: wire.name,
      payload: wire.payload,
      headers: wire.headers,
      attempt,
      maxAttempts: wire.maxAttempts,
      ...(wire.priority === undefined ? {} : { priority: wire.priority }),
      ...(wire.backoff === undefined ? {} : { backoff: wire.backoff }),
      ...(wire.timeout === undefined ? {} : { timeout: wire.timeout }),
      createdAt: wire.createdAt,
      ...(wire.driverOptions === undefined ? {} : { driverOptions: wire.driverOptions }),
      ack: async () => {
        if (settled) return;
        settled = true;
        counters.active = Math.max(0, counters.active - 1);
        counters.completed += 1;
        status = this.#consumerStatus.ACK;
      },
      nack: async (options: DriverNackOptions) => {
        if (settled) return;
        settled = true;
        counters.active = Math.max(0, counters.active - 1);
        const reason = options.reason ?? "Job failed";

        if (options.requeue) {
          const delayMs = Math.max(0, options.delayMs ?? 0);
          const nextWire: WireEnvelope = { ...wire, attempt };
          // 先通过确认发布者重发递增后的信封，再返回 ACK 确认旧消息，确保重试次数准确且不丢消息
          await this.#publishWire(publisher, nextWire, delayMs);
          status = this.#consumerStatus.ACK;
          return;
        }

        counters.failed += 1;
        if (options.deadLetter) {
          recordDeadLetter(reason);
          // 返回 ConsumerStatus.DROP 触发协议级 basicNack(requeue=false) → x-dead-letter-exchange → DLQ
          status = this.#consumerStatus.DROP;
        } else {
          status = this.#consumerStatus.ACK;
        }
      },
    });

    const execution = Promise.resolve()
      .then(() => runtime.handler(delivery))
      .catch(async (cause) => {
        if (!settled) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: errorMessage(cause),
            error: cause,
          });
        }
      })
      .finally(() => {
        runtime.activePromises.delete(execution);
      });

    runtime.activePromises.add(execution);
    await execution;
    return status;
  }

  #ensurePublisher(connection: RabbitConnectionLike): RabbitPublisherLike {
    if (!this.#publisher) {
      this.#publisher = connection.createPublisher({
        confirm: this.#confirm,
        maxAttempts: this.#publishMaxAttempts,
      });
    }
    return this.#publisher;
  }

  async #getConnection(): Promise<RabbitConnectionLike> {
    if (this.#connection) return this.#connection;
    if (!this.#connectionPromise) {
      this.#connectionPromise = (async () => {
        if (this.#options.connection) {
          this.#connection = this.#options.connection;
          this.#ownsConnection = false;
          return this.#connection;
        }

        const mod = await this.#loadRabbitMQClient();
        if (mod.ConsumerStatus) {
          this.#consumerStatus = mod.ConsumerStatus;
        }
        const url = this.#options.url ?? "amqp://localhost";
        const connOptions = this.#options.connectionOptions
          ? { url, ...this.#options.connectionOptions }
          : url;

        let connection: RabbitConnectionLike;
        try {
          connection = new mod.Connection(connOptions);
        } catch (cause) {
          throw new QueueDriverError(`Failed to connect to RabbitMQ broker at "${url}".`, {
            driver: this.name,
            operation: "connect",
            cause,
          });
        }
        connection.on?.("error", (err) => this.#reportError(err));
        this.#connection = connection;
        this.#ownsConnection = true;
        return connection;
      })().catch((cause) => {
        this.#connectionPromise = undefined;
        throw cause;
      });
    }
    return this.#connectionPromise;
  }

  async #ensureTopology(queue: string): Promise<RabbitConnectionLike> {
    const connection = await this.#getConnection();
    if (this.#assertedQueues.has(queue)) return connection;

    const mainQueue = this.#mainQueue(queue);
    const dlx = this.#dlxExchange(queue);
    const dlq = this.#dlqQueue(queue);

    try {
      // 1. 死信交换机 + 死信队列
      await connection.exchangeDeclare({ exchange: dlx, type: "direct", durable: this.#durable });
      await connection.queueDeclare({ queue: dlq, durable: this.#durable });
      await connection.queueBind({ queue: dlq, exchange: dlx, routingKey: queue });

      // 2. 主任务队列（绑定 DLX，按需启用 x-max-priority）
      await connection.queueDeclare({
        queue: mainQueue,
        durable: this.#durable,
        arguments: this.#mainQueueArguments(queue),
      });

      // 3. 按策略声明延迟拓扑
      if (this.#delayStrategy === "x-delayed-message") {
        const delayedEx = this.#delayedExchange(queue);
        await connection.exchangeDeclare({
          exchange: delayedEx,
          type: "x-delayed-message",
          durable: this.#durable,
          arguments: { "x-delayed-type": "direct" },
        });
        await connection.queueBind({ queue: mainQueue, exchange: delayedEx, routingKey: queue });
      } else if (this.#delayStrategy === "ttl-dlx") {
        await connection.queueDeclare({
          queue: this.#delayQueue(queue),
          durable: this.#durable,
          arguments: {
            "x-dead-letter-exchange": "",
            "x-dead-letter-routing-key": mainQueue,
          },
        });
      }
    } catch (cause) {
      throw new QueueDriverError(`Failed to declare RabbitMQ topology for queue "${queue}".`, {
        driver: this.name,
        operation: "topology",
        queue,
        cause,
      });
    }

    this.#assertedQueues.add(queue);
    return connection;
  }

  async #loadRabbitMQClient(): Promise<RabbitMQClientModuleLike> {
    if (this.#options.rabbitmqClient) return this.#options.rabbitmqClient;
    try {
      if (this.#options.loader) {
        return await this.#options.loader();
      }
      const specifier: string = "rabbitmq-client";
      return (await import(specifier)) as unknown as RabbitMQClientModuleLike;
    } catch (cause) {
      throw new QueueConfigurationError(
        'Optional peer dependency "rabbitmq-client" could not be loaded. Install it with "bun add rabbitmq-client" or pass options.rabbitmqClient / options.connection.',
        { cause },
      );
    }
  }

  #reportError(error: unknown): void {
    try {
      this.#options.onError?.(error);
    } catch {
      // 隔离外部错误回调异常
    }
  }
}
