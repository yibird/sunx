import { expect, test } from "bun:test";
import {
  MemoryQueueDriver,
  QueueConfigurationError,
  QueueStoppedError,
  type DriverJobEnvelope,
} from "../index.ts";
import { FakeQueueClock, flushMicrotasks } from "./helpers.ts";

function makeJob(queue: string, overrides: Partial<DriverJobEnvelope> = {}): DriverJobEnvelope {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    queue,
    name: overrides.name ?? "task",
    payload: overrides.payload ?? JSON.stringify({ n: 1 }),
    headers: overrides.headers ?? {},
    attempt: overrides.attempt ?? 0,
    maxAttempts: overrides.maxAttempts ?? 3,
    delayMs: overrides.delayMs ?? 0,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    ...(overrides.priority === undefined ? {} : { priority: overrides.priority }),
    ...(overrides.deduplicationKey === undefined
      ? {}
      : { deduplicationKey: overrides.deduplicationKey }),
    ...(overrides.deduplicationTtlMs === undefined
      ? {}
      : { deduplicationTtlMs: overrides.deduplicationTtlMs }),
    ...(overrides.backoff === undefined ? {} : { backoff: overrides.backoff }),
    ...(overrides.timeout === undefined ? {} : { timeout: overrides.timeout }),
  };
}

test("MemoryQueueDriver validates constructor options", () => {
  expect(() => new MemoryQueueDriver(null as never)).toThrow(QueueConfigurationError);
  expect(() => new MemoryQueueDriver({ maxCompletedJobs: 0 })).toThrow(QueueConfigurationError);
  expect(() => new MemoryQueueDriver({ maxDeadLetters: -1 })).toThrow(QueueConfigurationError);
});

test("MemoryQueueDriver handles deterministic delayed promotion, priority order, and zero timer leaks", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });

  // 入队低优先级、无优先级和高优先级任务
  await driver.enqueue(makeJob("q", { name: "normal" }));
  await driver.enqueue(makeJob("q", { name: "low", priority: 10 }));
  await driver.enqueue(makeJob("q", { name: "high", priority: 1 }));
  await driver.enqueue(makeJob("q", { name: "delayed-later", delayMs: 500 }));
  await driver.enqueue(makeJob("q", { name: "delayed-soon", delayMs: 100 }));

  expect(clock.pendingTimerCount).toBe(1);

  const order: string[] = [];
  const sub = await driver.consume(
    "q",
    async (delivery) => {
      order.push(delivery.name);
      await delivery.ack();
    },
    { concurrency: 1 },
  );
  await flushMicrotasks();

  expect(order).toEqual(["high", "low", "normal"]);

  await clock.advance(100);
  expect(order).toEqual(["high", "low", "normal", "delayed-soon"]);

  await clock.advance(400);
  expect(order).toEqual(["high", "low", "normal", "delayed-soon", "delayed-later"]);
  expect(clock.pendingTimerCount).toBe(0);

  await sub.close();
  await driver.close();
  expect(clock.pendingTimerCount).toBe(0);
});

test("MemoryQueueDriver deduplication respects TTL and removeJob clears dedup key", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });

  const first = await driver.enqueue(
    makeJob("dedup", { id: "k1", deduplicationKey: "k1", deduplicationTtlMs: 100 }),
  );
  const dup = await driver.enqueue(
    makeJob("dedup", { id: "k1-b", deduplicationKey: "k1", deduplicationTtlMs: 100 }),
  );
  expect(first).toEqual({ id: "k1", deduplicated: false });
  expect(dup).toEqual({ id: "k1", deduplicated: true });

  // 移除任务后应允许立刻重新入队
  expect(await driver.removeJob("dedup", "k1")).toBe(true);
  expect(await driver.removeJob("dedup", "missing")).toBe(false);
  expect(await driver.removeJob("non-existent", "k1")).toBe(false);

  const second = await driver.enqueue(
    makeJob("dedup", { id: "k1-new", deduplicationKey: "k1", deduplicationTtlMs: 100 }),
  );
  expect(second).toEqual({ id: "k1-new", deduplicated: false });

  // 超过 TTL 后应允许再次入队
  await clock.advance(100);
  const third = await driver.enqueue(
    makeJob("dedup", { id: "k1-after-ttl", deduplicationKey: "k1", deduplicationTtlMs: 100 }),
  );
  expect(third).toEqual({ id: "k1-after-ttl", deduplicated: false });

  await driver.close();
});

test("MemoryQueueDriver supports batch enqueue, pause/resume, requeue with delay, DLQ replay/purge, and eviction", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock, maxCompletedJobs: 2, maxDeadLetters: 2 });

  // 空队列查询边界
  expect(await driver.getJob("empty", "id")).toBeUndefined();
  expect(await driver.listDeadLetters("empty")).toEqual([]);
  expect(await driver.replayDeadLetter("empty", "id")).toBe(false);
  expect(await driver.purgeDeadLetters("empty")).toBe(0);
  expect((await driver.getStats("empty")).waiting).toBe(0);

  await driver.pause("work");
  const batch = await driver.enqueueBatch([
    makeJob("work", { id: "j1", name: "a" }),
    makeJob("work", { id: "j2", name: "b" }),
    makeJob("work", { id: "j3", name: "c" }),
  ]);
  expect(batch.length).toBe(3);

  const seen: string[] = [];
  const sub = await driver.consume(
    "work",
    async (delivery) => {
      seen.push(`${delivery.id}:${delivery.attempt}`);
      if (delivery.id === "j1" && delivery.attempt === 1) {
        await delivery.nack({ requeue: true, delayMs: 50, reason: "retry-delay" });
        return;
      }
      if (delivery.id === "j2") {
        await delivery.nack({ requeue: false, deadLetter: true, reason: "bad-j2" });
        return;
      }
      if (delivery.id === "j3") {
        await delivery.nack({ requeue: false, deadLetter: false, reason: "drop-j3" });
        return;
      }
      await delivery.ack();
    },
    { concurrency: 2 },
  );
  await flushMicrotasks();
  expect(seen).toEqual([]);
  expect((await driver.getStats("work")).paused).toBe(true);

  await driver.resume("work");
  await flushMicrotasks();
  expect(seen).toEqual(["j1:1", "j2:1", "j3:1"]);

  // 推进延迟重试时间，j1 第二次执行成功
  await clock.advance(50);
  expect(seen).toEqual(["j1:1", "j2:1", "j3:1", "j1:2"]);

  // 检查死信列表与重放
  const dlq = await driver.listDeadLetters("work");
  expect(dlq.map((d) => ({ id: d.id, reason: d.reason }))).toEqual([
    { id: "j2", reason: "bad-j2" },
  ]);

  // 暂停单个订阅再恢复
  sub.pause?.();
  expect(await driver.replayDeadLetter("work", "j2")).toBe(true);
  await flushMicrotasks();
  expect(seen.length).toBe(4); // 订阅暂停中尚未消费

  sub.resume?.();
  await flushMicrotasks();
  expect(seen.length).toBe(5);

  // 移除延迟与死信任务覆盖
  const delayedJob = await driver.enqueue(makeJob("work", { id: "del-1", delayMs: 500 }));
  expect(await driver.removeJob("work", delayedJob.id)).toBe(true);
  expect(await driver.removeJob("work", "j2")).toBe(true);

  // 触发 maxDeadLetters 截断与 purgeDeadLetters
  const dlqSub = await driver.consume(
    "dlq-cap",
    async () => {
      throw new Error("unhandled consumer throw");
    },
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob("dlq-cap", { id: "d1" }));
  await driver.enqueue(makeJob("dlq-cap", { id: "d2" }));
  await driver.enqueue(makeJob("dlq-cap", { id: "d3" }));
  await flushMicrotasks();
  expect((await driver.listDeadLetters("dlq-cap")).map((d) => d.id)).toEqual(["d2", "d3"]);
  expect(await driver.purgeDeadLetters("dlq-cap")).toBe(2);
  expect(await driver.listDeadLetters("dlq-cap")).toEqual([]);

  // 触发 maxCompletedJobs 淘汰
  const evSub = await driver.consume(
    "evict",
    async (d) => {
      await d.ack();
    },
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob("evict", { id: "e1" }));
  await driver.enqueue(makeJob("evict", { id: "e2" }));
  await driver.enqueue(makeJob("evict", { id: "e3" }));
  await flushMicrotasks();
  expect(await driver.getJob("evict", "e1")).toBeUndefined();
  expect((await driver.getJob("evict", "e3"))?.status).toBe("completed");

  await sub.close();
  await dlqSub.close();
  await evSub.close();
  await driver.close();
  // 幂等 close
  await driver.close();
  expect(clock.pendingTimerCount).toBe(0);
  await expect(driver.enqueue(makeJob("work"))).rejects.toThrow(QueueStoppedError);
  await expect(driver.consume("work", async () => {}, { concurrency: 1 })).rejects.toThrow(
    QueueStoppedError,
  );
});

test("MemoryQueueDriver prunes expired dedup keys and compacts ready/terminal queues in O(1)", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock, maxCompletedJobs: 10, maxDeadLetters: 2 });

  // 1. 大量唯一去重键过期后被自动清理，不发生内存泄漏
  for (let i = 0; i < 300; i++) {
    await driver.enqueue(
      makeJob("dedup-prune", {
        id: `d-${i}`,
        deduplicationKey: `unique-${i}`,
        deduplicationTtlMs: i < 290 ? 100 : 1_000,
      }),
    );
  }
  await clock.advance(150);
  // 触发清理后，已过期的 unique-0 可重新入队，未过期的 unique-295 仍保持去重
  const reEnq = await driver.enqueue(
    makeJob("dedup-prune", {
      id: "d-0-again",
      deduplicationKey: "unique-0",
      deduplicationTtlMs: 100,
    }),
  );
  const stillDup = await driver.enqueue(
    makeJob("dedup-prune", {
      id: "d-295-dup",
      deduplicationKey: "unique-295",
      deduplicationTtlMs: 1_000,
    }),
  );
  expect(reEnq.deduplicated).toBe(false);
  expect(stillDup.deduplicated).toBe(true);

  // 2. O(1) 队头指针与批量压缩：入队并消费 > 300 条任务（覆盖 ready 压缩、头元素 removeJob 与 terminalOrder 压缩）
  for (let i = 0; i < 320; i++) {
    await driver.enqueue(makeJob("compact", { id: `job-${i}` }));
  }
  // 删除队头元素与中间元素均保持统计与顺序正确
  expect(await driver.removeJob("compact", "job-0")).toBe(true);
  expect(await driver.removeJob("compact", "job-100")).toBe(true);
  expect((await driver.getStats("compact")).waiting).toBe(318);

  let consumed = 0;
  const sub = await driver.consume(
    "compact",
    async (delivery) => {
      consumed += 1;
      await delivery.ack();
    },
    { concurrency: 1 },
  );
  // 逐批消费确保触发 head >= 256 && head * 2 >= length 的压缩分支
  for (let round = 0; round < 100 && consumed < 318; round++) {
    await flushMicrotasks(50);
  }
  expect(consumed).toBe(318);
  expect((await driver.getStats("compact")).waiting).toBe(0);
  expect(await driver.getJob("compact", "job-1")).toBeUndefined();
  expect((await driver.getJob("compact", "job-319"))?.status).toBe("completed");

  // 3. 延迟调度快路径：晚于当前定时器的延迟任务不重设定时器；提前查询 getStats 不提前晋升
  await driver.enqueue(makeJob("delay-fast", { id: "early", delayMs: 100 }));
  await driver.enqueue(makeJob("delay-fast", { id: "later", delayMs: 500 }));
  expect(clock.pendingTimerCount).toBe(1);
  expect((await driver.getStats("delay-fast")).delayed).toBe(2);
  // 移除最早的延迟任务后自动重排到剩余延迟任务
  expect(await driver.removeJob("delay-fast", "early")).toBe(true);
  expect(clock.pendingTimerCount).toBe(1);
  await clock.advance(500);
  expect((await driver.getStats("delay-fast")).waiting).toBe(1);

  // 4. 死信超限淘汰同步清理 jobs 表中的已淘汰死信记录
  const dlqSub = await driver.consume(
    "dlq-evict",
    async (delivery) => {
      await delivery.nack({ requeue: false, deadLetter: true, reason: "fail" });
    },
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob("dlq-evict", { id: "x1" }));
  await driver.enqueue(makeJob("dlq-evict", { id: "x2" }));
  await driver.enqueue(makeJob("dlq-evict", { id: "x3" }));
  await flushMicrotasks();
  expect(await driver.getJob("dlq-evict", "x1")).toBeUndefined();
  expect((await driver.getJob("dlq-evict", "x3"))?.status).toBe("dead-lettered");

  await sub.close();
  await dlqSub.close();
  await driver.close();
});

test("MemoryQueueDriver enforces defaultDeduplicationTtlMs, prunes dedup on eviction/purge, enforces maxWaitingJobs, and keeps min-heap order", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({
    clock,
    maxCompletedJobs: 2,
    maxDeadLetters: 2,
    maxWaitingJobs: 3,
    defaultDeduplicationTtlMs: 1_000,
  });

  // 1. Default deduplicationTtlMs expires automatically even when omitted per job
  const first = await driver.enqueue(
    makeJob("ttl-dedup", { id: "d1", deduplicationKey: "same-key" }),
  );
  expect(first.deduplicated).toBe(false);
  expect(
    (await driver.enqueue(makeJob("ttl-dedup", { id: "d2", deduplicationKey: "same-key" })))
      .deduplicated,
  ).toBe(true);
  await clock.advance(1_001);
  expect(
    (await driver.enqueue(makeJob("ttl-dedup", { id: "d3", deduplicationKey: "same-key" })))
      .deduplicated,
  ).toBe(false);

  // 2. maxWaitingJobs rejects overflow without poisoning deduplication state
  const fullQueue = "bounded";
  await driver.enqueue(makeJob(fullQueue, { id: "w1", priority: 5 }));
  await driver.enqueue(makeJob(fullQueue, { id: "w2", priority: 1 }));
  await driver.enqueue(makeJob(fullQueue, { id: "w3", priority: 3 }));
  await expect(
    driver.enqueue(makeJob(fullQueue, { id: "w4", deduplicationKey: "overflow-key" })),
  ).rejects.toThrow(/waiting/i);
  // Pop one job in heap priority order (w2:1 -> w3:3 -> w1:5); overflow-key can now be enqueued
  const order: string[] = [];
  const sub = await driver.consume(
    fullQueue,
    async (delivery) => {
      order.push(delivery.id);
      await delivery.ack();
    },
    { concurrency: 1 },
  );
  await flushMicrotasks(50);
  expect(order).toEqual(["w2", "w3", "w1"]);
  const afterDrain = await driver.enqueue(
    makeJob(fullQueue, { id: "w4", deduplicationKey: "overflow-key" }),
  );
  expect(afterDrain.deduplicated).toBe(false);
  await flushMicrotasks(50);
  await sub.close();

  // 3. Dedup pruned on terminal eviction and DLQ eviction/purge
  const termQueue = "term-dedup";
  const termSub = await driver.consume(termQueue, (d) => d.ack(), { concurrency: 1 });
  await driver.enqueue(makeJob(termQueue, { id: "t1", deduplicationKey: "tk-1" }));
  await driver.enqueue(makeJob(termQueue, { id: "t2", deduplicationKey: "tk-2" }));
  await driver.enqueue(makeJob(termQueue, { id: "t3", deduplicationKey: "tk-3" }));
  await flushMicrotasks(50);
  // t1 was evicted (maxCompletedJobs: 2) so tk-1 should no longer deduplicate
  expect(
    (await driver.enqueue(makeJob(termQueue, { id: "t1-new", deduplicationKey: "tk-1" })))
      .deduplicated,
  ).toBe(false);
  await flushMicrotasks(50);
  await termSub.close();

  const dlqQueue = "dlq-dedup";
  const dlqSub = await driver.consume(
    dlqQueue,
    (d) => d.nack({ requeue: false, deadLetter: true, reason: "boom" }),
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob(dlqQueue, { id: "dl1", deduplicationKey: "dk-1" }));
  await driver.enqueue(makeJob(dlqQueue, { id: "dl2", deduplicationKey: "dk-2" }));
  await driver.enqueue(makeJob(dlqQueue, { id: "dl3", deduplicationKey: "dk-3" }));
  await flushMicrotasks(50);
  // dl1 evicted from DLQ -> dk-1 freed; purgeDeadLetters frees dk-2/dk-3 too
  expect(
    (await driver.enqueue(makeJob(dlqQueue, { id: "dl1-re", deduplicationKey: "dk-1" })))
      .deduplicated,
  ).toBe(false);
  await flushMicrotasks(50);
  await driver.purgeDeadLetters(dlqQueue);
  expect(
    (await driver.enqueue(makeJob(dlqQueue, { id: "dl3-re", deduplicationKey: "dk-3" })))
      .deduplicated,
  ).toBe(false);
  await flushMicrotasks(50);
  await dlqSub.close();

  // 4. Delayed min-heap promotes strictly by runAt then sequence even after removing middle element
  const delayQueue = "delay-heap";
  await driver.enqueue(makeJob(delayQueue, { id: "d300", delayMs: 300 }));
  await driver.enqueue(makeJob(delayQueue, { id: "d100", delayMs: 100 }));
  await driver.enqueue(makeJob(delayQueue, { id: "d200", delayMs: 200 }));
  expect(await driver.removeJob(delayQueue, "d200")).toBe(true);
  const promotedOrder: string[] = [];
  const delaySub = await driver.consume(
    delayQueue,
    async (d) => {
      promotedOrder.push(d.id);
      await d.ack();
    },
    { concurrency: 1 },
  );
  await clock.advance(300);
  await flushMicrotasks(50);
  expect(promotedOrder).toEqual(["d100", "d300"]);
  await delaySub.close();
  await driver.close();
});
