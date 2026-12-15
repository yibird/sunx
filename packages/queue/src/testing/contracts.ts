import type { DriverDelivery, DriverJobEnvelope, QueueDriver } from "../contracts.ts";
import { QueueCapabilityError } from "../errors.ts";

/** `verifyQueueDriverContract()` 契约测试套件配置项。 */
export interface QueueDriverContractOptions {
  /** 测试使用的物理队列名前缀；默认随机生成避免与真实队列冲突。 */
  readonly queuePrefix?: string;
  /** 等待消费回调的最大毫秒数，默认 `2000`。 */
  readonly timeoutMs?: number;
  /** 延迟投递测试使用的延迟毫秒数，默认 `40`。 */
  readonly delayMs?: number;
  /** 可选时钟推进钩子（配合假时钟实现 0ms 确定性契约测试）。 */
  readonly advanceClock?: (ms: number) => void | Promise<void>;
  /** 是否在测试最后调用并验证 `driver.close()`，默认 `false`。 */
  readonly close?: boolean;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  });

function fail(caseName: string, message: string): never {
  throw new Error(`QueueDriver contract failed [${caseName}]: ${message}`);
}

function assertEqual<T>(caseName: string, actual: T, expected: T): void {
  if (!Object.is(actual, expected)) {
    fail(caseName, `expected ${String(expected)}, received ${String(actual)}`);
  }
}

function assertTrue(caseName: string, condition: boolean, message: string): void {
  if (!condition) fail(caseName, message);
}

async function waitUntil(
  caseName: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  advanceClock?: (ms: number) => void | Promise<void>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      fail(caseName, `timed out after ${timeoutMs}ms`);
    }
    if (advanceClock) {
      await advanceClock(10);
    }
    await realSleep(5);
  }
}

function makeEnvelope(
  queue: string,
  overrides: Partial<DriverJobEnvelope> = {},
): DriverJobEnvelope {
  return Object.freeze({
    id: overrides.id ?? crypto.randomUUID(),
    queue,
    name: overrides.name ?? "contract-job",
    payload: overrides.payload ?? JSON.stringify({ ok: true }),
    headers: overrides.headers ?? Object.freeze({ "x-trace": "contract" }),
    attempt: overrides.attempt ?? 0,
    maxAttempts: overrides.maxAttempts ?? 3,
    delayMs: overrides.delayMs ?? 0,
    ...(overrides.priority === undefined ? {} : { priority: overrides.priority }),
    ...(overrides.backoff === undefined ? {} : { backoff: overrides.backoff }),
    ...(overrides.timeout === undefined ? {} : { timeout: overrides.timeout }),
    ...(overrides.deduplicationKey === undefined
      ? {}
      : { deduplicationKey: overrides.deduplicationKey }),
    ...(overrides.deduplicationTtlMs === undefined
      ? {}
      : { deduplicationTtlMs: overrides.deduplicationTtlMs }),
    createdAt: overrides.createdAt ?? Date.now(),
    ...(overrides.driverOptions === undefined ? {} : { driverOptions: overrides.driverOptions }),
  });
}

/**
 * 第三方与内置 `QueueDriver` 的通用契约验证套件（子路径 `@sunxjs/queue/testing`）。
 * 依据驱动声明的 `capabilities` 自动验证：入队/消费/ack、失败重试/nack、延迟、优先级、去重、
 * 任务查询与移除、死信列表/重放/清空、统计快照及优雅关闭；失败时抛出带用例名的 Error。
 */
export async function verifyQueueDriverContract(
  driver: QueueDriver,
  options: QueueDriverContractOptions = {},
): Promise<void> {
  const prefix = options.queuePrefix ?? `sunx-contract-${crypto.randomUUID().slice(0, 8)}`;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const delayMs = options.delayMs ?? 40;
  const cap = driver.capabilities;
  const subscriptions: Array<{ close(): Promise<void> }> = [];

  try {
    // 1. 基本入队、消费与 ack
    {
      const queue = `${prefix}-basic`;
      const received: DriverDelivery[] = [];
      const sub = await driver.consume(
        queue,
        async (delivery) => {
          received.push(delivery);
          await delivery.ack();
        },
        { concurrency: 1 },
      );
      subscriptions.push(sub);

      const envelope = makeEnvelope(queue, {
        name: "welcome",
        payload: JSON.stringify({ hello: "world" }),
        headers: Object.freeze({ "x-origin": "test" }),
      });
      const res = await driver.enqueue(envelope);
      assertTrue(
        "basic enqueue",
        typeof res.id === "string" && res.id.length > 0,
        "expected non-empty job id",
      );
      await waitUntil(
        "basic consume",
        () => received.length === 1,
        timeoutMs,
        options.advanceClock,
      );

      const delivery = received[0]!;
      assertEqual("basic job name", delivery.name, "welcome");
      assertEqual("basic job payload", delivery.payload, envelope.payload);
      assertEqual("basic job header", delivery.headers["x-origin"], "test");
      assertEqual("basic attempt", delivery.attempt, 1);

      await sub.close();
    }

    // 2. 重试 / nack({ requeue: true })
    {
      const queue = `${prefix}-retry`;
      const attempts: number[] = [];
      const sub = await driver.consume(
        queue,
        async (delivery) => {
          attempts.push(delivery.attempt);
          if (delivery.attempt === 1) {
            await delivery.nack({ requeue: true, delayMs: 0, reason: "transient" });
          } else {
            await delivery.ack();
          }
        },
        { concurrency: 1 },
      );
      subscriptions.push(sub);

      await driver.enqueue(makeEnvelope(queue, { maxAttempts: 3 }));
      await waitUntil("retry consume", () => attempts.length >= 2, timeoutMs, options.advanceClock);
      assertEqual("retry first attempt", attempts[0], 1);
      assertEqual("retry second attempt", attempts[1], 2);

      await sub.close();
    }

    // 3. 延迟投递（按 capabilities.delay 诚实校验）
    {
      const queue = `${prefix}-delay`;
      if (cap.delay) {
        const deliveredAt: number[] = [];
        const sub = await driver.consume(
          queue,
          async (delivery) => {
            deliveredAt.push(Date.now());
            await delivery.ack();
          },
          { concurrency: 1 },
        );
        subscriptions.push(sub);

        await driver.enqueue(makeEnvelope(queue, { delayMs }));
        if (options.advanceClock) {
          assertEqual("delay not immediate", deliveredAt.length, 0);
          await options.advanceClock(delayMs + 10);
        }
        await waitUntil(
          "delay delivered",
          () => deliveredAt.length === 1,
          timeoutMs,
          options.advanceClock,
        );
        await sub.close();
      } else {
        let rejected = false;
        try {
          await driver.enqueue(makeEnvelope(queue, { delayMs: 50 }));
        } catch (error) {
          rejected = error instanceof QueueCapabilityError;
        }
        assertTrue(
          "delay unsupported throws QueueCapabilityError",
          rejected,
          "expected QueueCapabilityError",
        );
      }
    }

    // 4. 优先级（按 capabilities.priority 校验）
    if (cap.priority) {
      const queue = `${prefix}-priority`;
      const order: string[] = [];
      // 先入队再启动单并发消费，保证能观察到明确的优先级排序
      await driver.enqueue(makeEnvelope(queue, { name: "low", priority: 10 }));
      await driver.enqueue(makeEnvelope(queue, { name: "high", priority: 1 }));

      const sub = await driver.consume(
        queue,
        async (delivery) => {
          order.push(delivery.name);
          await delivery.ack();
        },
        { concurrency: 1 },
      );
      subscriptions.push(sub);

      await waitUntil(
        "priority consume",
        () => order.length === 2,
        timeoutMs,
        options.advanceClock,
      );
      assertEqual("priority first", order[0], "high");
      assertEqual("priority second", order[1], "low");
      await sub.close();
    }

    // 5. 去重（按 capabilities.deduplication 校验）
    if (cap.deduplication) {
      const queue = `${prefix}-dedup`;
      const key = `dedup-${crypto.randomUUID().slice(0, 8)}`;
      const first = await driver.enqueue(makeEnvelope(queue, { id: key, deduplicationKey: key }));
      const second = await driver.enqueue(makeEnvelope(queue, { id: key, deduplicationKey: key }));
      assertEqual("dedup first flag", first.deduplicated ?? false, false);
      assertEqual("dedup second flag", second.deduplicated, true);
      assertEqual("dedup same id", second.id, first.id);

      const seen: string[] = [];
      const sub = await driver.consume(
        queue,
        async (delivery) => {
          seen.push(delivery.id);
          await delivery.ack();
        },
        { concurrency: 1 },
      );
      subscriptions.push(sub);

      await waitUntil("dedup consume", () => seen.length === 1, timeoutMs, options.advanceClock);
      await realSleep(20);
      assertEqual("dedup single execution", seen.length, 1);
      await sub.close();
    }

    // 6. 任务查询与移除（按 capabilities.jobLookup 校验）
    if (cap.jobLookup) {
      assertTrue(
        "jobLookup getJob",
        typeof driver.getJob === "function",
        "getJob() must be implemented",
      );
      assertTrue(
        "jobLookup removeJob",
        typeof driver.removeJob === "function",
        "removeJob() must be implemented",
      );

      const queue = `${prefix}-lookup`;
      const env = makeEnvelope(queue, { payload: JSON.stringify({ lookup: 42 }) });
      const added = await driver.enqueue(env);
      const record = await driver.getJob!(queue, added.id);
      assertTrue(
        "jobLookup found",
        record !== undefined,
        "expected getJob() to return the enqueued job",
      );
      assertEqual("jobLookup payload", record!.payload, env.payload);

      const removed = await driver.removeJob!(queue, added.id);
      assertEqual("jobLookup remove true", removed, true);
      const removedAgain = await driver.removeJob!(queue, added.id);
      assertEqual("jobLookup remove false", removedAgain, false);
      const afterRemove = await driver.getJob!(queue, added.id);
      assertEqual("jobLookup missing after remove", afterRemove, undefined);
    }

    // 7. 死信列表、重放与清空（按 capabilities.deadLetter 校验）
    if (cap.deadLetter) {
      assertTrue(
        "deadLetter list",
        typeof driver.listDeadLetters === "function",
        "listDeadLetters() must be implemented",
      );
      assertTrue(
        "deadLetter replay",
        typeof driver.replayDeadLetter === "function",
        "replayDeadLetter() must be implemented",
      );
      assertTrue(
        "deadLetter purge",
        typeof driver.purgeDeadLetters === "function",
        "purgeDeadLetters() must be implemented",
      );

      const queue = `${prefix}-dlq`;
      let shouldFail = true;
      let succeeded = 0;

      const sub = await driver.consume(
        queue,
        async (delivery) => {
          if (shouldFail) {
            await delivery.nack({
              requeue: false,
              deadLetter: true,
              reason: "contract-dead",
              unrecoverable: true,
            });
          } else {
            succeeded += 1;
            await delivery.ack();
          }
        },
        { concurrency: 1 },
      );
      subscriptions.push(sub);

      const first = await driver.enqueue(makeEnvelope(queue, { name: "dlq-job", maxAttempts: 1 }));
      await waitUntil(
        "deadLetter listed",
        async () => (await driver.listDeadLetters!(queue)).some((item) => item.id === first.id),
        timeoutMs,
        options.advanceClock,
      );

      const dlqList = await driver.listDeadLetters!(queue);
      assertTrue(
        "deadLetter has entry",
        dlqList.some((item) => item.id === first.id),
        "expected job in DLQ",
      );

      // 关闭失败开关并重放
      shouldFail = false;
      const replayed = await driver.replayDeadLetter!(queue, first.id);
      assertEqual("deadLetter replay", replayed, true);
      await waitUntil(
        "deadLetter replayed executed",
        () => succeeded === 1,
        timeoutMs,
        options.advanceClock,
      );

      // 再次死信一条并清空 DLQ
      shouldFail = true;
      const second = await driver.enqueue(
        makeEnvelope(queue, { name: "dlq-purge", maxAttempts: 1 }),
      );
      await waitUntil(
        "deadLetter second listed",
        async () => (await driver.listDeadLetters!(queue)).some((item) => item.id === second.id),
        timeoutMs,
        options.advanceClock,
      );
      const purged = await driver.purgeDeadLetters!(queue);
      assertTrue("deadLetter purge count", purged >= 1, `expected purged >= 1, got ${purged}`);
      const afterPurge = await driver.listDeadLetters!(queue);
      assertEqual("deadLetter empty after purge", afterPurge.length, 0);

      await sub.close();
    }

    // 8. 统计快照（按 capabilities.stats 校验）
    if (cap.stats) {
      assertTrue(
        "stats method",
        typeof driver.getStats === "function",
        "getStats() must be implemented",
      );
      const queue = `${prefix}-stats`;
      await driver.enqueue(makeEnvelope(queue));
      const stats = await driver.getStats!(queue);
      assertEqual("stats queue", stats.queue, queue);
      assertTrue(
        "stats waiting >= 1",
        stats.waiting >= 1,
        `expected waiting >= 1, got ${stats.waiting}`,
      );
      assertTrue(
        "stats non-negative",
        stats.delayed >= 0 && stats.active >= 0 && stats.completed >= 0,
        "counts must be non-negative",
      );
    }

    // 9. 优雅关闭
    if (options.close && typeof driver.close === "function") {
      await driver.close();
    }
  } finally {
    for (const sub of subscriptions) {
      await sub.close().catch(() => {});
    }
  }
}
