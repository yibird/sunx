import { expect, test } from "bun:test";
import { createApp, createEventBus, defineModule, type EventBus } from "@sunxjs/core";
import { SCHEDULE_EVENTS, ScheduleModule, Scheduler } from "@sunxjs/schedule";
import { scheduleTelemetry, type Telemetry, type TelemetryAttributes } from "../index.ts";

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

test("scheduleTelemetry records run outcomes, durations, skip reason and scheduler lifecycle", () => {
  const { telemetry, counters, histograms } = records();
  const events = createEventBus();
  const unsubscribe = scheduleTelemetry(events, telemetry);

  events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "job", runId: "r1", durationMs: 12 });
  events.emit(SCHEDULE_EVENTS.ScheduleFailed, {
    id: "job",
    runId: "r2",
    durationMs: 8,
    error: new Error("boom"),
  });
  events.emit(SCHEDULE_EVENTS.ScheduleTimedOut, { id: "slow", runId: "r3", timeout: 100 });
  events.emit(SCHEDULE_EVENTS.ScheduleTimedOut, {
    id: "slow-explicit",
    runId: "r3b",
    durationMs: 105,
    timeout: 100,
  });
  events.emit(SCHEDULE_EVENTS.ScheduleSkipped, { id: "job", runId: "r4", reason: "overlap" });
  events.emit(SCHEDULE_EVENTS.ScheduleSkipped, { id: "job-no-reason", runId: "r4b" });
  events.emit(SCHEDULE_EVENTS.ScheduleSkipped, {
    id: "job-empty-reason",
    runId: "r4c",
    reason: "",
  });
  events.emit(SCHEDULE_EVENTS.SchedulerStarted, {});
  events.emit(SCHEDULE_EVENTS.SchedulerStopping, {});
  events.emit(SCHEDULE_EVENTS.SchedulerStopped, { unfinished: [] });

  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: { "schedule.id": "job", "schedule.outcome": "succeeded" },
  });
  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: { "schedule.id": "slow", "schedule.outcome": "timedOut" },
  });
  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: {
      "schedule.id": "job",
      "schedule.outcome": "skipped",
      "schedule.skip.reason": "overlap",
    },
  });
  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: { "schedule.id": "job-no-reason", "schedule.outcome": "skipped" },
  });
  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: { "schedule.id": "job-empty-reason", "schedule.outcome": "skipped" },
  });
  expect(counters).toContainEqual({
    name: "scheduler.lifecycle",
    value: 1,
    attributes: { "scheduler.action": "started" },
  });
  expect(counters).toContainEqual({
    name: "scheduler.lifecycle",
    value: 1,
    attributes: { "scheduler.action": "stopping" },
  });
  expect(counters).toContainEqual({
    name: "scheduler.lifecycle",
    value: 1,
    attributes: { "scheduler.action": "stopped" },
  });

  // 耗时直方图包含 succeeded、failed 以及 timedOut（timeout 回退与显式 durationMs）
  expect(histograms).toContainEqual({
    name: "schedule.run.duration",
    value: 12,
    attributes: { "schedule.id": "job", "schedule.outcome": "succeeded" },
  });
  expect(histograms).toContainEqual({
    name: "schedule.run.duration",
    value: 8,
    attributes: { "schedule.id": "job", "schedule.outcome": "failed" },
  });
  expect(histograms).toContainEqual({
    name: "schedule.run.duration",
    value: 100,
    attributes: { "schedule.id": "slow", "schedule.outcome": "timedOut" },
  });
  expect(histograms).toContainEqual({
    name: "schedule.run.duration",
    value: 105,
    attributes: { "schedule.id": "slow-explicit", "schedule.outcome": "timedOut" },
  });

  unsubscribe();
  const before = counters.length;
  events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "job", runId: "r5", durationMs: 1 });
  expect(counters).toHaveLength(before);
});

test("scheduleTelemetry normalizes empty id and rejects negative, NaN or Infinity durations", () => {
  const { telemetry, counters, histograms } = records();
  const events = createEventBus();
  const unsubscribe = scheduleTelemetry(events, telemetry);

  events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "", durationMs: -5 });
  events.emit(SCHEDULE_EVENTS.ScheduleFailed, { id: undefined, durationMs: Number.NaN });
  events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, {
    id: "inf-job",
    durationMs: Number.POSITIVE_INFINITY,
  });
  events.emit(SCHEDULE_EVENTS.ScheduleTimedOut, { id: "neg-timeout", timeout: -10 });
  events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "zero-ok", durationMs: 0 });
  events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, null);

  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: { "schedule.id": "<unknown>", "schedule.outcome": "succeeded" },
  });
  expect(counters).toContainEqual({
    name: "schedule.runs",
    value: 1,
    attributes: { "schedule.id": "<unknown>", "schedule.outcome": "failed" },
  });
  // 只有 durationMs === 0 合法并写入直方图
  expect(histograms).toEqual([
    {
      name: "schedule.run.duration",
      value: 0,
      attributes: { "schedule.id": "zero-ok", "schedule.outcome": "succeeded" },
    },
  ]);

  unsubscribe();
});

test("scheduleTelemetry unsubscribe is strictly idempotent", () => {
  let unsubscribeCalls = 0;
  const fakeBus = {
    on() {
      return () => {
        unsubscribeCalls++;
      };
    },
  } as unknown as EventBus;

  const unsubscribe = scheduleTelemetry(fakeBus, {});
  unsubscribe();
  const afterFirst = unsubscribeCalls;
  expect(afterFirst).toBe(7);
  unsubscribe();
  expect(unsubscribeCalls).toBe(afterFirst);
});

test("scheduleTelemetry tolerates partial Telemetry and sync/async adapter failures", async () => {
  const events = createEventBus();

  // 空对象适配器
  const unsubNoop = scheduleTelemetry(events, {});
  expect(() =>
    events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "job", durationMs: 5 }),
  ).not.toThrow();
  expect(() => events.emit(SCHEDULE_EVENTS.SchedulerStarted, {})).not.toThrow();
  unsubNoop();

  // 同步抛错适配器
  const unsubSync = scheduleTelemetry(events, {
    counter() {
      throw new Error("adapter");
    },
    histogram() {
      throw new Error("adapter");
    },
  });
  expect(() => events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, null)).not.toThrow();
  expect(() =>
    events.emit(SCHEDULE_EVENTS.ScheduleFailed, { id: "job", durationMs: 3 }),
  ).not.toThrow();
  expect(() => events.emit(SCHEDULE_EVENTS.SchedulerStopped, {})).not.toThrow();
  unsubSync();

  // 异步拒绝适配器不触发 unhandledRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const unsubAsync = scheduleTelemetry(events, {
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    });
    events.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "job", durationMs: 4 });
    events.emit(SCHEDULE_EVENTS.SchedulerStarted, {});
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
    unsubAsync();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("scheduleTelemetry integrates with real @sunxjs/core EventBus and @sunxjs/schedule Scheduler", async () => {
  const { telemetry, counters, histograms } = records();
  const root = defineModule({
    name: "ScheduleTelemetryIntegration",
    imports: [ScheduleModule.forRoot({ autoStart: false, keepAlive: false })],
  });
  const app = createApp(root);
  const unsubscribe = scheduleTelemetry(app.events, telemetry);

  try {
    await app.init();
    const scheduler = app.get(Scheduler);

    let releaseOverlap!: () => void;
    const overlapBarrier = new Promise<void>((resolve) => {
      releaseOverlap = resolve;
    });

    scheduler.add(
      { id: "ok-job", kind: "interval", milliseconds: 60_000, enabled: false },
      async () => {},
    );
    scheduler.add(
      { id: "fail-job", kind: "interval", milliseconds: 60_000, enabled: false },
      async () => {
        throw new Error("task failed");
      },
    );
    scheduler.add(
      { id: "timeout-job", kind: "interval", milliseconds: 60_000, enabled: false, timeout: 15 },
      (context) =>
        new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    );
    scheduler.add(
      {
        id: "overlap-job",
        kind: "interval",
        milliseconds: 60_000,
        enabled: false,
        overlap: "skip",
      },
      async () => {
        await overlapBarrier;
      },
    );

    await scheduler.start();
    await scheduler.trigger("ok-job");
    await scheduler.trigger("fail-job");
    await scheduler.trigger("timeout-job");

    const firstRun = scheduler.trigger("overlap-job");
    const skippedRun = await scheduler.trigger("overlap-job");
    expect(skippedRun.status).toBe("skipped");
    releaseOverlap();
    await firstRun;

    await scheduler.stop({ timeout: 500, abortRunning: true });

    expect(counters).toContainEqual({
      name: "scheduler.lifecycle",
      value: 1,
      attributes: { "scheduler.action": "started" },
    });
    expect(counters).toContainEqual({
      name: "scheduler.lifecycle",
      value: 1,
      attributes: { "scheduler.action": "stopping" },
    });
    expect(counters).toContainEqual({
      name: "scheduler.lifecycle",
      value: 1,
      attributes: { "scheduler.action": "stopped" },
    });
    expect(counters).toContainEqual({
      name: "schedule.runs",
      value: 1,
      attributes: { "schedule.id": "ok-job", "schedule.outcome": "succeeded" },
    });
    expect(counters).toContainEqual({
      name: "schedule.runs",
      value: 1,
      attributes: { "schedule.id": "fail-job", "schedule.outcome": "failed" },
    });
    expect(counters).toContainEqual({
      name: "schedule.runs",
      value: 1,
      attributes: { "schedule.id": "timeout-job", "schedule.outcome": "timedOut" },
    });
    expect(counters).toContainEqual({
      name: "schedule.runs",
      value: 1,
      attributes: {
        "schedule.id": "overlap-job",
        "schedule.outcome": "skipped",
        "schedule.skip.reason": "overlap",
      },
    });

    // 超时任务通过 timeout 回退写入耗时直方图
    expect(histograms).toContainEqual({
      name: "schedule.run.duration",
      value: 15,
      attributes: { "schedule.id": "timeout-job", "schedule.outcome": "timedOut" },
    });
    expect(
      histograms.some(
        (h) =>
          h.attributes?.["schedule.id"] === "ok-job" &&
          h.attributes?.["schedule.outcome"] === "succeeded",
      ),
    ).toBe(true);
    expect(
      histograms.some(
        (h) =>
          h.attributes?.["schedule.id"] === "fail-job" &&
          h.attributes?.["schedule.outcome"] === "failed",
      ),
    ).toBe(true);
  } finally {
    unsubscribe();
    await app.close();
  }
});
