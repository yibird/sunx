import type { DriverDelivery, DriverJobEnvelope, QueueClock } from "../../contracts.ts";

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

export interface WireEnvelope {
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

export interface DeadLetterMeta {
  readonly queue: string;
  readonly reason: string;
  readonly failedAt: number;
  readonly attempts: number;
}

export interface QueueCounters {
  active: number;
  completed: number;
  failed: number;
}

export interface RabbitConsumerRuntime {
  readonly queue: string;
  readonly concurrency: number;
  readonly handler: (delivery: DriverDelivery) => Promise<void>;
  consumer?: RabbitConsumerLike;
  paused: boolean;
  closed: boolean;
  readonly activePromises: Set<Promise<void>>;
}
