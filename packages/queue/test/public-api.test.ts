import { expect, test } from "bun:test";
import * as queue from "../index.ts";

const RUNTIME_EXPORTS = [
  "DuplicateProcessorError",
  "JsonQueueSerializer",
  "MemoryQueueDriver",
  "Process",
  "Processor",
  "QUEUE_ERROR_CODES",
  "QUEUE_EVENTS",
  "Queue",
  "QueueCapabilityError",
  "QueueConfigurationError",
  "QueueDefinitionError",
  "QueueDriverError",
  "QueueError",
  "QueueManager",
  "QueueModule",
  "QueueNotFoundError",
  "QueueSerializationError",
  "QueueStoppedError",
  "QueueTimeoutError",
  "SystemQueueClock",
  "UnrecoverableJobError",
  "calculateBackoffDelay",
  "createQueueManager",
  "defineQueue",
  "isUnrecoverableError",
  "systemQueueClock",
].sort();

test("@sunx/queue root runtime public API is fixed and isolated from optional drivers", () => {
  expect(Object.keys(queue).sort()).toEqual(RUNTIME_EXPORTS);
  expect((queue as Record<string, unknown>).default).toBeUndefined();
  expect((queue as Record<string, unknown>).RedisQueueDriver).toBeUndefined();
  expect((queue as Record<string, unknown>).BullMQQueueDriver).toBeUndefined();
  expect((queue as Record<string, unknown>).RabbitMQQueueDriver).toBeUndefined();
  expect(typeof queue.QueueManager.prototype.close).toBe("function");
  expect(typeof queue.QueueManager.prototype[Symbol.asyncDispose]).toBe("function");
});

test("@sunx/queue/redis exposes RedisQueueDriver and atomic Lua script constants", async () => {
  const redisEntry = await import("../src/drivers/redis.ts");
  expect(typeof redisEntry.RedisQueueDriver).toBe("function");
  expect(typeof redisEntry.PROMOTE_DELAYED_LUA).toBe("string");
  expect(typeof redisEntry.START_JOB_LUA).toBe("string");
  expect(typeof redisEntry.ACK_JOB_LUA).toBe("string");
});

test("QUEUE_ERROR_CODES covers SXQ8000–SXQ8009 and is frozen & unique", () => {
  expect(Object.isFrozen(queue.QUEUE_ERROR_CODES)).toBe(true);
  const codes = Object.values(queue.QUEUE_ERROR_CODES);
  expect(new Set(codes).size).toBe(codes.length);
  expect(codes.sort()).toEqual([
    "SXQ8000",
    "SXQ8001",
    "SXQ8002",
    "SXQ8003",
    "SXQ8004",
    "SXQ8005",
    "SXQ8006",
    "SXQ8007",
    "SXQ8008",
    "SXQ8009",
  ]);
});

test("error classes preserve names, inheritance, error codes and metadata", () => {
  const cause = new Error("root-cause");
  const errors = [
    new queue.QueueError("base", { cause }),
    new queue.QueueConfigurationError("config", { cause }),
    new queue.QueueDefinitionError("definition", { cause }),
    new queue.QueueDriverError("driver fail", {
      driver: "redis",
      operation: "enqueue",
      queue: "emails",
      cause,
    }),
    new queue.QueueSerializationError("serialize", undefined, { cause }),
    new queue.QueueCapabilityError("rabbitmq", "jobLookup", "emails"),
    new queue.QueueTimeoutError("emails", "job-1", 500),
    new queue.QueueNotFoundError("emails", "job-2"),
    new queue.QueueStoppedError(),
    new queue.DuplicateProcessorError("emails", "welcome"),
    new queue.UnrecoverableJobError("permanent", { cause }),
  ];

  expect(errors.map((e) => e.name)).toEqual([
    "QueueError",
    "QueueConfigurationError",
    "QueueDefinitionError",
    "QueueDriverError",
    "QueueSerializationError",
    "QueueCapabilityError",
    "QueueTimeoutError",
    "QueueNotFoundError",
    "QueueStoppedError",
    "DuplicateProcessorError",
    "UnrecoverableJobError",
  ]);
  expect(errors.map((e) => e.code)).toEqual([
    "SXQ8000",
    "SXQ8001",
    "SXQ8002",
    "SXQ8003",
    "SXQ8004",
    "SXQ8005",
    "SXQ8006",
    "SXQ8007",
    "SXQ8008",
    "SXQ8009",
    "SXQ8000",
  ]);
  expect(errors.every((e) => e instanceof queue.QueueError)).toBe(true);
  expect(errors[3]).toMatchObject({
    driver: "redis",
    operation: "enqueue",
    queue: "emails",
    cause,
  });
  expect(errors[4]).toMatchObject({ operation: "serialize", cause });
  expect(errors[5]).toMatchObject({ driver: "rabbitmq", capability: "jobLookup", queue: "emails" });
  expect(new queue.QueueCapabilityError("rabbitmq", "delay").message).toContain(
    'capability "delay"',
  );
  expect(errors[6]).toMatchObject({ queue: "emails", jobId: "job-1", timeout: 500 });
  expect(errors[7]).toMatchObject({ queue: "emails", jobId: "job-2" });
  expect(new queue.QueueNotFoundError("orders").message).toContain('"orders"');
  expect(errors[9]).toMatchObject({ queue: "emails", jobName: "welcome" });
  expect(queue.isUnrecoverableError(errors[10])).toBe(true);
  expect(queue.isUnrecoverableError({ unrecoverable: true })).toBe(true);
  expect(queue.isUnrecoverableError(new Error("retryable"))).toBe(false);
  expect(queue.isUnrecoverableError(null)).toBe(false);
});

test("QUEUE_EVENTS is frozen, unique, and matches cross-package naming regex", () => {
  expect(Object.isFrozen(queue.QUEUE_EVENTS)).toBe(true);
  const names = Object.values(queue.QUEUE_EVENTS);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) {
    expect(name).toMatch(/^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)+$/);
  }
  expect(names.sort()).toEqual([
    "queue.job.completed",
    "queue.job.deadLettered",
    "queue.job.enqueued",
    "queue.job.failed",
    "queue.job.retrying",
    "queue.job.started",
    "queue.job.timedOut",
    "queue.worker.started",
    "queue.worker.stopped",
  ]);
});

test("defineQueue provides typed queue facade and typed registerWorker overloads", async () => {
  const EmailJobs = queue.defineQueue<{
    welcome: { to: string };
    digest: { userId: number };
  }>("typed-emails");

  await using manager = queue.createQueueManager();
  const received: Array<string> = [];
  manager.registerWorker(EmailJobs, "welcome", (job) => {
    received.push(`welcome:${job.data.to}`);
  });
  manager.registerWorker(EmailJobs, "digest", (job) => {
    received.push(`digest:${job.data.userId}`);
  });
  await manager.start();

  const q = manager.queue(EmailJobs);
  await q.enqueue("welcome", { to: "ada@example.com" });
  await q.enqueueBatch([{ name: "digest", data: { userId: 42 } }]);
  await new Promise((r) => setTimeout(r, 20));
  expect(received.sort()).toEqual(["digest:42", "welcome:ada@example.com"]);
});
