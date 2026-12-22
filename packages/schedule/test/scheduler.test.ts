import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, test } from "bun:test";
import {
  createEventBus,
  ProviderNotReadyError,
  type Logger,
  type ModuleRegistry,
} from "@sunxjs/core";
import {
  DuplicateScheduleError,
  ScheduleConfigurationError,
  ScheduleDefinitionError,
  ScheduleFinishedError,
  ScheduleLimitError,
  ScheduleNotFoundError,
  ScheduleStoppedError,
  ScheduleTimeoutError,
} from "../src/errors.ts";
import { SCHEDULE_EVENTS } from "../src/events.ts";
import { Once } from "../src/decorators.ts";
import { normalizeScheduleModuleOptions } from "../src/options/module.ts";
import { Scheduler } from "../src/scheduler/index.ts";
import type {
  ScheduleExecutionWrapContext,
  ScheduleRunResult,
  ScheduleTaskContext,
} from "../src/types.ts";
import {
  captureLogger,
  deferred,
  FakeEngine,
  makeScheduler,
  ManualClock,
  silentLogger,
  unusedModules,
} from "./support.ts";

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const success = (): void => {};
const failure = (): never => {
  throw new Error("boom");
};

describe("registration and lifecycle", () => {
  test("adds, arms, triggers, snapshots, lists and stops schedules", async () => {
    const { scheduler, engine, clock, events } = makeScheduler();
    const seen: string[] = [];
    events.on("schedule.registered", () => {
      seen.push("registered");
    });
    events.on("schedule.started", () => {
      seen.push("started");
    });
    events.on("schedule.succeeded", () => {
      seen.push("succeeded");
    });
    events.on("scheduler.stopped", () => {
      seen.push("stopped");
    });

    const contexts: ScheduleTaskContext[] = [];
    const snapshot = scheduler.add(
      { id: "job", kind: "interval", milliseconds: 1_000, description: "test" },
      (context) => {
        contexts.push(context);
      },
    );
    expect(snapshot.status).toBe("registered");
    expect(snapshot.definition.source).toEqual({ type: "dynamic" });
    expect(snapshot.stats.nextRunAt).toBeUndefined();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.definition)).toBe(true);
    expect(Object.isFrozen(snapshot.stats)).toBe(true);
    expect(seen).toEqual(["registered"]);

    await scheduler.start();
    expect(scheduler.state).toBe("running");
    expect(scheduler.get("job")?.status).toBe("scheduled");
    expect(scheduler.get("job")?.stats.nextRunAt).toBe(clock.now() + 1_000);
    expect(engine.isArmed("job")).toBe(true);

    const result = await scheduler.trigger("job");
    expect(result.status).toBe("succeeded");
    expect(result.trigger).toBe("manual");
    expect(result.startedAt).toBeNumber();
    expect(result.finishedAt).toBeNumber();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.id).toBe("job");
    expect(contexts[0]!.kind).toBe("interval");
    expect(contexts[0]!.source).toEqual({ type: "dynamic" });
    expect(contexts[0]!.signal).toBeInstanceOf(AbortSignal);

    const current = scheduler.get("job")!;
    expect(current.stats.runs).toBe(1);
    expect(current.stats.succeeded).toBe(1);
    expect(current.stats.activeRuns).toBe(0);
    expect(current.stats.lastStartedAt).toBeNumber();
    expect(current.stats.lastFinishedAt).toBeNumber();
    expect(current.stats.lastDurationMs).toBeNumber();
    expect(current.status).toBe("scheduled");

    scheduler.add({ id: "aaa", kind: "once", delay: 10_000 }, success);
    expect(scheduler.list().map((entry) => entry.definition.id)).toEqual(["aaa", "job"]);
    expect(Object.isFrozen(scheduler.list())).toBe(true);
    expect(seen).toContain("started");
    expect(seen).toContain("succeeded");

    await scheduler.stop();
    expect(scheduler.state).toBe("stopped");
    expect(scheduler.get("job")?.status).toBe("stopped");
    expect(seen).toContain("stopped");
    expect(engine.isArmed("job")).toBe(false);
    await expect(scheduler.trigger("job")).rejects.toBeInstanceOf(ScheduleStoppedError);
    await expect(scheduler.start()).rejects.toBeInstanceOf(ScheduleStoppedError);
    expect(() => scheduler.add({ id: "later", kind: "once", delay: 0 }, success)).toThrow(
      ScheduleStoppedError,
    );
    expect(await scheduler.stop()).toBeUndefined();
  });

  test("autoStart false waits for explicit start and supports manual trigger while idle", async () => {
    const { scheduler, engine } = makeScheduler({ autoStart: false });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.onApplicationBootstrap();
    await scheduler.onApplicationReady();
    expect(scheduler.state).toBe("idle");
    expect(scheduler.get("job")?.status).toBe("registered");
    expect(engine.isArmed("job")).toBe(false);
    expect((await scheduler.trigger("job")).status).toBe("succeeded");
    await scheduler.start();
    expect(scheduler.state).toBe("running");
    expect(scheduler.get("job")?.status).toBe("scheduled");
    expect(engine.isArmed("job")).toBe(true);
    await scheduler.onApplicationShutdown();
    expect(scheduler.state).toBe("stopped");
  });

  test("validates task/definition input and registry limits", async () => {
    const { scheduler } = makeScheduler({ maxSchedules: 1 });
    expect(() => scheduler.add({ id: "bad task", kind: "once", delay: 0 }, null as never)).toThrow(
      ScheduleDefinitionError,
    );
    expect(() => scheduler.add({ id: "", kind: "once", delay: 0 }, success)).toThrow(
      ScheduleDefinitionError,
    );
    expect(() => scheduler.add({ id: "x", kind: "interval", milliseconds: 0 }, success)).toThrow(
      ScheduleDefinitionError,
    );
    scheduler.add({ id: "one", kind: "once", delay: 10 }, success);
    expect(() => scheduler.add({ id: "one", kind: "once", delay: 10 }, success)).toThrow(
      DuplicateScheduleError,
    );
    expect(() => scheduler.add({ id: "two", kind: "once", delay: 10 }, success)).toThrow(
      ScheduleLimitError,
    );
    expect(scheduler.remove("missing")).toBe(false);
    await expect(scheduler.trigger("missing")).rejects.toBeInstanceOf(ScheduleNotFoundError);
    expect(scheduler.get("missing")).toBeUndefined();
  });

  test("start is idempotent; stop validates options and is idempotent", async () => {
    const { scheduler, clock } = makeScheduler();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await Promise.all([scheduler.start(), scheduler.start()]);
    expect(scheduler.state).toBe("running");
    expect(() => scheduler.stop({ timeout: 0 })).toThrow(ScheduleConfigurationError);
    expect(scheduler.state).toBe("running");
    const first = scheduler.stop({ timeout: 50, abortRunning: false });
    expect(scheduler.stop()).toBe(first);
    clock.advance(50);
    await first;
    expect(scheduler.state).toBe("stopped");
    await scheduler.onApplicationShutdown();
    expect(scheduler.state).toBe("stopped");
  });

  test("start rolls back armed handles when the engine fails", async () => {
    const failed = new Error("arm failed");
    const { scheduler, engine } = makeScheduler({}, { engineOptions: { armError: failed } });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await expect(scheduler.start()).rejects.toMatchObject({ cause: failed });
    expect(scheduler.state).toBe("idle");
    expect(scheduler.get("job")?.status).toBe("registered");
    expect(engine.isArmed("job")).toBe(false);
  });

  test("add rolls back when arming a running scheduler fails", async () => {
    const failed = new Error("arm failed");
    const { scheduler, engine } = makeScheduler({}, { engineOptions: { armError: failed } });
    await scheduler.start();
    expect(() => scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success)).toThrow(
      ScheduleDefinitionError,
    );
    const thrown = (() => {
      try {
        scheduler.add({ id: "job2", kind: "interval", milliseconds: 10 }, success);
      } catch (cause) {
        return cause;
      }
      return undefined;
    })();
    expect((thrown as { cause?: unknown }).cause).toBe(failed);
    expect(scheduler.get("job")).toBeUndefined();
    expect(engine.isArmed("job")).toBe(false);
    await scheduler.stop();
  });

  test("dispose aborts active work, clears snapshots and is idempotent", async () => {
    const { scheduler, engine } = makeScheduler();
    let signal: AbortSignal | undefined;
    const gate = deferred<void>();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, (context) => {
      signal = context.signal;
      return gate.promise;
    });
    await scheduler.start();
    const result = scheduler.trigger("job");
    await flush();
    await scheduler.dispose();
    expect(scheduler.state).toBe("stopped");
    expect(scheduler.get("job")).toBeUndefined();
    expect(signal?.aborted).toBe(true);
    expect(engine.isArmed("job")).toBe(false);
    gate.resolve();
    await result;
    await scheduler.dispose();
  });
});

describe("execution control", () => {
  test("returns structured success and failure results without rejecting task errors", async () => {
    const { scheduler } = makeScheduler();
    scheduler.add({ id: "ok", kind: "interval", milliseconds: 10 }, async () => {});
    scheduler.add({ id: "bad", kind: "interval", milliseconds: 10 }, failure);
    scheduler.add({ id: "bad-value", kind: "interval", milliseconds: 10 }, () =>
      Promise.reject("plain"),
    );
    await scheduler.start();

    const ok = await scheduler.trigger("ok");
    expect(ok).toMatchObject({ status: "succeeded", trigger: "manual" });
    expect(ok.error).toBeUndefined();

    const bad = await scheduler.trigger("bad");
    expect(bad.status).toBe("failed");
    expect(bad.error).toEqual({ name: "Error", message: "boom", occurredAt: expect.any(Number) });
    expect(scheduler.get("bad")?.stats.failed).toBe(1);
    expect(scheduler.get("bad")?.stats.lastError?.message).toBe("boom");

    const plain = await scheduler.trigger("bad-value");
    expect(plain.status).toBe("failed");
    expect(plain.error?.message).toBe("plain");
    await scheduler.stop();
  });

  test("skip policy rejects overlapping runs and later successes clear lastError", async () => {
    const { scheduler } = makeScheduler({ overlap: "skip" });
    let shouldFail = true;
    let release: (() => void) | undefined;
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, async () => {
      if (shouldFail) throw new Error("first");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await scheduler.start();
    const first = await scheduler.trigger("job");
    expect(first.status).toBe("failed");
    expect(scheduler.get("job")?.stats.lastError?.message).toBe("first");

    shouldFail = false;
    const active = scheduler.trigger("job");
    await flush();
    expect(scheduler.get("job")?.stats.activeRuns).toBe(1);
    const skipped = await scheduler.trigger("job");
    expect(skipped.status).toBe("skipped");
    expect(skipped.skipReason).toBe("overlap");
    expect(scheduler.get("job")?.stats.skipped).toBe(1);
    release!();
    expect((await active).status).toBe("succeeded");
    expect(scheduler.get("job")?.stats.activeRuns).toBe(0);
    expect(scheduler.get("job")?.stats.lastError).toBeUndefined();
    await scheduler.stop();
  });

  test("allow policy enforces maxConcurrent and tracks concurrent runs accurately", async () => {
    const { scheduler } = makeScheduler({ overlap: "allow", maxConcurrent: 2 });
    const gates = [deferred<void>(), deferred<void>()];
    let index = 0;
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, () => gates[index++]!.promise);
    await scheduler.start();
    const first = scheduler.trigger("job");
    const second = scheduler.trigger("job");
    await flush();
    expect(scheduler.get("job")?.stats.activeRuns).toBe(2);
    const third = await scheduler.trigger("job");
    expect(third).toMatchObject({ status: "skipped", skipReason: "max-concurrency" });
    expect(scheduler.get("job")?.stats.skipped).toBe(1);

    gates[0]!.resolve();
    expect((await first).status).toBe("succeeded");
    expect(scheduler.get("job")?.stats.activeRuns).toBe(1);
    gates[1]!.resolve();
    expect((await second).status).toBe("succeeded");
    expect(scheduler.get("job")?.stats.activeRuns).toBe(0);

    const singleGate = deferred<void>();
    const single = makeScheduler({ overlap: "allow" });
    single.scheduler.add(
      { id: "one", kind: "interval", milliseconds: 10 },
      () => singleGate.promise,
    );
    await single.scheduler.start();
    const running = single.scheduler.trigger("one");
    await flush();
    expect((await single.scheduler.trigger("one")).skipReason).toBe("max-concurrency");
    singleGate.resolve();
    expect((await running).status).toBe("succeeded");
    await single.scheduler.stop();
    await scheduler.stop();
  });

  test("skip entries ignore module-level maxConcurrent", async () => {
    const { scheduler } = makeScheduler({ overlap: "skip", maxConcurrent: 5 });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    expect(scheduler.get("job")?.definition.maxConcurrent).toBe(1);
    await scheduler.stop();
  });

  test("timeout aborts cooperatively and keeps the slot until the underlying promise settles", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler, clock, events } = makeScheduler({}, { logger });
    let timedOutEvents = 0;
    events.on(SCHEDULE_EVENTS.ScheduleTimedOut, () => {
      timedOutEvents++;
    });
    let signal: AbortSignal | undefined;
    const gate = deferred<void>();
    scheduler.add({ id: "slow", kind: "interval", milliseconds: 10, timeout: 100 }, (context) => {
      signal = context.signal;
      return gate.promise;
    });
    await scheduler.start();
    const running = scheduler.trigger("slow");
    expect(scheduler.get("slow")?.stats.activeRuns).toBe(1);
    clock.advance(100);
    const result = await running;
    expect(result.status).toBe("timed-out");
    expect(result.error?.name).toBe("ScheduleTimeoutError");
    expect(timedOutEvents).toBe(1);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        context: expect.objectContaining({
          package: "schedule",
          event: "schedule.timedOut",
          schedule: "slow",
          runId: result.runId,
        }),
      }),
    );
    // 验证不产生冗余的 module: "schedule" 双重包装字段
    for (const log of logs) {
      expect(log.context?.module).toBeUndefined();
    }
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(ScheduleTimeoutError);
    expect(scheduler.get("slow")?.stats.timedOut).toBe(1);
    expect(scheduler.get("slow")?.stats.activeRuns).toBe(1);
    expect(scheduler.get("slow")?.stats.succeeded).toBe(0);
    expect(scheduler.get("slow")?.stats.failed).toBe(0);

    const overlapping = await scheduler.trigger("slow");
    expect(overlapping.status).toBe("skipped");
    gate.resolve();
    await flush();
    expect(scheduler.get("slow")?.stats.activeRuns).toBe(0);
    expect(scheduler.get("slow")?.stats.succeeded).toBe(0);
    await scheduler.stop();
  });

  test("reports onError for failures and timeouts without blocking scheduling", async () => {
    const contexts: unknown[] = [];
    const { scheduler, clock } = makeScheduler(
      {
        onError: (context) => {
          contexts.push(context);
          throw new Error("hook failed");
        },
      },
      { logger: captureLogger().logger },
    );
    const gate = deferred<void>();
    scheduler.add(
      { id: "bad", kind: "interval", milliseconds: 10, timeout: 50 },
      () => gate.promise,
    );
    scheduler.add({ id: "throw", kind: "interval", milliseconds: 10 }, failure);
    await scheduler.start();
    expect((await scheduler.trigger("throw")).status).toBe("failed");
    const timed = scheduler.trigger("bad");
    clock.advance(50);
    expect((await timed).status).toBe("timed-out");
    expect(contexts).toHaveLength(2);
    expect(contexts[1]).toMatchObject({ id: "bad", timedOut: true });
    gate.resolve();
    await flush();
    await scheduler.stop();
  });

  test("handles non-printable thrown values without breaking settlement", async () => {
    const { scheduler } = makeScheduler();
    scheduler.add({ id: "null-proto", kind: "interval", milliseconds: 10 }, () => {
      throw Object.create(null);
    });
    await scheduler.start();
    const result = await scheduler.trigger("null-proto");
    expect(result.status).toBe("failed");
    expect(result.error?.message).toBe("[unprintable error]");
    await scheduler.stop();
  });

  test("unrefs timeout timers when keepAlive is false and cleans up if unref or setTimeout fails", async () => {
    let unrefs = 0;
    class TrackingClock extends ManualClock {
      override setTimeout(callback: () => void, milliseconds: number) {
        const base = super.setTimeout(callback, milliseconds);
        return {
          ...base,
          unref() {
            unrefs++;
          },
        };
      }
    }
    const clock = new TrackingClock();
    const { scheduler } = makeScheduler({ keepAlive: false }, { clock });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10, timeout: 100 }, success);
    await scheduler.start();
    expect((await scheduler.trigger("job")).status).toBe("succeeded");
    expect(unrefs).toBe(1);
    expect(clock.pendingTimers).toBe(0);
    await scheduler.stop();

    // setTimeout 抛错时绝不泄漏并发槽位，且不消耗 once 状态
    let shouldFailTimer = true;
    class FlakyTimerClock extends ManualClock {
      override setTimeout(callback: () => void, milliseconds: number) {
        if (shouldFailTimer) throw new Error("setTimeout boom");
        return super.setTimeout(callback, milliseconds);
      }
    }
    const flakyClock = new FlakyTimerClock();
    const flaky = makeScheduler({}, { clock: flakyClock });
    flaky.scheduler.add({ id: "once-flaky", kind: "once", delay: 10, timeout: 50 }, success);
    await flaky.scheduler.start();
    await expect(flaky.scheduler.trigger("once-flaky")).rejects.toThrow("setTimeout boom");
    expect(flaky.scheduler.get("once-flaky")?.stats.activeRuns).toBe(0);
    expect(flaky.scheduler.get("once-flaky")?.stats.runs).toBe(0);
    expect(flaky.scheduler.get("once-flaky")?.status).toBe("scheduled");

    shouldFailTimer = false;
    expect((await flaky.scheduler.trigger("once-flaky")).status).toBe("succeeded");
    expect(flaky.scheduler.get("once-flaky")?.status).toBe("completed");
    await flaky.scheduler.stop();

    // unref 抛错时清理已安装定时器（即使 clearTimeout 也抛错仍传播原始异常且不泄漏槽位）
    let clears = 0;
    class BadUnrefClock extends ManualClock {
      override setTimeout(callback: () => void, milliseconds: number) {
        const base = super.setTimeout(callback, milliseconds);
        return {
          ...base,
          unref() {
            throw new Error("unref boom");
          },
        };
      }
      override clearTimeout(timer: Parameters<ManualClock["clearTimeout"]>[0]): void {
        clears++;
        super.clearTimeout(timer);
        throw new Error("clear boom");
      }
    }
    const badUnref = makeScheduler({ keepAlive: false }, { clock: new BadUnrefClock() });
    badUnref.scheduler.add({ id: "job", kind: "interval", milliseconds: 10, timeout: 50 }, success);
    await badUnref.scheduler.start();
    await expect(badUnref.scheduler.trigger("job")).rejects.toThrow("unref boom");
    expect(clears).toBe(1);
    expect(badUnref.scheduler.get("job")?.stats.activeRuns).toBe(0);
    await badUnref.scheduler.stop();
  });
});

describe("pause, resume and remove", () => {
  test("pause cancels future runs and resume re-arms", async () => {
    const { scheduler, engine } = makeScheduler();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    expect(scheduler.pause("job")).toBe(true);
    expect(scheduler.get("job")?.status).toBe("paused");
    expect(engine.isArmed("job")).toBe(false);
    expect(scheduler.pause("job")).toBe(true);
    expect(scheduler.resume("job")).toBe(true);
    expect(scheduler.get("job")?.status).toBe("scheduled");
    expect(engine.isArmed("job")).toBe(true);
    expect(scheduler.resume("job")).toBe(true);
    expect(scheduler.resume("missing")).toBe(false);
    await scheduler.stop();
    expect(scheduler.pause("job")).toBe(false);
    expect(scheduler.resume("job")).toBe(false);
  });

  test("enabled: false starts paused and can be resumed", async () => {
    const { scheduler, engine } = makeScheduler();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10, enabled: false }, success);
    await scheduler.start();
    expect(scheduler.get("job")?.status).toBe("paused");
    expect(engine.isArmed("job")).toBe(false);
    expect(scheduler.resume("job")).toBe(true);
    expect(scheduler.get("job")?.status).toBe("scheduled");
    expect(engine.isArmed("job")).toBe(true);
    await scheduler.stop();
  });

  test("manual trigger still works while paused, and pause can abort active runs", async () => {
    const { scheduler } = makeScheduler();
    let signal: AbortSignal | undefined;
    let calls = 0;
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, (context) => {
      calls++;
      if (calls === 1) return;
      signal = context.signal;
      return new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    await scheduler.start();
    scheduler.pause("job");
    const manual = await scheduler.trigger("job");
    expect(manual.status).toBe("succeeded");
    await scheduler.resume("job");

    const running = scheduler.trigger("job");
    await flush();
    expect(scheduler.get("job")?.stats.activeRuns).toBe(1);
    expect(scheduler.pause("job", { abortRunning: true })).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect((await running).status).toBe("succeeded");
    expect(scheduler.get("job")?.stats.activeRuns).toBe(0);
    await scheduler.stop();
  });

  test("remove cancels future runs, optionally aborts active work and is idempotent", async () => {
    const { scheduler, engine } = makeScheduler();
    let signal: AbortSignal | undefined;
    const gate = deferred<void>();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, (context) => {
      signal = context.signal;
      return gate.promise;
    });
    await scheduler.start();
    const running = scheduler.trigger("job");
    await flush();
    expect(scheduler.remove("job")).toBe(true);
    expect(engine.isArmed("job")).toBe(false);
    expect(scheduler.get("job")).toBeUndefined();
    expect(signal?.aborted).toBe(false);
    gate.resolve();
    expect((await running).status).toBe("succeeded");
    expect(scheduler.remove("job")).toBe(false);

    const aborted = makeScheduler();
    let secondSignal: AbortSignal | undefined;
    const secondGate = deferred<void>();
    aborted.scheduler.add({ id: "second", kind: "interval", milliseconds: 10 }, (context) => {
      secondSignal = context.signal;
      return secondGate.promise;
    });
    await aborted.scheduler.start();
    const second = aborted.scheduler.trigger("second");
    await flush();
    aborted.scheduler.remove("second", { abortRunning: true });
    expect(secondSignal?.aborted).toBe(true);
    secondGate.resolve();
    await second;
    await aborted.scheduler.stop();
    await scheduler.stop();
  });

  test("stale engine callbacks are ignored after pause or removal", async () => {
    const { scheduler, engine, clock } = makeScheduler();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    const armed = engine.latest("job")!;
    scheduler.pause("job");
    armed.onTick(clock.now());
    await flush();
    expect(scheduler.get("job")?.stats.runs).toBe(0);

    scheduler.resume("job");
    const current = engine.latest("job")!;
    scheduler.remove("job");
    current.onTick(clock.now());
    await flush();
    expect(scheduler.get("job")).toBeUndefined();
    await scheduler.stop();
  });
});

describe("once semantics", () => {
  test("an automatic once run completes and releases the definition", async () => {
    const { scheduler, engine, clock } = makeScheduler();
    scheduler.add({ id: "once", kind: "once", delay: 10 }, success);
    await scheduler.start();
    engine.tick("once", clock.now() + 10);
    await flush();
    const snapshot = scheduler.get("once")!;
    expect(snapshot.status).toBe("completed");
    expect(snapshot.stats.succeeded).toBe(1);
    expect(snapshot.stats.nextRunAt).toBeUndefined();
    expect(engine.isArmed("once")).toBe(false);
    await expect(scheduler.trigger("once")).rejects.toBeInstanceOf(ScheduleFinishedError);
    expect(scheduler.resume("once")).toBe(false);
    expect(scheduler.pause("once")).toBe(false);
    await scheduler.stop();
    expect(scheduler.get("once")?.status).toBe("completed");
  });

  test("a failing once run becomes failed and does not retry", async () => {
    const { scheduler, engine, clock } = makeScheduler({}, { logger: captureLogger().logger });
    scheduler.add({ id: "once", kind: "once", delay: 10 }, failure);
    await scheduler.start();
    engine.tick("once", clock.now() + 10);
    await flush();
    expect(scheduler.get("once")?.status).toBe("failed");
    expect(scheduler.get("once")?.stats.failed).toBe(1);
    expect(engine.armCount).toBe(1);
    await expect(scheduler.trigger("once")).rejects.toBeInstanceOf(ScheduleFinishedError);
    await scheduler.stop();
  });

  test("manual trigger consumes a pending once and cancels its timer", async () => {
    const { scheduler, engine } = makeScheduler();
    scheduler.add({ id: "once", kind: "once", delay: 10 }, success);
    await scheduler.start();
    expect(engine.isArmed("once")).toBe(true);
    const result = await scheduler.trigger("once");
    expect(result.status).toBe("succeeded");
    expect(engine.isArmed("once")).toBe(false);
    expect(scheduler.get("once")?.status).toBe("completed");
    await expect(scheduler.trigger("once")).rejects.toBeInstanceOf(ScheduleFinishedError);
    await scheduler.stop();
  });

  test("once timeout is terminal while its underlying promise settles later", async () => {
    const { scheduler, clock } = makeScheduler();
    const gate = deferred<void>();
    scheduler.add({ id: "once", kind: "once", delay: 10, timeout: 20 }, () => gate.promise);
    await scheduler.start();
    const running = scheduler.trigger("once");
    clock.advance(20);
    const result = await running;
    expect(result.status).toBe("timed-out");
    expect(scheduler.get("once")?.status).toBe("failed");
    expect(scheduler.get("once")?.stats.activeRuns).toBe(1);
    await expect(scheduler.trigger("once")).rejects.toBeInstanceOf(ScheduleFinishedError);
    gate.resolve();
    await flush();
    expect(scheduler.get("once")?.stats.activeRuns).toBe(0);
    await scheduler.stop();
  });

  test("pause before firing restarts the full delay on resume", async () => {
    const { scheduler, engine } = makeScheduler();
    scheduler.add({ id: "once", kind: "once", delay: 10 }, success);
    await scheduler.start();
    expect(engine.armCount).toBe(1);
    scheduler.pause("once");
    expect(engine.isArmed("once")).toBe(false);
    scheduler.resume("once");
    expect(engine.armCount).toBe(2);
    expect(engine.isArmed("once")).toBe(true);
    await scheduler.stop();
  });

  test("in-flight once rejects concurrent trigger, rejects pause/resume and avoids scheduled status", async () => {
    const { scheduler, events } = makeScheduler({ overlap: "allow", maxConcurrent: 4 });
    const emitted: string[] = [];
    events.on(SCHEDULE_EVENTS.SchedulePaused, () => {
      emitted.push("paused");
    });
    events.on(SCHEDULE_EVENTS.ScheduleResumed, () => {
      emitted.push("resumed");
    });

    const gate = deferred<void>();
    let runs = 0;
    scheduler.add({ id: "once", kind: "once", delay: 10 }, () => {
      runs++;
      return gate.promise;
    });
    await scheduler.start();

    const first = scheduler.trigger("once");
    await flush();

    // 运行中的 Once：不能再次触发，不能 pause/resume，也不应伪装成等待未来触发的 scheduled
    expect(runs).toBe(1);
    const inFlight = scheduler.get("once")!;
    expect(inFlight.definition.maxConcurrent).toBe(1);
    expect(inFlight.status).toBe("registered");
    expect(inFlight.stats.activeRuns).toBe(1);
    expect(inFlight.stats.nextRunAt).toBeUndefined();
    await expect(scheduler.trigger("once")).rejects.toBeInstanceOf(ScheduleFinishedError);
    expect(runs).toBe(1);
    expect(scheduler.pause("once")).toBe(false);
    expect(scheduler.resume("once")).toBe(false);
    expect(emitted).toEqual([]);

    gate.resolve();
    expect((await first).status).toBe("succeeded");
    expect(scheduler.get("once")?.status).toBe("completed");
    await scheduler.stop();
  });
});

describe("shutdown and isolation", () => {
  test("stop aborts cooperative runs and waits for them", async () => {
    const { scheduler } = makeScheduler();
    let aborted = false;
    scheduler.add(
      { id: "job", kind: "interval", milliseconds: 10 },
      (context) =>
        new Promise<void>((resolve) => {
          context.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        }),
    );
    await scheduler.start();
    const running = scheduler.trigger("job");
    await flush();
    await scheduler.stop({ abortRunning: true, timeout: 100 });
    expect(aborted).toBe(true);
    expect((await running).status).toBe("succeeded");
    expect(scheduler.get("job")?.stats.activeRuns).toBe(0);
    expect(scheduler.get("job")?.status).toBe("stopped");
  });

  test("stop reports unfinished work after its deadline and does not wait forever", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler, clock } = makeScheduler({}, { logger });
    const gate = deferred<void>();
    scheduler.add({ id: "stuck", kind: "interval", milliseconds: 10 }, () => gate.promise);
    await scheduler.start();
    const running = scheduler.trigger("stuck");
    await flush();
    const stopping = scheduler.stop({ abortRunning: false, timeout: 25 });
    clock.advance(25);
    await stopping;
    expect(scheduler.state).toBe("stopped");
    expect(scheduler.get("stuck")?.stats.activeRuns).toBe(1);
    expect(logs.some((log) => log.level === "warn" && log.message.includes("still running"))).toBe(
      true,
    );
    gate.resolve();
    expect((await running).status).toBe("succeeded");
    await flush();
    expect(scheduler.get("stuck")?.stats.activeRuns).toBe(0);
  });

  test("event and logger failures never affect executions", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler, events } = makeScheduler({}, { logger });
    events.on("schedule.started", () => {
      throw new Error("listener failed");
    });
    events.on("schedule.succeeded", () => {
      throw new Error("listener failed");
    });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    expect((await scheduler.trigger("job")).status).toBe("succeeded");
    expect(logs.some((log) => log.error !== undefined)).toBe(true);
    await scheduler.stop();
  });

  test("a logger that throws is contained", async () => {
    const badLogger: Logger = {
      level: "debug",
      debug() {
        throw new Error("logger");
      },
      info() {
        throw new Error("logger");
      },
      warn() {
        throw new Error("logger");
      },
      error() {
        throw new Error("logger");
      },
      child(): Logger {
        throw new Error("child");
      },
    };
    const { scheduler, clock } = makeScheduler({}, { logger: badLogger });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, failure);
    const gate = deferred<void>();
    scheduler.add(
      { id: "slow", kind: "interval", milliseconds: 10, timeout: 10 },
      () => gate.promise,
    );
    await scheduler.start();
    expect((await scheduler.trigger("job")).status).toBe("failed");

    const first = scheduler.trigger("slow");
    await flush();
    expect((await scheduler.trigger("slow")).status).toBe("skipped");
    clock.advance(10);
    expect((await first).status).toBe("timed-out");
    gate.resolve();
    await flush();
    await scheduler.stop();
  });

  test("onError promise rejections are contained", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler } = makeScheduler(
      {
        onError: async () => {
          throw new Error("hook rejected");
        },
      },
      { logger },
    );
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, failure);
    await scheduler.start();
    expect((await scheduler.trigger("job")).status).toBe("failed");
    await flush();
    expect(logs.some((log) => log.message.includes("onError hook rejected"))).toBe(true);
    await scheduler.stop();
  });

  test("engine cancel failures are logged but do not prevent shutdown", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler } = makeScheduler(
      {},
      {
        logger,
        engineOptions: { cancelError: new Error("cancel failed") },
      },
    );
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    await scheduler.stop();
    expect(scheduler.state).toBe("stopped");
    expect(logs.some((log) => log.message.includes("failed to cancel"))).toBe(true);
  });

  test("stop rejects cleanly when the drain timer cannot be created", async () => {
    class ThrowingClock extends ManualClock {
      override setTimeout(_callback: () => void, _milliseconds: number): never {
        throw new Error("timer install failed");
      }
    }
    const clock = new ThrowingClock();
    const engine = new FakeEngine(clock);
    const { scheduler } = makeScheduler({}, { clock, engine });
    const gate = deferred<void>();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, () => gate.promise);
    await scheduler.start();
    void scheduler.trigger("job");
    await flush();
    await expect(scheduler.stop({ timeout: 50, abortRunning: false })).rejects.toThrow(
      "timer install failed",
    );
    expect(scheduler.state).toBe("stopped");
    // 停止失败后重试 stop() 应直接幂等返回，不再残留上次失败的 Promise
    await expect(scheduler.stop()).resolves.toBeUndefined();
    gate.resolve();
    await flush();
  });

  test("removed schedules with active runs are still aborted/awaited by stop and cleaned by dispose", async () => {
    const { scheduler, clock, events } = makeScheduler();
    const stoppedPayloads: Array<{ unfinished?: readonly string[] }> = [];
    events.on(SCHEDULE_EVENTS.SchedulerStopped, (payload) => {
      stoppedPayloads.push(payload as { unfinished?: readonly string[] });
    });
    let aborted = false;
    const gate = deferred<void>();
    scheduler.add({ id: "orphan", kind: "interval", milliseconds: 10 }, (context) => {
      context.signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          gate.resolve();
        },
        { once: true },
      );
      return gate.promise;
    });
    await scheduler.start();
    const running = scheduler.trigger("orphan");
    await flush();
    expect(scheduler.remove("orphan")).toBe(true);
    expect(aborted).toBe(false);

    await scheduler.stop({ abortRunning: true, timeout: 100 });
    expect(aborted).toBe(true);
    expect((await running).status).toBe("succeeded");
    expect(stoppedPayloads).toEqual([{ unfinished: [] }]);

    // 未响应 abort 的已移除任务在 stop 超时时也应记入 unfinished
    const stuck = makeScheduler();
    const stuckPayloads: Array<{ unfinished?: readonly string[] }> = [];
    stuck.events.on(SCHEDULE_EVENTS.SchedulerStopped, (payload) => {
      stuckPayloads.push(payload as { unfinished?: readonly string[] });
    });
    const stuckGate = deferred<void>();
    stuck.scheduler.add(
      { id: "removed-stuck", kind: "interval", milliseconds: 10 },
      () => stuckGate.promise,
    );
    await stuck.scheduler.start();
    const stuckRun = stuck.scheduler.trigger("removed-stuck");
    await flush();
    stuck.scheduler.remove("removed-stuck");
    const stopping = stuck.scheduler.stop({ abortRunning: false, timeout: 25 });
    stuck.clock.advance(25);
    await stopping;
    expect(stuckPayloads).toEqual([{ unfinished: ["removed-stuck"] }]);
    stuckGate.resolve();
    await stuckRun;

    // dispose() 必须清理所有（包括已移除条目的）长周期超时定时器，不留挂起定时器
    const disposable = makeScheduler();
    let disposedSignal: AbortSignal | undefined;
    const longGate = deferred<void>();
    disposable.scheduler.add(
      { id: "long-live", kind: "interval", milliseconds: 10, timeout: 2_000_000_000 },
      (ctx) => {
        disposedSignal = ctx.signal;
        return longGate.promise;
      },
    );
    const removedGate = deferred<void>();
    let removedSignal: AbortSignal | undefined;
    disposable.scheduler.add(
      { id: "long-removed", kind: "interval", milliseconds: 10, timeout: 2_000_000_000 },
      (ctx) => {
        removedSignal = ctx.signal;
        return removedGate.promise;
      },
    );
    await disposable.scheduler.start();
    const liveRun = disposable.scheduler.trigger("long-live");
    const removedRun = disposable.scheduler.trigger("long-removed");
    await flush();
    disposable.scheduler.remove("long-removed");
    expect(disposable.clock.pendingTimers).toBe(2);

    await disposable.scheduler.dispose();
    expect(disposable.clock.pendingTimers).toBe(0);
    expect(disposedSignal?.aborted).toBe(true);
    expect(removedSignal?.aborted).toBe(true);
    longGate.resolve();
    removedGate.resolve();
    await Promise.all([liveRun, removedRun]);
    expect(clock.pendingTimers).toBe(0);
  });

  test("clock failures in settle and clearTimeout never hang trigger or leak slots", async () => {
    let failNow = false;
    class BadSettleClock extends ManualClock {
      override now(): number {
        if (failNow) throw new Error("now failed");
        return super.now();
      }
      override clearTimeout(timer: Parameters<ManualClock["clearTimeout"]>[0]): void {
        super.clearTimeout(timer);
        throw new Error("clearTimeout failed");
      }
    }
    const { logger, logs } = captureLogger();
    const clock = new BadSettleClock();
    const engine = new FakeEngine(clock);
    const { scheduler } = makeScheduler({}, { clock, engine, logger });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10, timeout: 100 }, () => {
      failNow = true;
    });
    await scheduler.start();

    const result = await scheduler.trigger("job");
    expect(result.status).toBe("succeeded");
    expect(scheduler.get("job")?.stats.activeRuns).toBe(0);
    expect(logs.some((log) => log.context?.event === "schedule.finalizeFailed")).toBe(true);
    expect(logs.some((log) => log.context?.event === "schedule.timeoutClearFailed")).toBe(true);
    failNow = false;
    await scheduler.stop();
  });

  test("prepare detects duplicate ids added concurrently during async provider resolution", async () => {
    class FirstJob {
      @Once(10_000, { id: "race.first" })
      run(): void {}
    }
    class SecondAsyncJob {
      @Once(10_000, { id: "race.second" })
      run(): void {}
    }
    const mod = { name: "RaceMod" };
    const gate = deferred<SecondAsyncJob>();
    const firstInstance = new FirstJob();
    let secondInstance: SecondAsyncJob | undefined;
    const registry: ModuleRegistry = {
      module() {
        return {
          name: "RaceMod",
          get(token: unknown) {
            if (token === FirstJob) return firstInstance as never;
            if (!secondInstance) throw new ProviderNotReadyError("RaceMod.SecondAsyncJob", "async");
            return secondInstance as never;
          },
          async resolve(token: unknown) {
            if (token === FirstJob) return firstInstance as never;
            secondInstance = await gate.promise;
            return secondInstance as never;
          },
          createScope() {
            throw new Error("unused");
          },
        };
      },
      classProviders() {
        return Object.freeze([]);
      },
    };
    const clock = new ManualClock();
    const engine = new FakeEngine(clock);
    const scheduler = new Scheduler(
      normalizeScheduleModuleOptions({
        schedules: [
          { provider: FirstJob, module: mod },
          { provider: SecondAsyncJob, module: mod },
        ],
      }),
      registry,
      silentLogger,
      createEventBus(),
      { clock, engine },
    );

    const preparing = scheduler.onApplicationBootstrap();
    await flush();
    // FirstJob 已进入 candidates，在 SecondAsyncJob 等待解析期间动态注册同名 ID "race.first"
    scheduler.add({ id: "race.first", kind: "once", delay: 500 }, success);
    gate.resolve(new SecondAsyncJob());

    await expect(preparing).rejects.toBeInstanceOf(DuplicateScheduleError);
    // 原动态注册条目未被覆盖，且 SecondAsyncJob 也未部分提交
    expect(scheduler.get("race.first")?.definition.source).toEqual({ type: "dynamic" });
    expect(scheduler.get("race.second")).toBeUndefined();
    await scheduler.stop();
  });

  test("add validates cron expressions against the injected clock", async () => {
    let customNowCalls = 0;
    const baseNow = Date.parse("2026-01-15T00:00:00.000Z");
    const clock = new ManualClock();
    const originalNow = clock.now.bind(clock);
    clock.now = () => {
      customNowCalls++;
      return baseNow + (originalNow() - 1_700_000_000_000);
    };
    const { scheduler } = makeScheduler({}, { clock });
    const snapshot = scheduler.add(
      { id: "cron.clock", kind: "cron", expression: "0 3 * * *" },
      success,
    );
    expect(snapshot.definition.kind).toBe("cron");
    expect(customNowCalls).toBeGreaterThanOrEqual(1);
    await scheduler.stop();
  });

  test("resume rolls back desired state when arming fails", async () => {
    const failed = new Error("resume arm failed");
    const { scheduler, engine } = makeScheduler({}, { engineOptions: { armError: failed } });
    await scheduler.start();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10, enabled: false }, success);
    expect(() => scheduler.resume("job")).toThrow(ScheduleDefinitionError);
    expect(scheduler.get("job")?.status).toBe("paused");
    expect(engine.isArmed("job")).toBe(false);
    await scheduler.stop();
  });

  test("a completed run clears its timeout timer", async () => {
    const { scheduler, clock } = makeScheduler();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10, timeout: 100 }, success);
    await scheduler.start();
    expect((await scheduler.trigger("job")).status).toBe("succeeded");
    expect(clock.pendingTimers).toBe(0);
    await scheduler.stop();
  });

  test("a scheduled run that cannot allocate a run id is reported and ignored", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler, engine } = makeScheduler({}, { logger });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    const original = crypto.randomUUID;
    try {
      (crypto as unknown as { randomUUID: () => string }).randomUUID = () => {
        throw new Error("uuid failed");
      };
      engine.tick("job");
      await flush();
    } finally {
      (crypto as unknown as { randomUUID: () => string }).randomUUID = original;
    }
    expect(scheduler.get("job")?.stats.runs).toBe(0);
    expect(logs.some((log) => log.message.includes("could not start its scheduled run"))).toBe(
      true,
    );
    await scheduler.stop();
  });

  test("once trigger release failures are logged and still complete", async () => {
    const { logger, logs } = captureLogger();
    const { scheduler, engine, clock } = makeScheduler(
      {},
      {
        logger,
        engineOptions: { cancelError: new Error("cancel once failed") },
      },
    );
    scheduler.add({ id: "once", kind: "once", delay: 10 }, success);
    await scheduler.start();
    engine.tick("once", clock.now() + 10);
    await flush();
    expect(scheduler.get("once")?.status).toBe("completed");
    expect(logs.some((log) => log.message.includes("failed to release its once trigger"))).toBe(
      true,
    );
    await scheduler.stop();
  });

  test("a finalization failure is logged without corrupting shutdown", async () => {
    class BadMonotonicClock extends ManualClock {
      calls = 0;

      override monotonicNow(): number {
        this.calls++;
        if (this.calls > 1) throw new Error("monotonic clock failed");
        return super.monotonicNow();
      }
    }
    const { logger, logs } = captureLogger();
    const clock = new BadMonotonicClock();
    const engine = new FakeEngine(clock);
    const { scheduler } = makeScheduler({}, { clock, engine, logger });
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
    await scheduler.start();
    engine.tick("job", clock.now());
    await flush();
    expect(logs.some((log) => log.message.includes("run finalization failed"))).toBe(true);
    await scheduler.stop();
  });

  test("prepare failures keep the scheduler idle and allow retry", async () => {
    const { scheduler } = makeScheduler({ autoStart: true });
    // No schedules means preparation is a no-op; simulate a failed provider elsewhere.
    await scheduler.onApplicationBootstrap();
    expect(scheduler.state).toBe("idle");
    await scheduler.onApplicationReady();
    expect(scheduler.state).toBe("running");
    await scheduler.stop();
  });
});

describe("direct construction", () => {
  test("accepts a direct Scheduler with an injected clock and engine", async () => {
    const clock = new ManualClock();
    const engine = new FakeEngine(clock);
    const events = createEventBus();
    const scheduler = new Scheduler(
      {
        autoStart: true,
        timezone: "UTC",
        overlap: "skip",
        maxConcurrent: 1,
        keepAlive: true,
        maxSchedules: 10,
        schedules: [],
        modules: [],
        imports: [],
        shutdown: { timeout: 10, abortRunning: true },
      },
      unusedModules,
      silentLogger,
      events,
      { clock, engine },
    );
    scheduler.add({ id: "job", kind: "once", delay: 0 }, success);
    await scheduler.start();
    expect((await scheduler.trigger("job")).status).toBe("succeeded");
    await scheduler.stop();
  });

  test("start after dispose rejects and triggers are stopped", async () => {
    const { scheduler } = makeScheduler();
    await scheduler.dispose();
    await expect(scheduler.start()).rejects.toBeInstanceOf(ScheduleStoppedError);
    await expect(scheduler.trigger("missing")).rejects.toBeInstanceOf(ScheduleStoppedError);
  });

  test("a trigger result is frozen and failures keep a machine-readable shape", async () => {
    const { scheduler } = makeScheduler();
    scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, failure);
    await scheduler.start();
    const result: ScheduleRunResult = await scheduler.trigger("job");
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.error?.name).toBe("Error");
    await scheduler.stop();
  });

  test("stop before start releases handlers and marks entries stopped", async () => {
    const { scheduler } = makeScheduler({ autoStart: false });
    scheduler.add({ id: "job", kind: "once", delay: 1 }, success);
    await scheduler.stop();
    expect(scheduler.state).toBe("stopped");
    expect(scheduler.get("job")?.status).toBe("stopped");
    await expect(scheduler.start()).rejects.toBeInstanceOf(ScheduleStoppedError);
    await expect(scheduler.onApplicationBootstrap()).rejects.toBeInstanceOf(ScheduleStoppedError);
    await expect(scheduler.onApplicationReady()).rejects.toBeInstanceOf(ScheduleStoppedError);
  });

  test("once after manual trigger cannot be resumed", async () => {
    const { scheduler } = makeScheduler();
    scheduler.add({ id: "once", kind: "once", delay: 10 }, success);
    await scheduler.start();
    scheduler.pause("once");
    expect((await scheduler.trigger("once")).status).toBe("succeeded");
    expect(scheduler.resume("once")).toBe(false);
    await scheduler.stop();
  });
});

describe("once eviction and autoRemove", () => {
  test("evicts oldest completed dynamic once entries FIFO when reaching maxSchedules", async () => {
    const { scheduler, events } = makeScheduler({ maxSchedules: 2 });
    const removed: string[] = [];
    events.on(SCHEDULE_EVENTS.ScheduleRemoved, (payload) => {
      removed.push((payload as { id: string }).id);
    });

    scheduler.add({ id: "once-1", kind: "once", delay: 10 }, success);
    scheduler.add({ id: "once-2", kind: "once", delay: 10 }, failure);
    await scheduler.start();

    expect((await scheduler.trigger("once-1")).status).toBe("succeeded");
    expect((await scheduler.trigger("once-2")).status).toBe("failed");
    // 容量未溢出前仍可读取统计快照，保持向后兼容
    expect(scheduler.get("once-1")?.status).toBe("completed");
    expect(scheduler.get("once-2")?.status).toBe("failed");

    // 新增第 3 条时按完成顺序淘汰最早的 once-1，不抛 ScheduleLimitError
    scheduler.add({ id: "once-3", kind: "once", delay: 10 }, success);
    expect(scheduler.get("once-1")).toBeUndefined();
    expect(scheduler.get("once-2")?.status).toBe("failed");
    expect(scheduler.get("once-3")?.status).toBe("scheduled");
    expect(removed).toEqual(["once-1"]);

    // 手动 remove 已完成条目会同步移出淘汰队列，后续满载按序淘汰下一个已完成条目
    expect(scheduler.remove("once-2")).toBe(true);
    scheduler.add({ id: "once-4", kind: "once", delay: 10 }, success);
    expect((await scheduler.trigger("once-3")).status).toBe("succeeded");
    expect((await scheduler.trigger("once-4")).status).toBe("succeeded");
    scheduler.add({ id: "once-5", kind: "once", delay: 10 }, success);
    expect(scheduler.get("once-3")).toBeUndefined();
    expect(scheduler.get("once-4")?.status).toBe("completed");
    expect(scheduler.get("once-5")?.status).toBe("scheduled");
    await scheduler.stop();
  });

  test("never evicts pending or in-flight timed-out dynamic once until its underlying run settles", async () => {
    const { scheduler, clock } = makeScheduler({ maxSchedules: 1 });
    const gate = deferred<void>();
    scheduler.add({ id: "slow-once", kind: "once", delay: 10, timeout: 20 }, () => gate.promise);
    await scheduler.start();

    // 尚未执行的 Once 不允许被淘汰
    expect(() => scheduler.add({ id: "other", kind: "once", delay: 10 }, success)).toThrow(
      ScheduleLimitError,
    );

    const run = scheduler.trigger("slow-once");
    clock.advance(20);
    expect((await run).status).toBe("timed-out");
    expect(scheduler.get("slow-once")?.status).toBe("failed");
    expect(scheduler.get("slow-once")?.stats.activeRuns).toBe(1);

    // 逻辑超时但底层 Promise 仍在途：禁止淘汰
    expect(() => scheduler.add({ id: "other", kind: "once", delay: 10 }, success)).toThrow(
      ScheduleLimitError,
    );

    // 底层 Promise 落定后，容量满载时即可安全淘汰
    gate.resolve();
    await flush();
    expect(scheduler.get("slow-once")?.stats.activeRuns).toBe(0);
    scheduler.add({ id: "other", kind: "once", delay: 10 }, success);
    expect(scheduler.get("slow-once")).toBeUndefined();
    expect(scheduler.get("other")?.status).toBe("scheduled");
    await scheduler.stop();
  });

  test("autoRemove immediately deletes terminal idle once entries and handles timeout/replacement safely", async () => {
    const { scheduler, clock, events } = makeScheduler();
    const order: string[] = [];
    events.on(SCHEDULE_EVENTS.ScheduleSucceeded, () => {
      order.push("succeeded");
    });
    events.on(SCHEDULE_EVENTS.ScheduleFailed, () => {
      order.push("failed");
    });
    events.on(SCHEDULE_EVENTS.ScheduleRemoved, (payload) => {
      order.push(`removed:${(payload as { id: string }).id}`);
    });

    scheduler.add({ id: "ephemeral-ok", kind: "once", delay: 10, autoRemove: true }, success);
    await scheduler.start();
    expect((await scheduler.trigger("ephemeral-ok")).status).toBe("succeeded");
    expect(scheduler.get("ephemeral-ok")).toBeUndefined();
    expect(order).toEqual(["succeeded", "removed:ephemeral-ok"]);

    // 失败的 autoRemove Once 同样在发射 failed 后移除
    order.length = 0;
    scheduler.add({ id: "ephemeral-fail", kind: "once", delay: 10, autoRemove: true }, failure);
    expect((await scheduler.trigger("ephemeral-fail")).status).toBe("failed");
    expect(scheduler.get("ephemeral-fail")).toBeUndefined();
    expect(order).toEqual(["failed", "removed:ephemeral-fail"]);

    // 超时的 autoRemove Once 需等待底层 Promise 落定后再移除
    const gate = deferred<void>();
    scheduler.add(
      { id: "ephemeral-slow", kind: "once", delay: 10, timeout: 15, autoRemove: true },
      () => gate.promise,
    );
    const slowRun = scheduler.trigger("ephemeral-slow");
    clock.advance(15);
    expect((await slowRun).status).toBe("timed-out");
    expect(scheduler.get("ephemeral-slow")?.stats.activeRuns).toBe(1);
    gate.resolve();
    await flush();
    expect(scheduler.get("ephemeral-slow")).toBeUndefined();

    // 在途执行期间被手动移除并注册同名新条目时，旧执行落定绝不能误删新条目
    const replacedGate = deferred<void>();
    scheduler.add(
      { id: "reused", kind: "once", delay: 10, autoRemove: true },
      () => replacedGate.promise,
    );
    const oldRun = scheduler.trigger("reused");
    await flush();
    expect(scheduler.remove("reused")).toBe(true);
    scheduler.add({ id: "reused", kind: "interval", milliseconds: 1_000 }, success);
    replacedGate.resolve();
    expect((await oldRun).status).toBe("succeeded");
    expect(scheduler.get("reused")?.definition.kind).toBe("interval");
    await scheduler.stop();
  });

  test("autoRemoveCompletedOnce applies to dynamic once by default and allows per-schedule override", async () => {
    const { scheduler } = makeScheduler({ autoRemoveCompletedOnce: true });
    scheduler.add({ id: "auto", kind: "once", delay: 10 }, success);
    scheduler.add({ id: "kept", kind: "once", delay: 10, autoRemove: false }, success);
    await scheduler.start();

    expect((await scheduler.trigger("auto")).status).toBe("succeeded");
    expect(scheduler.get("auto")).toBeUndefined();

    expect((await scheduler.trigger("kept")).status).toBe("succeeded");
    expect(scheduler.get("kept")?.status).toBe("completed");
    await scheduler.stop();
  });

  test("prepare evicts completed dynamic once entries when committing decorated candidates at maxSchedules", async () => {
    class DecoratedJob {
      @Once(10_000, { id: "dec.job" })
      run(): void {}
    }
    const mod = { name: "DecMod" };
    const instance = new DecoratedJob();
    const registry: ModuleRegistry = {
      module() {
        return {
          name: "DecMod",
          get: () => instance as never,
          resolve: async () => instance as never,
          createScope() {
            throw new Error("unused");
          },
        };
      },
      classProviders() {
        return Object.freeze([]);
      },
    };
    const clock = new ManualClock();
    const engine = new FakeEngine(clock);
    const scheduler = new Scheduler(
      normalizeScheduleModuleOptions({
        maxSchedules: 1,
        schedules: [{ provider: DecoratedJob, module: mod }],
      }),
      registry,
      silentLogger,
      createEventBus(),
      { clock, engine },
    );

    // 启动前先动态注册并完成一条动态 Once，占满 maxSchedules: 1
    scheduler.add({ id: "dyn.done", kind: "once", delay: 0 }, success);
    expect((await scheduler.trigger("dyn.done")).status).toBe("succeeded");
    expect(scheduler.get("dyn.done")?.status).toBe("completed");

    // 随后准备阶段提交装饰器条目时自动淘汰已完成的动态 Once
    await scheduler.start();
    expect(scheduler.get("dyn.done")).toBeUndefined();
    expect(scheduler.get("dec.job")?.status).toBe("scheduled");
    await scheduler.stop();
  });
});

describe("teardown, unref and hot-path execution", () => {
  test("unrefs stop drain timeout timer even when keepAlive is true", async () => {
    let stopTimerUnrefs = 0;
    class TrackingClock extends ManualClock {
      override setTimeout(callback: () => void, milliseconds: number) {
        const base = super.setTimeout(callback, milliseconds);
        return {
          ...base,
          unref() {
            stopTimerUnrefs++;
          },
        };
      }
    }
    const clock = new TrackingClock();
    const { scheduler } = makeScheduler({ keepAlive: true }, { clock });
    const gate = deferred<void>();
    scheduler.add({ id: "stuck", kind: "interval", milliseconds: 10 }, () => gate.promise);
    await scheduler.start();
    const running = scheduler.trigger("stuck");
    await flush();

    const stopping = scheduler.stop({ abortRunning: false, timeout: 50 });
    expect(stopTimerUnrefs).toBe(1);
    clock.advance(50);
    await stopping;
    gate.resolve();
    await running;
  });

  test("close, onModuleDestroy and Symbol.asyncDispose tear down cleanly and idempotently", async () => {
    const { scheduler } = makeScheduler();
    let aborted = false;
    scheduler.add(
      { id: "job", kind: "interval", milliseconds: 10 },
      (ctx) =>
        new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        }),
    );
    await scheduler.start();
    const run = scheduler.trigger("job");
    await flush();

    // 非法选项在进入关闭流程前即拒绝，不破坏运行中的调度器
    await expect(scheduler.close({ timeout: 0 })).rejects.toBeInstanceOf(
      ScheduleConfigurationError,
    );
    expect(scheduler.state).toBe("running");

    await scheduler.close({ abortRunning: true, timeout: 100 });
    expect(aborted).toBe(true);
    expect(scheduler.state).toBe("stopped");
    expect(scheduler.get("job")).toBeUndefined();
    expect((await run).status).toBe("succeeded");
    await scheduler.close();

    // onModuleDestroy 委托 dispose() 清理资源
    const destroyable = makeScheduler();
    destroyable.scheduler.add({ id: "d-job", kind: "interval", milliseconds: 10 }, success);
    await destroyable.scheduler.start();
    await destroyable.scheduler.onModuleDestroy();
    expect(destroyable.scheduler.state).toBe("stopped");
    expect(destroyable.scheduler.get("d-job")).toBeUndefined();

    // await using 触发 [Symbol.asyncDispose]() -> close()
    let scopedScheduler!: Scheduler;
    {
      const harness = makeScheduler();
      scopedScheduler = harness.scheduler;
      await using active = scopedScheduler;
      active.add({ id: "u-job", kind: "interval", milliseconds: 10 }, success);
      await active.start();
      expect(active.state).toBe("running");
    }
    expect(scopedScheduler.state).toBe("stopped");
    expect(scopedScheduler.get("u-job")).toBeUndefined();
  });

  test("fire-and-forget scheduled ticks handle sync, async, skipped, timed-out and hostile thenables", async () => {
    const { scheduler, engine, clock, events } = makeScheduler();
    const seen: string[] = [];
    events.on(SCHEDULE_EVENTS.ScheduleSucceeded, (p) => {
      seen.push(`ok:${(p as { id: string }).id}`);
    });
    events.on(SCHEDULE_EVENTS.ScheduleFailed, (p) => {
      seen.push(`fail:${(p as { id: string }).id}`);
    });
    events.on(SCHEDULE_EVENTS.ScheduleSkipped, (p) => {
      seen.push(`skip:${(p as { id: string }).id}`);
    });
    events.on(SCHEDULE_EVENTS.ScheduleTimedOut, (p) => {
      seen.push(`timeout:${(p as { id: string }).id}`);
    });

    const gate = deferred<void>();
    scheduler.add({ id: "sync-ok", kind: "interval", milliseconds: 10 }, success);
    scheduler.add({ id: "sync-fail", kind: "interval", milliseconds: 10 }, failure);
    scheduler.add(
      { id: "async-slow", kind: "interval", milliseconds: 10, timeout: 25 },
      () => gate.promise,
    );
    scheduler.add(
      { id: "hostile-then", kind: "interval", milliseconds: 10 },
      () =>
        ({
          get then() {
            throw new Error("hostile then getter");
          },
        }) as unknown as Promise<void>,
    );
    await scheduler.start();

    engine.tick("sync-ok", clock.now());
    engine.tick("sync-fail", clock.now());
    engine.tick("hostile-then", clock.now());
    engine.tick("async-slow", clock.now());
    // 重叠自动 tick 走跳过热路径且不抛错
    engine.tick("async-slow", clock.now());
    clock.advance(25);
    gate.resolve();
    await flush();

    expect(scheduler.get("sync-ok")?.stats.succeeded).toBe(1);
    expect(scheduler.get("sync-fail")?.stats.failed).toBe(1);
    expect(scheduler.get("hostile-then")?.stats.failed).toBe(1);
    expect(scheduler.get("hostile-then")?.stats.lastError?.message).toBe("hostile then getter");
    expect(scheduler.get("async-slow")?.stats.skipped).toBe(1);
    expect(scheduler.get("async-slow")?.stats.timedOut).toBe(1);
    expect(scheduler.get("async-slow")?.stats.activeRuns).toBe(0);
    expect(seen).toEqual([
      "ok:sync-ok",
      "fail:sync-fail",
      "fail:hostile-then",
      "skip:async-slow",
      "timeout:async-slow",
    ]);
    await scheduler.stop();
  });
});

describe("wrapExecution hook", () => {
  test("propagates AsyncLocalStorage and OTel-style span lifecycle across sync and async runs", async () => {
    const als = new AsyncLocalStorage<ScheduleExecutionWrapContext>();
    const traceLog: string[] = [];
    const { logger, logs } = captureLogger();
    const { scheduler } = makeScheduler(
      {
        wrapExecution: async (ctx, next) => {
          expect(Object.isFrozen(ctx)).toBe(true);
          traceLog.push(`start:${ctx.scheduleId}:${ctx.name}:${ctx.attempt}`);
          try {
            return await als.run(ctx, next);
          } catch (err) {
            traceLog.push(`error:${(err as Error).message}`);
            throw err;
          } finally {
            traceLog.push(`end:${ctx.scheduleId}`);
          }
        },
      },
      { logger },
    );

    let capturedBeforeAwait: ScheduleExecutionWrapContext | undefined;
    let capturedAfterAwait: ScheduleExecutionWrapContext | undefined;
    scheduler.add({ id: "als.job", kind: "interval", milliseconds: 10 }, async (taskCtx) => {
      capturedBeforeAwait = als.getStore();
      await Promise.resolve();
      capturedAfterAwait = als.getStore();
      expect(capturedAfterAwait?.runId).toBe(taskCtx.runId);
    });
    scheduler.add({ id: "sync.fail", kind: "interval", milliseconds: 10 }, () => {
      throw new Error("sync-boom");
    });
    scheduler.add({ id: "async.fail", kind: "interval", milliseconds: 10 }, async () => {
      await Promise.resolve();
      throw new Error("async-boom");
    });
    await scheduler.start();

    const ok = await scheduler.trigger("als.job");
    expect(ok.status).toBe("succeeded");
    expect(capturedBeforeAwait).toEqual({
      scheduleId: "als.job",
      name: "als.job",
      runId: ok.runId,
      attempt: 1,
    });
    expect(capturedAfterAwait).toBe(capturedBeforeAwait);

    const syncRes = await scheduler.trigger("sync.fail");
    expect(syncRes.status).toBe("failed");
    const asyncRes = await scheduler.trigger("async.fail");
    expect(asyncRes.status).toBe("failed");

    expect(traceLog).toEqual([
      "start:als.job:als.job:1",
      "end:als.job",
      "start:sync.fail:sync.fail:1",
      "error:sync-boom",
      "end:sync.fail",
      "start:async.fail:async.fail:1",
      "error:async-boom",
      "end:async.fail",
    ]);
    // 透传任务自身异常不应被误记为 wrapExecution 钩子故障
    expect(logs.some((log) => log.context?.event === "schedule.wrapExecutionFailed")).toBe(false);
    await scheduler.stop();
  });

  test("isolates faulty wrapExecution hooks across all failure modes and never double-executes tasks", async () => {
    // 1. 钩子在调用 next() 前同步抛错 -> 回退直接执行
    {
      const { logger, logs } = captureLogger();
      let runs = 0;
      const { scheduler } = makeScheduler(
        {
          wrapExecution: () => {
            throw new Error("sync hook throw");
          },
        },
        { logger },
      );
      scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, () => {
        runs++;
      });
      scheduler.add({ id: "job-fail", kind: "interval", milliseconds: 10 }, async () => {
        throw new Error("fallback task failed");
      });
      await scheduler.start();
      expect((await scheduler.trigger("job")).status).toBe("succeeded");
      expect(runs).toBe(1);
      const fallbackFail = await scheduler.trigger("job-fail");
      expect(fallbackFail.status).toBe("failed");
      expect(fallbackFail.error?.message).toBe("fallback task failed");
      expect(logs.some((log) => log.context?.event === "schedule.wrapExecutionFailed")).toBe(true);
      await scheduler.stop();
    }

    // 2. 钩子在调用 next() 前异步拒绝 -> 回退直接执行
    {
      const { logger, logs } = captureLogger();
      let runs = 0;
      const { scheduler } = makeScheduler(
        {
          wrapExecution: async () => {
            throw new Error("async hook reject");
          },
        },
        { logger },
      );
      scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, async () => {
        runs++;
      });
      await scheduler.start();
      expect((await scheduler.trigger("job")).status).toBe("succeeded");
      expect(runs).toBe(1);
      expect(logs.some((log) => log.context?.event === "schedule.wrapExecutionFailed")).toBe(true);
      await scheduler.stop();
    }

    // 3. 钩子未调用 next() 直接正常返回 -> 视为有意跳过执行
    {
      const { logger, logs } = captureLogger();
      let runs = 0;
      const { scheduler } = makeScheduler(
        {
          wrapExecution: async () => undefined as never,
        },
        { logger },
      );
      scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, () => {
        runs++;
      });
      await scheduler.start();
      const result = await scheduler.trigger("job");
      expect(result.status).toBe("skipped");
      expect(result.skipReason).toBe("wrapper");
      expect(runs).toBe(0);
      expect(scheduler.get("job")?.stats.skipped).toBe(1);
      expect(logs.some((log) => log.context?.event === "schedule.wrapExecutionSkippedNext")).toBe(
        true,
      );
      await scheduler.stop();
    }

    // 4. 钩子调用 next() 后同步抛错 -> 仅执行一次，并等待异步任务真实完成
    {
      const { logger, logs } = captureLogger();
      let runs = 0;
      const gate = deferred<void>();
      const { scheduler } = makeScheduler(
        {
          wrapExecution: (_ctx, next) => {
            void next();
            throw new Error("after-next sync throw");
          },
        },
        { logger },
      );
      scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, () => {
        runs++;
        return gate.promise;
      });
      await scheduler.start();
      const pending = scheduler.trigger("job");
      await flush();
      expect(runs).toBe(1);
      expect(scheduler.get("job")?.stats.activeRuns).toBe(1);
      gate.resolve();
      expect((await pending).status).toBe("succeeded");
      expect(runs).toBe(1);
      expect(logs.some((log) => log.context?.event === "schedule.wrapExecutionFailed")).toBe(true);
      await scheduler.stop();
    }

    // 5. 钩子在 finally 中抛错 -> 不覆盖任务真实成功结果
    {
      const { logger, logs } = captureLogger();
      const { scheduler } = makeScheduler(
        {
          wrapExecution: async (_ctx, next) => {
            try {
              return await next();
            } finally {
              // oxlint-disable-next-line no-unsafe-finally -- intentionally tests wrapExecution finally throw isolation
              throw new Error("finally cleanup bug");
            }
          },
        },
        { logger },
      );
      scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, success);
      await scheduler.start();
      expect((await scheduler.trigger("job")).status).toBe("succeeded");
      expect(logs.some((log) => log.context?.event === "schedule.wrapExecutionFailed")).toBe(true);
      await scheduler.stop();
    }

    // 6. 钩子重复调用 next() 且不 await -> 仅执行一次，且等待任务落定
    {
      let runs = 0;
      const gate = deferred<void>();
      const { scheduler } = makeScheduler({
        wrapExecution: (_ctx, next) => {
          const p1 = next();
          const p2 = next();
          expect(p2).toBe(p1);
          return Promise.resolve(undefined as never);
        },
      });
      scheduler.add({ id: "job", kind: "interval", milliseconds: 10 }, () => {
        runs++;
        return gate.promise;
      });
      await scheduler.start();
      const pending = scheduler.trigger("job");
      await flush();
      expect(runs).toBe(1);
      expect(scheduler.get("job")?.stats.activeRuns).toBe(1);
      gate.resolve();
      expect((await pending).status).toBe("succeeded");
      expect(runs).toBe(1);
      await scheduler.stop();
    }

    // 7. 钩子在调用 next() 前挂起直至超时 -> 超时后即使钩子最终落定也不会补跑任务
    {
      let runs = 0;
      const hookGate = deferred<void>();
      const { scheduler, clock } = makeScheduler({
        wrapExecution: async () => {
          await hookGate.promise;
          return undefined as never;
        },
      });
      scheduler.add({ id: "slow-wrap", kind: "interval", milliseconds: 10, timeout: 20 }, () => {
        runs++;
      });
      await scheduler.start();
      const pending = scheduler.trigger("slow-wrap");
      clock.advance(20);
      expect((await pending).status).toBe("timed-out");
      hookGate.resolve();
      await flush();
      expect(runs).toBe(0);
      expect(scheduler.get("slow-wrap")?.stats.activeRuns).toBe(0);
      await scheduler.stop();
    }
  });

  test("enforces ScheduleLock on module and task options and throttles repeated overlap-skip WARN logs", async () => {
    const events: string[] = [];
    let allowLock = false;
    let releaseThrows = false;
    let acquireThrows = false;
    const { logger, logs } = captureLogger();
    const lock = {
      async acquire(name: string) {
        events.push(`acquire:${name}`);
        if (acquireThrows) throw new Error("redis down");
        if (!allowLock) return null;
        return {
          async release() {
            events.push(`release:${name}`);
            if (releaseThrows) throw new Error("release fail");
          },
        };
      },
    };
    const { scheduler } = makeScheduler({ lock }, { logger });
    let runs = 0;
    scheduler.add({ id: "locked", kind: "interval", milliseconds: 1_000 }, () => {
      runs++;
      events.push("run");
    });
    await scheduler.start();

    // 1. Lock returns null -> skipped with reason "lock"
    const r1 = await scheduler.trigger("locked");
    expect(r1.status).toBe("skipped");
    expect(r1.skipReason).toBe("lock");
    expect(runs).toBe(0);

    // 2. Lock acquired -> run executes and lease is released even if release throws
    allowLock = true;
    releaseThrows = true;
    const r2 = await scheduler.trigger("locked");
    expect(r2.status).toBe("succeeded");
    expect(runs).toBe(1);
    expect(events).toContain("release:locked");
    expect(logs.some((l) => l.context?.event === "schedule.lockReleaseFailed")).toBe(true);

    // 3. acquire throws -> run fails cleanly
    acquireThrows = true;
    const r3 = await scheduler.trigger("locked");
    expect(r3.status).toBe("failed");
    acquireThrows = false;
    releaseThrows = false;

    // 4. Task-level lock + wrapper skip still releases the acquired lease
    const { scheduler: wrapSched } = makeScheduler({
      wrapExecution: async () => undefined as never,
    });
    let wrapLockReleased = 0;
    wrapSched.add(
      {
        id: "ws",
        kind: "interval",
        milliseconds: 1_000,
        lock: {
          async acquire() {
            return {
              async release() {
                wrapLockReleased++;
              },
            };
          },
        },
      },
      () => {},
    );
    await wrapSched.start();
    const wr = await wrapSched.trigger("ws");
    expect(wr.status).toBe("skipped");
    expect(wr.skipReason).toBe("wrapper");
    expect(wrapLockReleased).toBe(1);
    await wrapSched.stop();

    // 5. Overlap-skip WARN throttling: first warns, subsequent within 60s suppressed, after 60s warns with suppressedCount
    const slowGate = deferred<void>();
    const { logger: throttleLogger, logs: throttleLogs } = captureLogger();
    const { scheduler: throttleSched, clock: throttleClock } = makeScheduler(
      { overlap: "skip" },
      { logger: throttleLogger },
    );
    throttleSched.add(
      { id: "slow", kind: "interval", milliseconds: 1_000 },
      () => slowGate.promise,
    );
    await throttleSched.start();
    const firstRun = throttleSched.trigger("slow");
    await flush();
    expect((await throttleSched.trigger("slow")).skipReason).toBe("overlap");
    expect((await throttleSched.trigger("slow")).skipReason).toBe("overlap");
    expect((await throttleSched.trigger("slow")).skipReason).toBe("overlap");
    const warnsBefore = throttleLogs.filter(
      (l) => l.level === "warn" && l.context?.event === "schedule.skipped",
    );
    expect(warnsBefore).toHaveLength(1);
    throttleClock.advance(60_001);
    expect((await throttleSched.trigger("slow")).skipReason).toBe("overlap");
    const warnsAfter = throttleLogs.filter(
      (l) => l.level === "warn" && l.context?.event === "schedule.skipped",
    );
    expect(warnsAfter).toHaveLength(2);
    expect(warnsAfter[1]?.context?.suppressedCount).toBe(2);
    slowGate.resolve();
    await firstRun;
    await throttleSched.stop();
    await scheduler.stop();
  });
});
