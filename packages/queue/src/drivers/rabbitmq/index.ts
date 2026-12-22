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
} from "../../contracts.ts";
import {
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
} from "../../errors.ts";
import { assertBoolean, assertInteger } from "../../options/validation.ts";
import { normalizeListDeadLettersOptions } from "../../options/jobs.ts";
import { RabbitBroker } from "./broker.ts";
import type {
  RabbitAsyncMessageLike,
  RabbitExchangeDeclareParams,
  RabbitQueueBindParams,
  RabbitPublisherLike,
  RabbitMQDelayStrategy,
  RabbitMQQueueDriverOptions,
  WireEnvelope,
  DeadLetterMeta,
  QueueCounters,
  RabbitConsumerRuntime,
} from "./types.ts";

export {
  RABBITMQ_CONSUMER_STATUS,
  type RabbitConsumerStatusLike,
  type RabbitAsyncMessageLike,
  type RabbitEnvelopeLike,
  type RabbitExchangeDeclareParams,
  type RabbitQueueDeclareParams,
  type RabbitQueueBindParams,
  type RabbitPublisherLike,
  type RabbitConsumerLike,
  type RabbitConsumerPropsLike,
  type RabbitPublisherPropsLike,
  type RabbitChannelLike,
  type RabbitConnectionLike,
  type RabbitMQClientModuleLike,
  type RabbitMQDelayStrategy,
  type RabbitMQQueueDriverOptions,
  type RabbitMQEnqueueDriverOptions,
} from "./types.ts";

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
  readonly #broker: RabbitBroker;

  readonly name = "rabbitmq";
  readonly capabilities: QueueDriverCapabilities;

  readonly #delayStrategy: RabbitMQDelayStrategy;
  readonly #durable: boolean;
  readonly #maxDeadLetterMeta: number;
  readonly #clock: QueueClock;
  #closed = false;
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

    const prefix = options.prefix ?? "sunx";
    this.#delayStrategy = delayStrategy;
    this.#durable = durable;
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

    this.#broker = new RabbitBroker({
      name: this.name,
      options,
      prefix,
      delayStrategy,
      maxPriority,
      durable,
      confirm,
      publishMaxAttempts,
    });
  }

  /** 返回当前驱动是否拥有并负责关闭底层 `Connection`（供诊断与测试校验）。 */
  get ownsConnection(): boolean {
    return this.#broker.ownsConnection;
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

    const connection = await this.#broker.ensureTopology(job.queue);
    const publisher = this.#broker.ensurePublisher(connection);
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
      await this.#broker.publishWire(publisher, wire, job.delayMs);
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
    const connection = await this.#broker.ensureTopology(queue);
    const mainInfo = await connection.queueDeclare({
      queue: this.#broker.mainQueue(queue),
      passive: true,
    });
    const dlqInfo = await connection.queueDeclare({
      queue: this.#broker.dlqQueue(queue),
      passive: true,
    });
    let delayed = 0;
    if (this.#delayStrategy === "ttl-dlx") {
      const delayInfo = await connection.queueDeclare({
        queue: this.#broker.delayQueue(queue),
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
    const connection = await this.#broker.ensureTopology(queue);
    const dlqName = this.#broker.dlqQueue(queue);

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
    const connection = await this.#broker.ensureTopology(queue);
    const publisher = this.#broker.ensurePublisher(connection);
    const dlqName = this.#broker.dlqQueue(queue);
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
          await this.#broker.publishWire(publisher, resetWire, 0);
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
    const connection = await this.#broker.ensureTopology(queue);
    const result = await connection.queuePurge({ queue: this.#broker.dlqQueue(queue) });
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

    await this.#broker.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new QueueStoppedError("RabbitMQQueueDriver has been closed.");
    }
  }

  #queueCounters(queue: string): QueueCounters {
    let counters = this.#counters.get(queue);
    if (!counters) {
      counters = { active: 0, completed: 0, failed: 0 };
      this.#counters.set(queue, counters);
    }
    return counters;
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
    const connection = await this.#broker.ensureTopology(runtime.queue);
    const publisher = this.#broker.ensurePublisher(connection);

    const exchanges: RabbitExchangeDeclareParams[] = [
      { exchange: this.#broker.dlxExchange(runtime.queue), type: "direct", durable: this.#durable },
    ];
    const queueBindings: RabbitQueueBindParams[] = [];

    if (this.#delayStrategy === "x-delayed-message") {
      exchanges.push({
        exchange: this.#broker.delayedExchange(runtime.queue),
        type: "x-delayed-message",
        durable: this.#durable,
        arguments: { "x-delayed-type": "direct" },
      });
      queueBindings.push({
        exchange: this.#broker.delayedExchange(runtime.queue),
        routingKey: runtime.queue,
      });
    }

    const consumer = connection.createConsumer(
      {
        queue: this.#broker.mainQueue(runtime.queue),
        queueOptions: {
          durable: this.#durable,
          arguments: this.#broker.mainQueueArguments(runtime.queue),
        },
        qos: { prefetchCount: runtime.concurrency },
        concurrency: runtime.concurrency,
        requeue: false,
        exchanges,
        ...(queueBindings.length > 0 ? { queueBindings } : {}),
      },
      (msg) => this.#handleMessage(publisher, runtime, msg),
    );
    consumer.on?.("error", (err) => this.#broker.reportError(err));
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
      return this.#broker.consumerStatus.DROP;
    }

    const counters = this.#queueCounters(runtime.queue);
    counters.active += 1;
    const attempt = wire.attempt + 1;
    let settled = false;
    let status: number = this.#broker.consumerStatus.ACK;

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
        status = this.#broker.consumerStatus.ACK;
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
          await this.#broker.publishWire(publisher, nextWire, delayMs);
          status = this.#broker.consumerStatus.ACK;
          return;
        }

        counters.failed += 1;
        if (options.deadLetter) {
          recordDeadLetter(reason);
          // 返回 ConsumerStatus.DROP 触发协议级 basicNack(requeue=false) → x-dead-letter-exchange → DLQ
          status = this.#broker.consumerStatus.DROP;
        } else {
          status = this.#broker.consumerStatus.ACK;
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
}
