import { expect, test } from "bun:test";
import { createApp, createEventBus, createLogger, defineModule, type EventBus } from "@sunx/core";
import {
  MemoryQueueDriver,
  QUEUE_ERROR_CODES,
  QUEUE_EVENTS,
  QueueDriverError,
  QueueManager,
  QueueModule,
  QueueTimeoutError,
  UnrecoverableJobError,
  type QueueObservation,
} from "@sunx/queue";
import {
  queueEventsTelemetry,
  queueTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "../index.ts";

function records() {
  const counters: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const histograms: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const telemetry: Telemetry = {
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };
  return { telemetry, counters, histograms };
}

const observation = (value: Partial<QueueObservation>): QueueObservation => ({
  kind: "completed",
  queue: "emails",
  jobId: "secret-job-id-123",
  jobName: "send-welcome",
  timestamp: Date.now(),
  ...value,
});

test("queueTelemetry forwards all 7 observation kinds, durations, delays, and error.code without leaking jobId", () => {
  const { telemetry, counters, histograms } = records();
  const observer = queueTelemetry(telemetry);

  // enqueued: delayMs === 0 不写入延迟直方图；delayMs > 0 写入
  observer.record(observation({ kind: "enqueued", delayMs: 0 }));
  observer.record(observation({ kind: "enqueued", delayMs: 250 }));
  observer.record(observation({ kind: "enqueued", delayMs: -10 }));

  // started
  observer.record(observation({ kind: "started" }));

  // completed: 含合法 durationMs（含 0）与不应记录的 delayMs
  observer.record(observation({ kind: "completed", durationMs: 14, delayMs: 999 }));
  observer.record(observation({ kind: "completed", durationMs: 0 }));

  // retrying: 0ms 与正数延迟均写入延迟直方图，不计入 queue.errors
  observer.record(
    observation({ kind: "retrying", delayMs: 0, durationMs: 6, error: new Error("temp") }),
  );
  observer.record(
    observation({ kind: "retrying", delayMs: 500, durationMs: 7, error: new Error("temp2") }),
  );
  observer.record(observation({ kind: "retrying", delayMs: Number.NaN, durationMs: Number.NaN }));

  // failed / deadLettered / timedOut: 均计入 queue.errors 并按需附带 error.code
  observer.record(
    observation({
      kind: "failed",
      durationMs: 20,
      error: new QueueDriverError("nack failed", { driver: "redis" }),
    }),
  );
  observer.record(observation({ kind: "failed", durationMs: 10, error: new Error("plain") }));
  observer.record(
    observation({ kind: "deadLettered", error: new UnrecoverableJobError("bad payload") }),
  );
  observer.record(observation({ kind: "deadLettered", error: { code: "" } }));
  observer.record(observation({ kind: "deadLettered", error: "raw-error" }));
  observer.record(observation({ kind: "deadLettered", error: null }));
  observer.record(
    observation({
      kind: "timedOut",
      durationMs: 100,
      error: new QueueTimeoutError("emails", "job-t1", 100),
    }),
  );

  // 空 queue/jobName 降级为 <unknown>，非法 durationMs/delayMs 被过滤
  observer.record(
    observation({
      kind: "completed",
      queue: "",
      jobName: "",
      durationMs: -5,
    }),
  );
  observer.record(
    observation({
      kind: "completed",
      queue: "inf-q",
      jobName: "inf-job",
      durationMs: Number.POSITIVE_INFINITY,
    }),
  );

  // 全部 7 种 outcome 均写入 queue.jobs
  for (const outcome of [
    "enqueued",
    "started",
    "completed",
    "retrying",
    "failed",
    "deadLettered",
    "timedOut",
  ]) {
    expect(counters).toContainEqual({
      name: "queue.jobs",
      value: 1,
      attributes: { "queue.name": "emails", "queue.job": "send-welcome", "queue.outcome": outcome },
    });
  }
  expect(counters).toContainEqual({
    name: "queue.jobs",
    value: 1,
    attributes: {
      "queue.name": "<unknown>",
      "queue.job": "<unknown>",
      "queue.outcome": "completed",
    },
  });

  // queue.errors 仅针对 failed / deadLettered / timedOut，且不统计 retrying
  const errorCounters = counters.filter((c) => c.name === "queue.errors");
  expect(errorCounters).toHaveLength(7);
  expect(errorCounters.some((c) => c.attributes?.["queue.outcome"] === "retrying")).toBe(false);
  expect(errorCounters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "failed",
      "error.code": QUEUE_ERROR_CODES.Driver,
    },
  });
  expect(errorCounters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "failed",
    },
  });
  expect(errorCounters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "deadLettered",
      "error.code": QUEUE_ERROR_CODES.Queue,
    },
  });
  expect(errorCounters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "timedOut",
      "error.code": QUEUE_ERROR_CODES.Timeout,
    },
  });

  // 延迟直方图：仅 enqueued(delayMs > 0) 与 retrying(delayMs >= 0)
  const delayHistograms = histograms.filter((h) => h.name === "queue.job.delay");
  expect(delayHistograms).toEqual([
    {
      name: "queue.job.delay",
      value: 250,
      attributes: {
        "queue.name": "emails",
        "queue.job": "send-welcome",
        "queue.outcome": "enqueued",
      },
    },
    {
      name: "queue.job.delay",
      value: 0,
      attributes: {
        "queue.name": "emails",
        "queue.job": "send-welcome",
        "queue.outcome": "retrying",
      },
    },
    {
      name: "queue.job.delay",
      value: 500,
      attributes: {
        "queue.name": "emails",
        "queue.job": "send-welcome",
        "queue.outcome": "retrying",
      },
    },
  ]);

  // 耗时直方图包含 0 与合法正值，过滤负数/NaN/Infinity
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 14,
    attributes: {
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "completed",
    },
  });
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 0,
    attributes: {
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "completed",
    },
  });
  expect(histograms.filter((h) => h.attributes?.["queue.name"] === "<unknown>")).toHaveLength(0);
  expect(histograms.filter((h) => h.attributes?.["queue.name"] === "inf-q")).toHaveLength(0);

  // 绝不泄漏 jobId
  for (const entry of [...counters, ...histograms]) {
    expect(JSON.stringify(entry.attributes)).not.toContain("secret-job-id-123");
  }
});

test("queueTelemetry supports QueueTelemetryOptions driver and custom attributes precedence", () => {
  const { telemetry, counters, histograms } = records();
  const mutableAttrs: Record<string, string> = {
    "queue.cluster": "primary",
    "queue.driver": "should-not-overwrite",
    "queue.name": "should-not-overwrite",
    "queue.job": "should-not-overwrite",
    "queue.outcome": "should-not-overwrite",
    "error.code": "should-not-overwrite",
  };
  const observer = queueTelemetry(telemetry, {
    driver: "redis",
    attributes: mutableAttrs,
  });
  mutableAttrs["queue.cluster"] = "mutated";

  observer.record(observation({ kind: "completed", durationMs: 12 }));
  observer.record(
    observation({
      kind: "timedOut",
      durationMs: 50,
      error: new QueueTimeoutError("emails", "job-1", 50),
    }),
  );

  expect(counters).toContainEqual({
    name: "queue.jobs",
    value: 1,
    attributes: {
      "queue.cluster": "primary",
      "queue.driver": "redis",
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "completed",
      "error.code": "should-not-overwrite",
    },
  });
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 12,
    attributes: {
      "queue.cluster": "primary",
      "queue.driver": "redis",
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "completed",
      "error.code": "should-not-overwrite",
    },
  });
  expect(counters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: {
      "queue.cluster": "primary",
      "queue.driver": "redis",
      "queue.name": "emails",
      "queue.job": "send-welcome",
      "queue.outcome": "timedOut",
      "error.code": QUEUE_ERROR_CODES.Timeout,
    },
  });

  // 空字符串 driver 视为未配置；仅 attributes 与仅 driver 均可独立工作
  const { telemetry: t2, counters: c2 } = records();
  queueTelemetry(t2, { driver: "", attributes: { env: "prod" } }).record(
    observation({ kind: "started" }),
  );
  expect(c2[0]!.attributes).toEqual({
    env: "prod",
    "queue.name": "emails",
    "queue.job": "send-welcome",
    "queue.outcome": "started",
  });

  const { telemetry: t3, counters: c3 } = records();
  queueTelemetry(t3, { driver: "bullmq" }).record(observation({ kind: "started" }));
  expect(c3[0]!.attributes).toEqual({
    "queue.driver": "bullmq",
    "queue.name": "emails",
    "queue.job": "send-welcome",
    "queue.outcome": "started",
  });
});

test("queueTelemetry supports partial Telemetry and isolates sync/async adapter failures", async () => {
  const noopObserver = queueTelemetry({});
  expect(() =>
    noopObserver.record(observation({ kind: "timedOut", durationMs: 10, delayMs: 5 })),
  ).not.toThrow();

  const syncObserver = queueTelemetry({
    counter() {
      throw new Error("adapter");
    },
    histogram() {
      throw new Error("adapter");
    },
  });
  expect(() =>
    syncObserver.record(observation({ kind: "retrying", durationMs: 10, delayMs: 5 })),
  ).not.toThrow();
  expect(() =>
    syncObserver.record(observation({ kind: "failed", durationMs: 10, error: new Error("err") })),
  ).not.toThrow();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const asyncObserver = queueTelemetry({
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    });
    asyncObserver.record(observation({ kind: "retrying", durationMs: 5, delayMs: 10 }));
    asyncObserver.record(
      observation({ kind: "failed", durationMs: 8, error: new UnrecoverableJobError("x") }),
    );
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("queueEventsTelemetry records all 9 QUEUE_EVENTS, timeout fallback, worker lifecycle, and malformed payloads", () => {
  const { telemetry, counters, histograms } = records();
  const events = createEventBus();
  const unsubscribe = queueEventsTelemetry(events, telemetry);

  events.emit(QUEUE_EVENTS.JobEnqueued, {
    queue: "emails",
    jobId: "evt-job-1",
    jobName: "send",
    delayMs: 0,
    deduplicated: false,
    timestamp: 1,
  });
  events.emit(QUEUE_EVENTS.JobEnqueued, {
    queue: "emails",
    jobId: "evt-job-2",
    jobName: "send",
    delayMs: 120,
    deduplicated: false,
    timestamp: 2,
  });
  events.emit(QUEUE_EVENTS.JobStarted, {
    queue: "emails",
    jobId: "evt-job-1",
    jobName: "send",
    attempt: 1,
    maxAttempts: 3,
    startedAt: 3,
  });
  events.emit(QUEUE_EVENTS.JobCompleted, {
    queue: "emails",
    jobId: "evt-job-1",
    jobName: "send",
    attempt: 1,
    durationMs: 18,
    finishedAt: 21,
  });
  events.emit(QUEUE_EVENTS.JobRetrying, {
    queue: "emails",
    jobId: "evt-job-3",
    jobName: "send",
    attempt: 1,
    nextAttempt: 2,
    maxAttempts: 3,
    delayMs: 50,
    reason: "transient",
    timestamp: 22,
  });
  events.emit(QUEUE_EVENTS.JobFailed, {
    queue: "emails",
    jobId: "evt-job-3",
    jobName: "send",
    attempt: 3,
    maxAttempts: 3,
    durationMs: 25,
    reason: "permanent",
    unrecoverable: false,
    finishedAt: 23,
  });
  events.emit(QUEUE_EVENTS.JobDeadLettered, {
    queue: "emails",
    jobId: "evt-job-3",
    jobName: "send",
    attempts: 3,
    maxAttempts: 3,
    reason: "permanent",
    failedAt: 24,
  });
  // JobTimedOut 缺失 durationMs 时回退到 timeout
  events.emit(QUEUE_EVENTS.JobTimedOut, {
    queue: "emails",
    jobId: "evt-job-4",
    jobName: "slow",
    attempt: 1,
    timeout: 75,
    timestamp: 25,
  });
  // JobTimedOut 显式提供 durationMs 时优先使用 durationMs（同时支持可选 error.code）
  events.emit(QUEUE_EVENTS.JobTimedOut, {
    queue: "emails",
    jobId: "evt-job-5",
    jobName: "slow-explicit",
    attempt: 1,
    durationMs: 82,
    timeout: 75,
    error: new QueueTimeoutError("emails", "evt-job-5", 75),
    timestamp: 26,
  });
  // 非法/畸形负载与负数 timeout
  events.emit(QUEUE_EVENTS.JobTimedOut, { queue: "", jobName: "", timeout: -10 });
  events.emit(QUEUE_EVENTS.JobCompleted, null);

  // Worker 生命周期事件：携带 driver / 空 driver / 畸形负载
  events.emit(QUEUE_EVENTS.WorkerStarted, {
    queue: "emails",
    concurrency: 4,
    driver: "memory",
    timestamp: 30,
  });
  events.emit(QUEUE_EVENTS.WorkerStopped, {
    queue: "emails",
    driver: "",
    timestamp: 31,
  });
  events.emit(QUEUE_EVENTS.WorkerStopped, null);

  expect(counters).toContainEqual({
    name: "queue.jobs",
    value: 1,
    attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "enqueued" },
  });
  expect(counters).toContainEqual({
    name: "queue.jobs",
    value: 1,
    attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "completed" },
  });
  expect(counters).toContainEqual({
    name: "queue.jobs",
    value: 1,
    attributes: {
      "queue.name": "<unknown>",
      "queue.job": "<unknown>",
      "queue.outcome": "completed",
    },
  });
  expect(counters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "failed" },
  });
  expect(counters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "deadLettered" },
  });
  expect(counters).toContainEqual({
    name: "queue.errors",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.job": "slow-explicit",
      "queue.outcome": "timedOut",
      "error.code": QUEUE_ERROR_CODES.Timeout,
    },
  });

  // 耗时直方图包含 JobCompleted、JobFailed 以及 JobTimedOut 的 timeout 回退与显式 durationMs
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 18,
    attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "completed" },
  });
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 25,
    attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "failed" },
  });
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 75,
    attributes: { "queue.name": "emails", "queue.job": "slow", "queue.outcome": "timedOut" },
  });
  expect(histograms).toContainEqual({
    name: "queue.job.duration",
    value: 82,
    attributes: {
      "queue.name": "emails",
      "queue.job": "slow-explicit",
      "queue.outcome": "timedOut",
    },
  });
  expect(histograms.filter((h) => h.attributes?.["queue.name"] === "<unknown>")).toHaveLength(0);

  // 延迟直方图：仅延迟入队与重试
  expect(histograms.filter((h) => h.name === "queue.job.delay")).toEqual([
    {
      name: "queue.job.delay",
      value: 120,
      attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "enqueued" },
    },
    {
      name: "queue.job.delay",
      value: 50,
      attributes: { "queue.name": "emails", "queue.job": "send", "queue.outcome": "retrying" },
    },
  ]);

  // Worker 生命周期计数
  expect(counters).toContainEqual({
    name: "queue.worker.lifecycle",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.worker.action": "started",
      "queue.driver": "memory",
    },
  });
  expect(counters).toContainEqual({
    name: "queue.worker.lifecycle",
    value: 1,
    attributes: {
      "queue.name": "emails",
      "queue.worker.action": "stopped",
    },
  });
  expect(counters).toContainEqual({
    name: "queue.worker.lifecycle",
    value: 1,
    attributes: {
      "queue.name": "<unknown>",
      "queue.worker.action": "stopped",
    },
  });

  // 绝不泄漏 jobId
  for (const entry of [...counters, ...histograms]) {
    expect(JSON.stringify(entry.attributes)).not.toContain("evt-job-");
  }

  unsubscribe();
  const countAfterUnsub = counters.length;
  events.emit(QUEUE_EVENTS.JobCompleted, {
    queue: "emails",
    jobId: "late",
    jobName: "send",
    durationMs: 1,
  });
  events.emit(QUEUE_EVENTS.WorkerStarted, {
    queue: "emails",
    concurrency: 1,
    driver: "memory",
    timestamp: 99,
  });
  expect(counters).toHaveLength(countAfterUnsub);
});

test("queueEventsTelemetry applies QueueTelemetryOptions driver and attributes precedence on job and worker events", () => {
  const { telemetry, counters } = records();
  const events = createEventBus();
  const unsubscribe = queueEventsTelemetry(events, telemetry, {
    driver: "redis-primary",
    attributes: {
      "queue.cluster": "eu-west",
      "queue.name": "should-not-overwrite",
      "queue.driver": "should-not-overwrite",
      "queue.worker.action": "should-not-overwrite",
    },
  });

  events.emit(QUEUE_EVENTS.JobCompleted, {
    queue: "billing",
    jobId: "j1",
    jobName: "charge",
    durationMs: 9,
  });
  // 显式 options.driver 优先于事件负载的 driver，保持任务与 Worker 标签一致
  events.emit(QUEUE_EVENTS.WorkerStarted, {
    queue: "billing",
    concurrency: 2,
    driver: "redis",
    timestamp: 1,
  });

  expect(counters).toContainEqual({
    name: "queue.jobs",
    value: 1,
    attributes: {
      "queue.cluster": "eu-west",
      "queue.driver": "redis-primary",
      "queue.name": "billing",
      "queue.job": "charge",
      "queue.outcome": "completed",
      "queue.worker.action": "should-not-overwrite",
    },
  });
  expect(counters).toContainEqual({
    name: "queue.worker.lifecycle",
    value: 1,
    attributes: {
      "queue.cluster": "eu-west",
      "queue.driver": "redis-primary",
      "queue.name": "billing",
      "queue.worker.action": "started",
    },
  });

  unsubscribe();
});

test("queueEventsTelemetry unsubscribe is strictly idempotent and tolerates sync/async adapter failures", async () => {
  let unsubscribeCalls = 0;
  const fakeBus = {
    on() {
      return () => {
        unsubscribeCalls++;
      };
    },
  } as unknown as EventBus;

  const unsubFake = queueEventsTelemetry(fakeBus, {});
  unsubFake();
  expect(unsubscribeCalls).toBe(9);
  unsubFake();
  expect(unsubscribeCalls).toBe(9);

  const events = createEventBus();
  const unsubNoop = queueEventsTelemetry(events, {});
  expect(() =>
    events.emit(QUEUE_EVENTS.JobCompleted, { queue: "q", jobName: "j", durationMs: 3 }),
  ).not.toThrow();
  expect(() =>
    events.emit(QUEUE_EVENTS.WorkerStarted, { queue: "q", driver: "memory" }),
  ).not.toThrow();
  unsubNoop();

  const unsubSync = queueEventsTelemetry(events, {
    counter() {
      throw new Error("adapter");
    },
    histogram() {
      throw new Error("adapter");
    },
  });
  expect(() =>
    events.emit(QUEUE_EVENTS.JobFailed, { queue: "q", jobName: "j", durationMs: 3 }),
  ).not.toThrow();
  expect(() =>
    events.emit(QUEUE_EVENTS.WorkerStopped, { queue: "q", driver: "memory" }),
  ).not.toThrow();
  unsubSync();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const unsubAsync = queueEventsTelemetry(events, {
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    });
    events.emit(QUEUE_EVENTS.JobRetrying, { queue: "q", jobName: "j", delayMs: 10 });
    events.emit(QUEUE_EVENTS.WorkerStarted, { queue: "q", driver: "memory" });
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
    unsubAsync();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("queueTelemetry and queueEventsTelemetry integrate with real @sunx/core createApp, @sunx/queue QueueModule and MemoryQueueDriver", async () => {
  const observerRec = records();
  const eventRec = records();
  const driver = new MemoryQueueDriver();
  const logger = createLogger({ level: "silent" });

  const root = defineModule({
    name: "QueueTelemetryIntegration",
    imports: [
      QueueModule.forRoot({
        driver,
        autoStart: false,
        logger,
        observers: [queueTelemetry(observerRec.telemetry, { driver: driver.name })],
      }),
    ],
  });

  const app = createApp(root, { logger });
  const unsubscribe = queueEventsTelemetry(app.events, eventRec.telemetry);

  try {
    await app.init();
    const manager = app.get(QueueManager);

    let resolveDone!: () => void;
    const allSettled = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let remaining = 4;
    const markSettled = (): void => {
      remaining--;
      if (remaining === 0) resolveDone();
    };

    // 监听终态事件确保确定性等待（不依赖脆弱固定睡眠）
    app.events.on(QUEUE_EVENTS.JobCompleted, () => markSettled());
    app.events.on(QUEUE_EVENTS.JobDeadLettered, () => markSettled());

    let retryAttempts = 0;
    manager.registerWorker("notifications", async () => {}, { jobName: "send-welcome" });
    manager.registerWorker(
      "notifications",
      async () => {
        retryAttempts++;
        if (retryAttempts === 1) {
          throw new Error("temporary network glitch");
        }
      },
      {
        jobName: "send-retry",
        maxAttempts: 3,
        backoff: { type: "fixed", delayMs: 5 },
      },
    );
    manager.registerWorker(
      "notifications",
      async () => {
        throw new UnrecoverableJobError("invalid email format");
      },
      { jobName: "send-fatal", maxAttempts: 3 },
    );
    manager.registerWorker(
      "notifications",
      (job) =>
        new Promise<void>((resolve) => {
          job.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      { jobName: "send-timeout", maxAttempts: 1, timeout: 15 },
    );

    await manager.start();

    const queue = manager.queue<Record<string, unknown>>("notifications");
    const enqueuedIds: string[] = [];
    enqueuedIds.push((await queue.enqueue("send-welcome", { user: "alice" }, { delayMs: 5 })).id);
    enqueuedIds.push((await queue.enqueue("send-retry", { user: "bob" })).id);
    enqueuedIds.push((await queue.enqueue("send-fatal", { user: "bad" })).id);
    enqueuedIds.push((await queue.enqueue("send-timeout", { user: "slow" })).id);

    await allSettled;
    await manager.stop({ timeout: 500, abortRunning: true });

    // 1. 验证 QueueObserver（queueTelemetry）指标
    expect(observerRec.counters).toContainEqual({
      name: "queue.jobs",
      value: 1,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-welcome",
        "queue.outcome": "completed",
      },
    });
    expect(observerRec.counters).toContainEqual({
      name: "queue.jobs",
      value: 1,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-retry",
        "queue.outcome": "retrying",
      },
    });
    expect(observerRec.counters).toContainEqual({
      name: "queue.jobs",
      value: 1,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-retry",
        "queue.outcome": "completed",
      },
    });
    expect(observerRec.counters).toContainEqual({
      name: "queue.errors",
      value: 1,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-fatal",
        "queue.outcome": "failed",
        "error.code": QUEUE_ERROR_CODES.Queue,
      },
    });
    expect(observerRec.counters).toContainEqual({
      name: "queue.errors",
      value: 1,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-fatal",
        "queue.outcome": "deadLettered",
        "error.code": QUEUE_ERROR_CODES.Queue,
      },
    });
    expect(observerRec.counters).toContainEqual({
      name: "queue.errors",
      value: 1,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-timeout",
        "queue.outcome": "timedOut",
        "error.code": QUEUE_ERROR_CODES.Timeout,
      },
    });
    expect(observerRec.histograms).toContainEqual({
      name: "queue.job.delay",
      value: 5,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-welcome",
        "queue.outcome": "enqueued",
      },
    });
    expect(observerRec.histograms).toContainEqual({
      name: "queue.job.delay",
      value: 5,
      attributes: {
        "queue.driver": "memory",
        "queue.name": "notifications",
        "queue.job": "send-retry",
        "queue.outcome": "retrying",
      },
    });

    // 2. 验证 EventBus（queueEventsTelemetry）指标（含 Worker 启停与超时 timeout 回退）
    expect(eventRec.counters).toContainEqual({
      name: "queue.worker.lifecycle",
      value: 1,
      attributes: {
        "queue.name": "notifications",
        "queue.worker.action": "started",
        "queue.driver": "memory",
      },
    });
    expect(eventRec.counters).toContainEqual({
      name: "queue.worker.lifecycle",
      value: 1,
      attributes: {
        "queue.name": "notifications",
        "queue.worker.action": "stopped",
        "queue.driver": "memory",
      },
    });
    expect(eventRec.counters).toContainEqual({
      name: "queue.jobs",
      value: 1,
      attributes: {
        "queue.name": "notifications",
        "queue.job": "send-welcome",
        "queue.outcome": "completed",
      },
    });
    expect(eventRec.counters).toContainEqual({
      name: "queue.jobs",
      value: 1,
      attributes: {
        "queue.name": "notifications",
        "queue.job": "send-retry",
        "queue.outcome": "retrying",
      },
    });
    expect(eventRec.counters).toContainEqual({
      name: "queue.errors",
      value: 1,
      attributes: {
        "queue.name": "notifications",
        "queue.job": "send-fatal",
        "queue.outcome": "deadLettered",
      },
    });
    expect(eventRec.histograms).toContainEqual({
      name: "queue.job.duration",
      value: 15,
      attributes: {
        "queue.name": "notifications",
        "queue.job": "send-timeout",
        "queue.outcome": "timedOut",
      },
    });
    expect(eventRec.histograms).toContainEqual({
      name: "queue.job.delay",
      value: 5,
      attributes: {
        "queue.name": "notifications",
        "queue.job": "send-retry",
        "queue.outcome": "retrying",
      },
    });

    // 3. 两条通道均绝不泄漏 jobId
    for (const entry of [
      ...observerRec.counters,
      ...observerRec.histograms,
      ...eventRec.counters,
      ...eventRec.histograms,
    ]) {
      const serialized = JSON.stringify(entry.attributes);
      for (const id of enqueuedIds) {
        expect(serialized).not.toContain(id);
      }
    }
  } finally {
    unsubscribe();
    await app.close();
  }
});
