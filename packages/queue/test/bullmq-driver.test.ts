import { expect, test } from "bun:test";
import {
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
  type DriverJobEnvelope,
} from "../index.ts";
import { BullMQQueueDriver } from "../src/drivers/bullmq/index.ts";
import { createFakeBullMQModule, FakeQueueClock, flushMicrotasks } from "./helpers.ts";

function makeJob(queue: string, overrides: Partial<DriverJobEnvelope> = {}): DriverJobEnvelope {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    queue,
    name: overrides.name ?? "bull-job",
    payload: overrides.payload ?? JSON.stringify({ ok: true }),
    headers: overrides.headers ?? { "x-source": "bull-test" },
    attempt: overrides.attempt ?? 0,
    maxAttempts: overrides.maxAttempts ?? 3,
    delayMs: overrides.delayMs ?? 0,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    ...(overrides.priority === undefined ? {} : { priority: overrides.priority }),
    ...(overrides.backoff === undefined ? {} : { backoff: overrides.backoff }),
    ...(overrides.deduplicationKey === undefined
      ? {}
      : { deduplicationKey: overrides.deduplicationKey }),
    ...(overrides.timeout === undefined ? {} : { timeout: overrides.timeout }),
    ...(overrides.driverOptions === undefined ? {} : { driverOptions: overrides.driverOptions }),
  };
}

test("BullMQQueueDriver validates options and declares nativeRetry + full capabilities", () => {
  expect(() => new BullMQQueueDriver(null as never)).toThrow(QueueConfigurationError);
  expect(() => new BullMQQueueDriver({ prefix: "" })).toThrow(QueueConfigurationError);

  const driver = new BullMQQueueDriver({ connection: { host: "127.0.0.1", port: 6379 } });
  expect(driver.name).toBe("bullmq");
  expect(driver.capabilities).toEqual({
    delay: true,
    priority: true,
    deduplication: true,
    jobLookup: true,
    deadLetter: true,
    stats: true,
    nativeRetry: true,
  });
});

test("BullMQQueueDriver throws helpful QueueConfigurationError when optional peer bullmq is missing", async () => {
  const driver = new BullMQQueueDriver({
    loader: async () => {
      throw new Error("Cannot find package 'bullmq'");
    },
  });
  await expect(driver.enqueue(makeJob("emails"))).rejects.toThrow(QueueConfigurationError);

  // 默认动态 import("bullmq") 缺失时也抛出 QueueConfigurationError
  const defaultDriver = new BullMQQueueDriver();
  await expect(defaultDriver.enqueue(makeJob("emails"))).rejects.toThrow(QueueConfigurationError);
});

test("BullMQQueueDriver executes enqueue, batch, priority, delay, nativeRetry, unrecoverable discard, DLQ replay & stats", async () => {
  const clock = new FakeQueueClock();
  const fake = createFakeBullMQModule(clock);
  const driver = new BullMQQueueDriver({
    bullmq: fake.module,
    connection: { host: "localhost", port: 6379 },
    prefix: "sunx-test",
  });

  // 1. 优先级与批处理入队
  const batchRes = await driver.enqueueBatch([
    makeJob("jobs", { id: "low", name: "low", priority: 10 }),
    makeJob("jobs", { id: "high", name: "high", priority: 1 }),
  ]);
  expect(batchRes.map((r) => r.id)).toEqual(["low", "high"]);
  expect(await driver.enqueueBatch([])).toEqual([]);

  // 2. 去重
  const d1 = await driver.enqueue(makeJob("jobs", { id: "dup", deduplicationKey: "dup" }));
  const d2 = await driver.enqueue(makeJob("jobs", { id: "dup-2", deduplicationKey: "dup" }));
  expect(d1).toEqual({ id: "dup", deduplicated: false });
  expect(d2).toEqual({ id: "dup", deduplicated: true });

  // 3. 延迟任务与原生重试任务
  await driver.enqueue(makeJob("jobs", { id: "delayed", name: "delayed", delayMs: 80 }));
  await driver.enqueue(
    makeJob("jobs", {
      id: "flaky",
      name: "flaky",
      maxAttempts: 3,
      backoff: { type: "fixed", delayMs: 50 },
    }),
  );
  await driver.enqueue(
    makeJob("jobs", {
      id: "unrec",
      name: "unrec",
      maxAttempts: 5,
    }),
  );

  const trace: string[] = [];
  const sub = await driver.consume(
    "jobs",
    async (delivery) => {
      trace.push(`${delivery.name}:${delivery.attempt}`);
      if (delivery.name === "flaky" && delivery.attempt === 1) {
        await delivery.nack({ requeue: true, reason: "transient", error: new Error("transient") });
        return;
      }
      if (delivery.name === "unrec") {
        await delivery.nack({
          requeue: false,
          deadLetter: true,
          unrecoverable: true,
          reason: "fatal-input",
        });
        return;
      }
      await delivery.ack();
    },
    { concurrency: 1 },
  );

  await flushMicrotasks();
  expect(trace.slice(0, 2)).toEqual(["high:1", "low:1"]);

  // 推进时钟触发重试与延迟任务
  await clock.advance(100);
  expect(trace).toContain("flaky:1");
  expect(trace).toContain("flaky:2");
  expect(trace).toContain("delayed:1");
  // unrec 虽然 maxAttempts=5，但 discard + UnrecoverableError 只执行 1 次就进入 failed(DLQ)
  expect(trace.filter((t) => t.startsWith("unrec:"))).toEqual(["unrec:1"]);

  // 4. getJob / removeJob / getStats / listDeadLetters / replayDeadLetter / purgeDeadLetters
  const unrecRecord = await driver.getJob("jobs", "unrec");
  expect(unrecRecord?.status).toBe("failed");
  expect(unrecRecord?.failedReason).toBe("fatal-input");

  const dlq = await driver.listDeadLetters("jobs");
  expect(dlq.map((d) => ({ id: d.id, reason: d.reason }))).toEqual([
    { id: "unrec", reason: "fatal-input" },
  ]);

  expect(await driver.replayDeadLetter("jobs", "missing")).toBe(false);
  expect(await driver.replayDeadLetter("jobs", "high")).toBe(false); // completed 非 failed
  expect(await driver.replayDeadLetter("jobs", "unrec")).toBe(true);
  await flushMicrotasks();

  const stats = await driver.getStats("jobs");
  expect(stats.completed).toBeGreaterThanOrEqual(4);
  expect(stats.deadLettered).toBe(1);

  expect(await driver.purgeDeadLetters("jobs")).toBe(1);
  expect(await driver.listDeadLetters("jobs")).toEqual([]);

  expect(await driver.removeJob("jobs", "high")).toBe(true);
  expect(await driver.removeJob("jobs", "high")).toBe(false);
  expect(await driver.getJob("jobs", "high")).toBeUndefined();

  // pause / resume
  await driver.pause("jobs");
  expect((await driver.getStats("jobs")).paused).toBe(true);
  await driver.resume("jobs");
  expect((await driver.getStats("jobs")).paused).toBe(false);

  await sub.pause?.();
  await sub.resume?.();
  await sub.close();
  await driver.close();
  expect(fake.stats.workersClosed).toBe(1);
  expect(fake.stats.queuesClosed).toBe(1);

  await expect(driver.enqueue(makeJob("jobs"))).rejects.toThrow(QueueStoppedError);
});

test("BullMQQueueDriver wraps queue.add/addBulk errors into QueueDriverError and handles fallback paths", async () => {
  const base = createFakeBullMQModule();
  const driver = new BullMQQueueDriver({
    bullmq: {
      Queue: class LimitedQueue extends base.module.Queue {
        override addBulk = undefined;
        override clean = undefined;
        override async add(name: string, data: unknown, opts?: Record<string, unknown>) {
          if (name === "fail-add") throw new Error("redis down");
          return super.add(name, data, opts);
        }
      },
      Worker: base.module.Worker,
    },
  });

  await expect(driver.enqueue(makeJob("q", { name: "fail-add" }))).rejects.toThrow(
    QueueDriverError,
  );
  // 跨队列 + 去重批量入队走逐条回退分支
  const res = await driver.enqueueBatch([
    makeJob("q1", { id: "a", name: "ok" }),
    makeJob("q2", { id: "b", name: "ok", deduplicationKey: "dk" }),
  ]);
  expect(res.length).toBe(2);

  // 无 clean() 时通过 getFailed + remove 清空
  const sub = await driver.consume(
    "q1",
    async (delivery) => {
      await delivery.nack({ requeue: false, deadLetter: true, reason: "manual-fail" });
    },
    { concurrency: 1 },
  );
  await flushMicrotasks();
  expect(await driver.purgeDeadLetters("q1")).toBe(1);
  await sub.close();

  // 检查 delayed 状态映射与 addBulk 异常包装
  const delayed = await driver.enqueue(makeJob("q1", { id: "del-state", delayMs: 5000 }));
  expect((await driver.getJob("q1", delayed.id))?.status).toBe("delayed");
  await driver.close();

  const bulkFailDriver = new BullMQQueueDriver({
    bullmq: {
      Queue: class FailingBulkQueue extends base.module.Queue {
        override async addBulk(): Promise<readonly []> {
          throw new Error("addBulk boom");
        }
      },
      Worker: base.module.Worker,
    },
  });
  await expect(bulkFailDriver.enqueueBatch([makeJob("q", { id: "x" })])).rejects.toThrow(
    QueueDriverError,
  );
  await bulkFailDriver.close();
});
