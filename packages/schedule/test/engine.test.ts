import { describe, expect, test } from "bun:test";
import { nextCronAt, supportsTimezone, timezoneProblem } from "../src/cron.ts";
import {
  BunScheduleEngine,
  bunCronApi,
  MAX_TIMER_DELAY,
  SystemClock,
  type Clock,
  type CronApi,
  type CronJobLike,
} from "../src/engine.ts";
import { ScheduleDefinitionError } from "../src/errors.ts";
import type { NormalizedScheduleDefinition } from "../src/types.ts";
import { ManualClock } from "./support.ts";

class FakeCronApi implements CronApi {
  readonly scheduled: Array<{
    expression: string;
    handler: () => void;
    tz: string;
    job: FakeCronJob;
  }> = [];
  parseError: Error | undefined;
  parseResult = true;
  scheduleError: Error | undefined;

  parse(expression: string, date: Date, options: { tz: string }): Date | null {
    void expression;
    void options;
    if (this.parseError) throw this.parseError;
    return this.parseResult ? new Date(date.getTime() + 60_000) : null;
  }

  schedule(expression: string, handler: () => void, options: { tz: string }): CronJobLike {
    if (this.scheduleError) throw this.scheduleError;
    const job = new FakeCronJob();
    this.scheduled.push({ expression, handler, tz: options.tz, job });
    return job;
  }
}

class FakeCronJob implements CronJobLike {
  stops = 0;
  unrefs = 0;
  stop(): void {
    this.stops++;
  }
  unref(): void {
    this.unrefs++;
  }
}

const intervalDefinition = (milliseconds = 100): NormalizedScheduleDefinition =>
  Object.freeze({
    id: "interval",
    kind: "interval",
    milliseconds,
    enabled: true,
    overlap: "skip",
    maxConcurrent: 1,
    source: Object.freeze({ type: "dynamic" }),
  });

const onceDefinition = (delay = 100): NormalizedScheduleDefinition =>
  Object.freeze({
    id: "once",
    kind: "once",
    delay,
    enabled: true,
    overlap: "skip",
    maxConcurrent: 1,
    source: Object.freeze({ type: "dynamic" }),
  });

const cronDefinition = (): NormalizedScheduleDefinition =>
  Object.freeze({
    id: "cron",
    kind: "cron",
    expression: "0 3 * * *",
    timezone: "UTC",
    enabled: true,
    overlap: "skip",
    maxConcurrent: 1,
    source: Object.freeze({ type: "dynamic" }),
  });

describe("BunScheduleEngine", () => {
  test("arms cron jobs, reports next times and stops the native handle", () => {
    const clock = new ManualClock();
    const cron = new FakeCronApi();
    const engine = new BunScheduleEngine(clock, false, cron);
    const ticks: number[] = [];
    const handle = engine.arm(cronDefinition(), (scheduledAt) => ticks.push(scheduledAt));

    expect(cron.scheduled).toHaveLength(1);
    expect(cron.scheduled[0]!.tz).toBe("UTC");
    expect(cron.scheduled[0]!.job.unrefs).toBe(1);
    expect(handle.nextRunAt()).toBe(clock.now() + 60_000);

    cron.scheduled[0]!.handler();
    expect(ticks).toEqual([clock.now() + 60_000]);
    expect(handle.nextRunAt()).toBe(clock.now() + 120_000);

    handle.cancel();
    handle.cancel();
    expect(cron.scheduled[0]!.job.stops).toBe(1);
    expect(handle.nextRunAt()).toBeUndefined();
    cron.scheduled[0]!.handler();
    expect(ticks).toHaveLength(1);
  });

  test("cron parse failures and schedule failures are definition errors", () => {
    const clock = new ManualClock();
    const invalid = new FakeCronApi();
    invalid.parseError = new Error("bad");
    expect(() =>
      new BunScheduleEngine(clock, true, invalid).arm(cronDefinition(), () => {}),
    ).toThrow(ScheduleDefinitionError);

    const empty = new FakeCronApi();
    empty.parseResult = false;
    expect(() => new BunScheduleEngine(clock, true, empty).arm(cronDefinition(), () => {})).toThrow(
      ScheduleDefinitionError,
    );

    const failed = new FakeCronApi();
    failed.scheduleError = new Error("schedule");
    expect(() =>
      new BunScheduleEngine(clock, true, failed).arm(cronDefinition(), () => {}),
    ).toThrow(ScheduleDefinitionError);

    const same = new FakeCronApi();
    const definitionFailure = new ScheduleDefinitionError("same failure");
    same.scheduleError = definitionFailure;
    expect(() => new BunScheduleEngine(clock, true, same).arm(cronDefinition(), () => {})).toThrow(
      definitionFailure,
    );

    const parsed = new FakeCronApi();
    parsed.parseError = new ScheduleDefinitionError("already definition");
    expect(() =>
      new BunScheduleEngine(clock, true, parsed).arm(cronDefinition(), () => {}),
    ).toThrow(ScheduleDefinitionError);
  });

  test("cron ticks after a failed next-time calculation keep firing at the current time", () => {
    const clock = new ManualClock();
    const cron = new FakeCronApi();
    const ticks: number[] = [];
    const handle = new BunScheduleEngine(clock, true, cron).arm(cronDefinition(), (at) =>
      ticks.push(at),
    );
    cron.parseError = new Error("temporary");
    cron.scheduled[0]!.handler();
    expect(ticks).toHaveLength(1);
    expect(handle.nextRunAt()).toBeUndefined();
    handle.cancel();
  });

  test("interval timers are periodic, cancellable and unref-aware", () => {
    const clock = new ManualClock();
    const engine = new BunScheduleEngine(clock, false, new FakeCronApi());
    const ticks: number[] = [];
    const handle = engine.arm(intervalDefinition(100), (at) => ticks.push(at));
    expect(handle.nextRunAt()).toBe(clock.now() + 100);
    clock.advance(50);
    expect(ticks).toEqual([]);
    clock.advance(50);
    expect(ticks).toEqual([clock.now()]);
    expect(handle.nextRunAt()).toBe(clock.now() + 100);
    clock.advance(100);
    expect(ticks).toHaveLength(2);
    handle.cancel();
    handle.cancel();
    clock.advance(500);
    expect(ticks).toHaveLength(2);
    expect(handle.nextRunAt()).toBeUndefined();
  });

  test("once timers fire once with their planned time and can be cancelled", () => {
    const clock = new ManualClock();
    const engine = new BunScheduleEngine(clock, true, new FakeCronApi());
    const ticks: number[] = [];
    const handle = engine.arm(onceDefinition(100), (at) => ticks.push(at));
    const planned = clock.now() + 100;
    expect(handle.nextRunAt()).toBe(planned);
    clock.advance(50);
    expect(ticks).toEqual([]);
    clock.advance(50);
    expect(ticks).toEqual([planned]);
    expect(handle.nextRunAt()).toBeUndefined();
    clock.advance(500);
    expect(ticks).toEqual([planned]);

    const cancelled = engine.arm(onceDefinition(100), (at) => ticks.push(at));
    cancelled.cancel();
    cancelled.cancel();
    clock.advance(200);
    expect(ticks).toHaveLength(1);
    expect(cancelled.nextRunAt()).toBeUndefined();
  });

  test("zero-delay once is scheduled asynchronously through the clock", () => {
    const clock = new ManualClock();
    const engine = new BunScheduleEngine(clock, true, new FakeCronApi());
    const ticks: number[] = [];
    const handle = engine.arm(onceDefinition(0), (at) => ticks.push(at));
    expect(ticks).toEqual([]);
    clock.advance(0);
    expect(ticks).toHaveLength(1);
    expect(handle.nextRunAt()).toBeUndefined();
  });

  test("cron early-fire jitter advances nextRunAt past scheduledAt instead of repeating the same tick", () => {
    const planned = Date.parse("2026-01-15T03:00:00.000Z");
    const expectedNext = Date.parse("2026-01-15T03:01:00.000Z");
    let now = Date.parse("2026-01-15T02:59:30.000Z");
    const clock: Clock = {
      now: () => now,
      monotonicNow: () => now,
      setTimeout: () => ({}),
      clearTimeout() {},
      setInterval: () => ({}),
      clearInterval() {},
    };
    const handlers: Array<() => void> = [];
    const cron: CronApi = {
      parse: (expression, date, options) => bunCronApi.parse(expression, date, options),
      schedule: (_expression, handler) => {
        handlers.push(handler);
        return { stop() {} };
      },
    };
    const everyMinute: NormalizedScheduleDefinition = Object.freeze({
      id: "every-minute",
      kind: "cron",
      expression: "* * * * *",
      timezone: "UTC",
      enabled: true,
      overlap: "skip",
      maxConcurrent: 1,
      source: Object.freeze({ type: "dynamic" }),
    });
    const ticks: number[] = [];
    const handle = new BunScheduleEngine(clock, true, cron).arm(everyMinute, (at) =>
      ticks.push(at),
    );
    expect(handle.nextRunAt()).toBe(planned);

    // 模拟底层定时器提前 1ms 触发抖动
    now = planned - 1;
    handlers[0]!();
    expect(ticks).toEqual([planned]);
    expect(handle.nextRunAt()).toBe(expectedNext);
    handle.cancel();
  });

  test("cleans up native handles if unref throws on cron, interval or once", () => {
    const unrefError = new Error("unref failed");

    // Cron: unref 抛错时停止已创建的 cron 句柄（即使 stop 也抛错也不掩盖原始异常）
    let cronStops = 0;
    const throwingCron: CronApi = {
      parse: (_expr, date) => new Date(date.getTime() + 60_000),
      schedule: () => ({
        stop() {
          cronStops++;
          throw new Error("stop failed");
        },
        unref() {
          throw unrefError;
        },
      }),
    };
    const cronEngine = new BunScheduleEngine(new ManualClock(), false, throwingCron);
    expect(() => cronEngine.arm(cronDefinition(), () => {})).toThrow(unrefError);
    expect(cronStops).toBe(1);

    // Interval & Once: unref 抛错时清理已创建的原生定时器
    let clearedIntervals = 0;
    let clearedTimeouts = 0;
    const throwingClock: Clock = {
      now: () => 1_700_000_000_000,
      monotonicNow: () => 0,
      setInterval: () => ({
        unref() {
          throw unrefError;
        },
      }),
      clearInterval: () => {
        clearedIntervals++;
      },
      setTimeout: () => ({
        unref() {
          throw unrefError;
        },
      }),
      clearTimeout: () => {
        clearedTimeouts++;
      },
    };
    const timerEngine = new BunScheduleEngine(throwingClock, false, new FakeCronApi());
    expect(() => timerEngine.arm(intervalDefinition(100), () => {})).toThrow(unrefError);
    expect(clearedIntervals).toBe(1);
    expect(() => timerEngine.arm(onceDefinition(100), () => {})).toThrow(unrefError);
    expect(clearedTimeouts).toBe(1);
  });
});

test("SystemClock exposes wall and monotonic time plus real timers", async () => {
  const clock = new SystemClock();
  const before = Date.now();
  expect(clock.now()).toBeGreaterThanOrEqual(before);
  const mono = clock.monotonicNow();
  await Bun.sleep(2);
  expect(clock.monotonicNow()).toBeGreaterThanOrEqual(mono);

  const timeout = deferredValue<void>();
  const timer = clock.setTimeout(() => timeout.resolve(), 1);
  await timeout.promise;
  clock.clearTimeout(timer);
  expect(timer.unref).toBeFunction();

  const interval = deferredValue<void>();
  const repeating = clock.setInterval(() => interval.resolve(), 1);
  await interval.promise;
  clock.clearInterval(repeating);
  expect(repeating.unref).toBeFunction();
});

test("real Bun cron helpers parse named and zoned expressions", () => {
  expect(supportsTimezone()).toBe(true);
  expect(timezoneProblem("UTC")).toBeUndefined();
  expect(timezoneProblem("Asia/Shanghai")).toBeUndefined();
  expect(timezoneProblem("Bad/Zone")).toContain("IANA");
  expect(timezoneProblem("+08:00")).toContain("IANA");
  expect(timezoneProblem("")).toContain("non-empty");

  const now = Date.now();
  expect(nextCronAt("@hourly", "UTC", now).next).toBeGreaterThan(now);
  expect(nextCronAt("0 0 30 2 *", "UTC", now).error).toContain("future");
  expect(nextCronAt("bad", "UTC", now).error).toBeDefined();
  expect(nextCronAt("", "UTC", now).error).toContain("non-empty");

  const parsed = bunCronApi.parse("0 3 * * *", new Date(now), { tz: "UTC" });
  expect(parsed).toBeInstanceOf(Date);
  expect(parsed!.getTime()).toBeGreaterThan(now);
  const job = bunCronApi.schedule("0 3 * * *", () => {}, { tz: "UTC" });
  job.unref?.();
  job.stop();
});

test("real BunScheduleEngine can arm and cancel a native cron handle", () => {
  const engine = new BunScheduleEngine(new SystemClock(), true);
  const handle = engine.arm(cronDefinition(), () => {});
  expect(handle.nextRunAt()).toBeGreaterThan(Date.now());
  handle.cancel();
  expect(handle.nextRunAt()).toBeUndefined();
});

test("MAX_TIMER_DELAY matches the Bun timer limit", () => {
  expect(MAX_TIMER_DELAY).toBe(2_147_483_647);
});

test("the timezone probe treats a throwing Bun.cron.parse as unsupported", async () => {
  const original = Bun.cron.parse;
  try {
    (Bun.cron as unknown as { parse: typeof Bun.cron.parse }).parse = () => {
      throw new Error("probe failed");
    };
    const specifier = `../src/cron.ts?probe=${Date.now()}-${Math.random()}`;
    const fresh = (await import(specifier)) as typeof import("../src/cron.ts");
    expect(fresh.supportsTimezone()).toBe(false);
    expect(fresh.timezoneProblem("Asia/Shanghai")).toContain("ignores");
  } finally {
    (Bun.cron as unknown as { parse: typeof Bun.cron.parse }).parse = original;
  }
});

function deferredValue<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
