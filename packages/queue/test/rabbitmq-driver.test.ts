import { expect, test } from "bun:test";
import {
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
  type DriverJobEnvelope,
} from "../index.ts";
import { RABBITMQ_CONSUMER_STATUS, RabbitMQQueueDriver } from "../src/drivers/rabbitmq/index.ts";
import { createFakeAmqpBroker, FakeQueueClock, flushMicrotasks } from "./helpers.ts";

function makeJob(queue: string, overrides: Partial<DriverJobEnvelope> = {}): DriverJobEnvelope {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    queue,
    name: overrides.name ?? "amqp-job",
    payload: overrides.payload ?? JSON.stringify({ orderId: 101 }),
    headers: overrides.headers ?? { "x-region": "cn" },
    attempt: overrides.attempt ?? 0,
    maxAttempts: overrides.maxAttempts ?? 3,
    delayMs: overrides.delayMs ?? 0,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    ...(overrides.priority === undefined ? {} : { priority: overrides.priority }),
    ...(overrides.deduplicationKey === undefined
      ? {}
      : { deduplicationKey: overrides.deduplicationKey }),
    ...(overrides.backoff === undefined ? {} : { backoff: overrides.backoff }),
    ...(overrides.timeout === undefined ? {} : { timeout: overrides.timeout }),
    ...(overrides.driverOptions === undefined ? {} : { driverOptions: overrides.driverOptions }),
  };
}

test("RabbitMQQueueDriver validates options and exposes honest capabilities", () => {
  expect(() => new RabbitMQQueueDriver(null as never)).toThrow(QueueConfigurationError);
  expect(() => new RabbitMQQueueDriver({ prefix: "" })).toThrow(QueueConfigurationError);
  expect(() => new RabbitMQQueueDriver({ delayStrategy: "magic" as never })).toThrow(
    QueueConfigurationError,
  );
  expect(() => new RabbitMQQueueDriver({ maxPriority: 300 })).toThrow(QueueConfigurationError);
  expect(() => new RabbitMQQueueDriver({ durable: "yes" as never })).toThrow(
    QueueConfigurationError,
  );
  expect(() => new RabbitMQQueueDriver({ confirm: "yes" as never })).toThrow(
    QueueConfigurationError,
  );
  expect(() => new RabbitMQQueueDriver({ publishMaxAttempts: 0 })).toThrow(QueueConfigurationError);
  expect(() => new RabbitMQQueueDriver({ maxDeadLetterMeta: 0 })).toThrow(QueueConfigurationError);
  expect(() => new RabbitMQQueueDriver({ onError: "bad" as never })).toThrow(
    QueueConfigurationError,
  );

  const dNone = new RabbitMQQueueDriver();
  expect(dNone.name).toBe("rabbitmq");
  expect(dNone.capabilities).toEqual({
    delay: false,
    priority: false,
    deduplication: false,
    jobLookup: false,
    deadLetter: true,
    stats: true,
    nativeRetry: false,
  });

  const dFull = new RabbitMQQueueDriver({ delayStrategy: "x-delayed-message", maxPriority: 10 });
  expect(dFull.capabilities).toEqual({
    delay: true,
    priority: true,
    deduplication: false,
    jobLookup: false,
    deadLetter: true,
    stats: true,
    nativeRetry: false,
  });

  expect(RABBITMQ_CONSUMER_STATUS).toEqual({ ACK: 0, REQUEUE: 1, DROP: 2 });
});

test("RabbitMQQueueDriver throws QueueConfigurationError when optional peer rabbitmq-client is missing", async () => {
  const driver = new RabbitMQQueueDriver({
    loader: async () => {
      throw new Error("Cannot find package 'rabbitmq-client'");
    },
  });
  await expect(driver.enqueue(makeJob("orders"))).rejects.toThrow(QueueConfigurationError);

  const defaultDriver = new RabbitMQQueueDriver();
  await expect(defaultDriver.enqueue(makeJob("orders"))).rejects.toThrow(QueueConfigurationError);
});

test("RabbitMQQueueDriver uses rabbitmq-client Publisher (confirm+retries), Consumer (QoS+DLX), acquired DLQ channel, and custom exchange escape hatch", async () => {
  const clock = new FakeQueueClock();
  const broker = createFakeAmqpBroker(clock);
  const reportedErrors: unknown[] = [];

  const driver = new RabbitMQQueueDriver({
    rabbitmqClient: broker.rabbitmqClient,
    url: "amqp://127.0.0.1:5672",
    connectionOptions: { retryLow: 100, retryHigh: 5_000 },
    prefix: "app",
    delayStrategy: "none",
    confirm: true,
    publishMaxAttempts: 3,
    onError: (err) => {
      reportedErrors.push(err);
      if (reportedErrors.length === 2) {
        throw new Error("onError listener boom must be isolated");
      }
    },
    clock,
  });

  // 诚实拒绝不支持的能力
  await expect(driver.enqueue(makeJob("orders", { delayMs: 100 }))).rejects.toThrow(
    QueueCapabilityError,
  );
  await expect(driver.enqueue(makeJob("orders", { priority: 1 }))).rejects.toThrow(
    QueueCapabilityError,
  );
  await expect(driver.enqueue(makeJob("orders", { deduplicationKey: "k1" }))).rejects.toThrow(
    QueueCapabilityError,
  );

  // 逃生口：自定义 exchange + routingKey + headers
  await broker.connection.exchangeDeclare({
    exchange: "orders.topic",
    type: "topic",
    durable: true,
  });
  await driver.enqueue(
    makeJob("orders", {
      id: "custom-1",
      driverOptions: {
        exchange: "orders.topic",
        routingKey: "order.created",
        headers: { "x-custom": "yes" },
      },
    }),
  );
  expect(driver.ownsConnection).toBe(true);
  expect(broker.state.lastConnectionOptions).toEqual({
    url: "amqp://127.0.0.1:5672",
    retryLow: 100,
    retryHigh: 5_000,
  });
  expect(broker.state.confirm).toBe(true);
  expect(broker.state.publishMaxAttempts).toBe(3);
  expect(broker.publishedCustom.length).toBe(1);
  expect(broker.publishedCustom[0]).toMatchObject({
    exchange: "orders.topic",
    routingKey: "order.created",
  });

  // 正常消费、重试、DLX 死信路由、重放、清空
  const trace: string[] = [];
  const sub = await driver.consume(
    "orders",
    async (delivery) => {
      trace.push(`${delivery.id}:${delivery.attempt}`);
      if (delivery.id === "retry-1" && delivery.attempt === 1) {
        await delivery.nack({ requeue: true, delayMs: 0, reason: "try-again" });
        return;
      }
      if (delivery.id === "dead-1") {
        await delivery.nack({ requeue: false, deadLetter: true, reason: "poison" });
        return;
      }
      if (delivery.id === "drop-1") {
        await delivery.nack({ requeue: false, deadLetter: false, reason: "ignore" });
        return;
      }
      await delivery.ack();
    },
    { concurrency: 4 },
  );

  // 验证连接与消费者的错误事件被安全捕获并透传给 onError
  broker.emitConnectionError(new Error("conn blip"));
  broker.emitConsumerError(new Error("consumer blip"));
  expect(reportedErrors.length).toBe(2);

  expect(broker.state.prefetch).toBe(4);
  expect(broker.state.concurrency).toBe(4);
  expect(broker.queues.get("app.orders")?.durable).toBe(true);
  expect(broker.queues.get("app.orders")?.args["x-dead-letter-exchange"]).toBe("app.orders.dlx");
  expect(broker.queues.has("app.orders.dlq")).toBe(true);

  await driver.enqueueBatch([
    makeJob("orders", { id: "ok-1" }),
    makeJob("orders", { id: "retry-1" }),
    makeJob("orders", { id: "dead-1" }),
    makeJob("orders", { id: "drop-1" }),
  ]);
  await flushMicrotasks();

  expect(trace.sort()).toEqual(["dead-1:1", "drop-1:1", "ok-1:1", "retry-1:1", "retry-1:2"]);

  const dlq = await driver.listDeadLetters("orders");
  expect(dlq.map((d) => ({ id: d.id, reason: d.reason, attempts: d.attempts }))).toEqual([
    { id: "dead-1", reason: "poison", attempts: 1 },
  ]);
  // 每次 acquire 的临时 Channel 在操作后必须关闭
  expect(broker.state.acquiredChannels).toBe(broker.state.closedAcquiredChannels);

  // 暂停消费并验证重放回主队列
  await driver.pause("orders");
  expect((await driver.getStats("orders")).paused).toBe(true);
  expect(await driver.replayDeadLetter("orders", "missing")).toBe(false);
  expect(await driver.replayDeadLetter("orders", "dead-1")).toBe(true);
  expect((await driver.getStats("orders")).waiting).toBe(1);
  expect(broker.state.acquiredChannels).toBe(broker.state.closedAcquiredChannels);

  await driver.resume("orders");
  await flushMicrotasks();
  expect(await driver.purgeDeadLetters("orders")).toBe(1);
  expect(await driver.listDeadLetters("orders")).toEqual([]);

  // 兼容原始 Uint8Array / string 正文以及损坏 JSON 毒丸自动 DROP 到 DLQ
  broker.injectRawMessage("app.orders", new TextEncoder().encode("{broken-json"));
  broker.injectRawMessage(
    "app.orders",
    JSON.stringify({ id: "str-job", name: "n", payload: "{}" }),
  );
  await flushMicrotasks();
  expect(broker.queues.get("app.orders.dlq")?.messages.length).toBe(1);
  expect(trace).toContain("str-job:1");

  await sub.pause?.();
  await sub.resume?.();
  await sub.close();
  await driver.close();
  // 通过 rabbitmqClient.Connection 自建的连接与 Publisher 均应被关闭
  expect(broker.state.publishersClosed).toBe(1);
  expect(broker.state.connectionClosed).toBe(true);
  await expect(driver.enqueue(makeJob("orders"))).rejects.toThrow(QueueStoppedError);
});

test("RabbitMQQueueDriver supports x-delayed-message, ttl-dlx, priority mapping, and respects external shared Connection ownership", async () => {
  const clock = new FakeQueueClock();

  // 1. x-delayed-message + maxPriority（外部传入共享 connection）
  const broker1 = createFakeAmqpBroker(clock);
  const delayedDriver = new RabbitMQQueueDriver({
    connection: broker1.connection,
    delayStrategy: "x-delayed-message",
    maxPriority: 10,
    clock,
  });

  await delayedDriver.enqueue(makeJob("p", { id: "low", priority: 10 }));
  await delayedDriver.enqueue(makeJob("p", { id: "high", priority: 1 }));
  await delayedDriver.enqueue(makeJob("p", { id: "later", delayMs: 120 }));

  expect(delayedDriver.ownsConnection).toBe(false);
  expect(broker1.exchanges.get("sunx.p.delayed")?.type).toBe("x-delayed-message");
  const order: string[] = [];
  const sub1 = await delayedDriver.consume(
    "p",
    async (delivery) => {
      order.push(delivery.id);
      await delivery.ack();
    },
    { concurrency: 1 },
  );
  await flushMicrotasks();
  expect(order).toEqual(["high", "low"]);

  await clock.advance(120);
  expect(order).toEqual(["high", "low", "later"]);

  await sub1.close();
  await delayedDriver.close();
  // 外部传入的共享 connection 不得被关闭，但驱动内部创建的 Publisher 会被关闭
  expect(broker1.state.publishersClosed).toBe(1);
  expect(broker1.state.connectionClosed).toBe(false);

  // 2. ttl-dlx 策略
  const broker2 = createFakeAmqpBroker(clock);
  const ttlDriver = new RabbitMQQueueDriver({
    connection: broker2.connection,
    delayStrategy: "ttl-dlx",
    clock,
  });
  const delivered2: string[] = [];
  const sub2 = await ttlDriver.consume(
    "t",
    async (delivery) => {
      delivered2.push(delivery.id);
      await delivery.ack();
    },
    { concurrency: 1 },
  );

  await ttlDriver.enqueue(makeJob("t", { id: "ttl-job", delayMs: 80 }));
  expect((await ttlDriver.getStats("t")).delayed).toBe(1);
  expect(delivered2).toEqual([]);

  await clock.advance(80);
  expect(delivered2).toEqual(["ttl-job"]);
  expect((await ttlDriver.getStats("t")).delayed).toBe(0);

  await sub2.close();
  await ttlDriver.close();
  expect(broker2.state.connectionClosed).toBe(false);

  // 3. 连接构造失败包装为 QueueDriverError，以及未捕获回调异常兜底死信与非匹配项重放保留
  const failing = new RabbitMQQueueDriver({
    rabbitmqClient: {
      Connection: class {
        constructor() {
          throw new Error("ECONNREFUSED");
        }
      } as never,
    },
  });
  await expect(failing.enqueue(makeJob("x"))).rejects.toThrow(QueueDriverError);

  const broker3 = createFakeAmqpBroker(clock);
  const driver3 = new RabbitMQQueueDriver({ connection: broker3.connection, clock });
  const sub3 = await driver3.consume(
    "err-q",
    async () => {
      throw new Error("unhandled amqp boom");
    },
    { concurrency: 2 },
  );
  await driver3.enqueue(makeJob("err-q", { id: "first-dead" }));
  await driver3.enqueue(makeJob("err-q", { id: "second-dead" }));
  await flushMicrotasks();
  await sub3.close();

  // 重放第二条死信时第一条非匹配死信应被安全归还 DLQ
  expect(await driver3.replayDeadLetter("err-q", "second-dead")).toBe(true);
  const remaining = await driver3.listDeadLetters("err-q");
  expect(remaining.map((r) => r.id)).toEqual(["first-dead"]);
  await driver3.close();
});

test("RabbitMQQueueDriver purges #dlqMeta per queue and caps #dlqMeta at maxDeadLetterMeta", async () => {
  const clock = new FakeQueueClock();
  const broker = createFakeAmqpBroker(clock);
  const driver = new RabbitMQQueueDriver({
    connection: broker.connection,
    maxDeadLetterMeta: 2,
    clock,
  });

  const subA = await driver.consume(
    "qa",
    async (delivery) => {
      await delivery.nack({ requeue: false, deadLetter: true, reason: `reason-${delivery.id}` });
    },
    { concurrency: 1 },
  );
  const subB = await driver.consume(
    "qb",
    async (delivery) => {
      await delivery.nack({ requeue: false, deadLetter: true, reason: `reason-${delivery.id}` });
    },
    { concurrency: 1 },
  );

  // 1. 超过 maxDeadLetterMeta = 2 时按插入顺序淘汰最旧元信息（d1 淘汰回退默认原因，d2/d3 保留）
  await driver.enqueue(makeJob("qa", { id: "d1" }));
  await driver.enqueue(makeJob("qa", { id: "d2" }));
  await driver.enqueue(makeJob("qa", { id: "d3" }));
  await flushMicrotasks();

  const dlqA = await driver.listDeadLetters("qa");
  expect(dlqA.map((r) => ({ id: r.id, reason: r.reason }))).toEqual([
    { id: "d1", reason: "Dead-lettered by broker" },
    { id: "d2", reason: "reason-d2" },
    { id: "d3", reason: "reason-d3" },
  ]);

  // 2. 向 qb 写入 1 条死信（挤掉 qa 的 d2），再清空 qa 的死信不应误删 qb 的元信息
  await driver.enqueue(makeJob("qb", { id: "b1" }));
  await flushMicrotasks();
  expect(await driver.purgeDeadLetters("qa")).toBe(3);

  const dlqB = await driver.listDeadLetters("qb");
  expect(dlqB.map((r) => ({ id: r.id, reason: r.reason }))).toEqual([
    { id: "b1", reason: "reason-b1" },
  ]);
  expect(await driver.purgeDeadLetters("qb")).toBe(1);

  await subA.close();
  await subB.close();
  await driver.close();
});
