import { QueueCapabilityError, QueueConfigurationError, QueueDriverError } from "../../errors.ts";
import { isRecord } from "../../options/validation.ts";
import {
  RABBITMQ_CONSUMER_STATUS,
  type RabbitConsumerStatusLike,
  type RabbitEnvelopeLike,
  type RabbitPublisherLike,
  type RabbitConnectionLike,
  type RabbitMQClientModuleLike,
  type RabbitMQDelayStrategy,
  type RabbitMQQueueDriverOptions,
  type RabbitMQEnqueueDriverOptions,
  type WireEnvelope,
} from "./types.ts";

interface RabbitBrokerHost {
  readonly name: "rabbitmq";
  readonly options: RabbitMQQueueDriverOptions;
  readonly prefix: string;
  readonly delayStrategy: RabbitMQDelayStrategy;
  readonly maxPriority: number;
  readonly durable: boolean;
  readonly confirm: boolean;
  readonly publishMaxAttempts: number;
}

export class RabbitBroker {
  constructor(private readonly host: RabbitBrokerHost) {}

  #connection?: RabbitConnectionLike;
  ownsConnection = false;
  #connectionPromise?: Promise<RabbitConnectionLike>;
  #publisher?: RabbitPublisherLike;
  consumerStatus: RabbitConsumerStatusLike = RABBITMQ_CONSUMER_STATUS;

  readonly #assertedQueues = new Set<string>();

  mainQueue(queue: string): string {
    return `${this.host.prefix}.${queue}`;
  }

  dlxExchange(queue: string): string {
    return `${this.host.prefix}.${queue}.dlx`;
  }

  dlqQueue(queue: string): string {
    return `${this.host.prefix}.${queue}.dlq`;
  }

  delayedExchange(queue: string): string {
    return `${this.host.prefix}.${queue}.delayed`;
  }

  delayQueue(queue: string): string {
    return `${this.host.prefix}.${queue}.delay`;
  }

  /** 将 Sunx 优先级（数值越小优先级越高）转换为 AMQP 优先级（0..maxPriority，数值越大优先级越高）。 */
  #mapAmqpPriority(priority: number | undefined): number | undefined {
    if (this.host.maxPriority === 0) return undefined;
    if (priority === undefined) return 0;
    return Math.max(0, Math.min(this.host.maxPriority, this.host.maxPriority - priority));
  }

  mainQueueArguments(queue: string): Record<string, unknown> {
    return {
      "x-dead-letter-exchange": this.dlxExchange(queue),
      "x-dead-letter-routing-key": queue,
      ...(this.host.maxPriority > 0 ? { "x-max-priority": this.host.maxPriority } : {}),
    };
  }

  async publishWire(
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
      durable: driverOpts.persistent ?? this.host.durable,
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
      if (this.host.delayStrategy === "x-delayed-message") {
        await publisher.send(
          {
            ...baseEnvelope,
            exchange: this.delayedExchange(wire.queue),
            routingKey: wire.queue,
            headers: { ...baseHeaders, "x-delay": delayMs },
          },
          wire,
        );
        return;
      }
      if (this.host.delayStrategy === "ttl-dlx") {
        await publisher.send(
          {
            ...baseEnvelope,
            routingKey: this.delayQueue(wire.queue),
            expiration: String(delayMs),
          },
          wire,
        );
        return;
      }
      throw new QueueCapabilityError(this.host.name, "delay", wire.queue);
    }

    await publisher.send({ ...baseEnvelope, routingKey: this.mainQueue(wire.queue) }, wire);
  }

  ensurePublisher(connection: RabbitConnectionLike): RabbitPublisherLike {
    if (!this.#publisher) {
      this.#publisher = connection.createPublisher({
        confirm: this.host.confirm,
        maxAttempts: this.host.publishMaxAttempts,
      });
    }
    return this.#publisher;
  }

  async #getConnection(): Promise<RabbitConnectionLike> {
    if (this.#connection) return this.#connection;
    if (!this.#connectionPromise) {
      this.#connectionPromise = (async () => {
        if (this.host.options.connection) {
          this.#connection = this.host.options.connection;
          this.ownsConnection = false;
          return this.#connection;
        }

        const mod = await this.#loadRabbitMQClient();
        if (mod.ConsumerStatus) {
          this.consumerStatus = mod.ConsumerStatus;
        }
        const url = this.host.options.url ?? "amqp://localhost";
        const connOptions = this.host.options.connectionOptions
          ? { url, ...this.host.options.connectionOptions }
          : url;

        let connection: RabbitConnectionLike;
        try {
          connection = new mod.Connection(connOptions);
        } catch (cause) {
          throw new QueueDriverError(`Failed to connect to RabbitMQ broker at "${url}".`, {
            driver: this.host.name,
            operation: "connect",
            cause,
          });
        }
        connection.on?.("error", (err) => this.reportError(err));
        this.#connection = connection;
        this.ownsConnection = true;
        return connection;
      })().catch((cause) => {
        this.#connectionPromise = undefined;
        throw cause;
      });
    }
    return this.#connectionPromise;
  }

  async ensureTopology(queue: string): Promise<RabbitConnectionLike> {
    const connection = await this.#getConnection();
    if (this.#assertedQueues.has(queue)) return connection;

    const mainQueue = this.mainQueue(queue);
    const dlx = this.dlxExchange(queue);
    const dlq = this.dlqQueue(queue);

    try {
      // 1. 死信交换机 + 死信队列
      await connection.exchangeDeclare({
        exchange: dlx,
        type: "direct",
        durable: this.host.durable,
      });
      await connection.queueDeclare({ queue: dlq, durable: this.host.durable });
      await connection.queueBind({ queue: dlq, exchange: dlx, routingKey: queue });

      // 2. 主任务队列（绑定 DLX，按需启用 x-max-priority）
      await connection.queueDeclare({
        queue: mainQueue,
        durable: this.host.durable,
        arguments: this.mainQueueArguments(queue),
      });

      // 3. 按策略声明延迟拓扑
      if (this.host.delayStrategy === "x-delayed-message") {
        const delayedEx = this.delayedExchange(queue);
        await connection.exchangeDeclare({
          exchange: delayedEx,
          type: "x-delayed-message",
          durable: this.host.durable,
          arguments: { "x-delayed-type": "direct" },
        });
        await connection.queueBind({ queue: mainQueue, exchange: delayedEx, routingKey: queue });
      } else if (this.host.delayStrategy === "ttl-dlx") {
        await connection.queueDeclare({
          queue: this.delayQueue(queue),
          durable: this.host.durable,
          arguments: {
            "x-dead-letter-exchange": "",
            "x-dead-letter-routing-key": mainQueue,
          },
        });
      }
    } catch (cause) {
      throw new QueueDriverError(`Failed to declare RabbitMQ topology for queue "${queue}".`, {
        driver: this.host.name,
        operation: "topology",
        queue,
        cause,
      });
    }

    this.#assertedQueues.add(queue);
    return connection;
  }

  async #loadRabbitMQClient(): Promise<RabbitMQClientModuleLike> {
    if (this.host.options.rabbitmqClient) return this.host.options.rabbitmqClient;
    try {
      if (this.host.options.loader) {
        return await this.host.options.loader();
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

  reportError(error: unknown): void {
    try {
      this.host.options.onError?.(error);
    } catch {
      // 隔离外部错误回调异常
    }
  }

  async close(): Promise<void> {
    if (this.#publisher) {
      const pub = this.#publisher;
      this.#publisher = undefined;
      await pub.close().catch(() => {});
    }
    if (this.ownsConnection && this.#connection) {
      const conn = this.#connection;
      this.#connection = undefined;
      await conn.close().catch(() => {});
    }
  }
}
