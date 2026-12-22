import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import { assertAbortRunningOptions, normalizeStopOptions } from "../src/options/shutdown.ts";
import {
  assertIntervalMilliseconds,
  assertOnceDelay,
  moduleInputName,
  validateCommonScheduleOptions,
} from "../src/options/validation.ts";
import { MAX_TIMER_DELAY } from "../src/options/types.ts";
import { normalizeScheduleDefinition } from "../src/options/definition.ts";
import {
  normalizeScheduleModuleAsyncOptions,
  normalizeScheduleModuleOptions,
} from "../src/options/module.ts";
import { ScheduleConfigurationError, ScheduleDefinitionError } from "../src/errors.ts";
import type { ScheduleSource } from "../src/types.ts";

const source: ScheduleSource = Object.freeze({
  type: "decorator",
  module: "Tasks",
  provider: "Service",
  method: "run",
});

const defaults = normalizeScheduleModuleOptions();

describe("module options", () => {
  test("applies documented defaults and freezes the normalized object", () => {
    const normalized = normalizeScheduleModuleOptions({});
    expect(normalized.autoStart).toBe(true);
    expect(normalized.autoDiscover).toBe(true);
    expect(normalized.explicitDiscovery).toBe(false);
    expect(normalized.autoRemoveCompletedOnce).toBe(false);
    expect(normalized.wrapExecution).toBeUndefined();
    expect(normalized.timezone).toBe("UTC");
    expect(normalized.overlap).toBe("skip");
    expect(normalized.maxConcurrent).toBe(1);
    expect(normalized.timeout).toBeUndefined();
    expect(normalized.keepAlive).toBe(true);
    expect(normalized.maxSchedules).toBe(10_000);
    expect(normalized.schedules).toEqual([]);
    expect(normalized.modules).toEqual([]);
    expect(normalized.imports).toEqual([]);
    expect(normalized.shutdown).toEqual({ timeout: 10_000, abortRunning: true });
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(Object.isFrozen(normalized.schedules)).toBe(true);
    expect(Object.isFrozen(normalized.modules)).toBe(true);
    expect(Object.isFrozen(normalized.imports)).toBe(true);
  });

  test("normalizes bare tokens, optional modules and business modules", () => {
    const token = Symbol("job");
    const module = { name: "Jobs" };
    @Module({})
    class DecoratedModule {}
    const AnonymousModule = Module({})(class {});
    const normalized = normalizeScheduleModuleOptions({
      schedules: [
        token,
        { provider: "other" },
        { provider: "explicit", module },
        { provider: "decorated", module: DecoratedModule },
      ],
      modules: [module, DecoratedModule],
      imports: [DecoratedModule],
    });
    expect(normalized.schedules).toEqual([
      { provider: token },
      { provider: "other" },
      { provider: "explicit", module },
      { provider: "decorated", module: DecoratedModule },
    ]);
    expect(normalized.modules).toEqual([module, DecoratedModule]);
    expect(normalized.imports).toEqual([DecoratedModule]);
    expect(moduleInputName(module)).toBe("Jobs");
    expect(moduleInputName(DecoratedModule)).toBe("DecoratedModule");
    expect(moduleInputName(AnonymousModule)).toBe("<anonymous>");
    expect(moduleInputName({})).toBe("<anonymous>");
  });

  test("accepts named time zones and explicit values", () => {
    const logger = {
      level: "silent" as const,
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const onError = () => {};
    const wrapExecution = <T>(_ctx: unknown, next: () => Promise<T>) => next();
    const normalized = normalizeScheduleModuleOptions({
      autoStart: false,
      autoDiscover: false,
      autoRemoveCompletedOnce: true,
      timezone: "Asia/Shanghai",
      overlap: "allow",
      maxConcurrent: 3,
      timeout: 5_000,
      keepAlive: false,
      maxSchedules: 4,
      schedules: [{ provider: "token", module: { name: "M" } }],
      imports: [{ name: "I" }],
      logger,
      onError,
      wrapExecution,
      shutdown: { timeout: 2_000, abortRunning: false },
    });
    expect(normalized.autoStart).toBe(false);
    expect(normalized.autoDiscover).toBe(false);
    expect(normalized.explicitDiscovery).toBe(true);
    expect(normalized.autoRemoveCompletedOnce).toBe(true);
    expect(normalized.wrapExecution).toBe(wrapExecution);
    expect(normalized.timezone).toBe("Asia/Shanghai");
    expect(normalized.overlap).toBe("allow");
    expect(normalized.maxConcurrent).toBe(3);
    expect(normalized.timeout).toBe(5_000);
    expect(normalized.keepAlive).toBe(false);
    expect(normalized.maxSchedules).toBe(4);
    expect(normalized.schedules).toHaveLength(1);
    expect(normalized.imports).toHaveLength(1);
    expect(normalized.onError).toBe(onError);
    expect(normalized.shutdown).toEqual({ timeout: 2_000, abortRunning: false });
  });

  test("rejects invalid module options", () => {
    const cases: Array<[unknown, string]> = [
      [null, "must be an object"],
      [{ autoStart: "yes" }, "autoStart"],
      [{ autoDiscover: "yes" }, "autoDiscover"],
      [{ autoRemoveCompletedOnce: 1 }, "autoRemoveCompletedOnce"],
      [{ keepAlive: 1 }, "keepAlive"],
      [{ timezone: "" }, "timezone"],
      [{ timezone: "+08:00" }, "IANA"],
      [{ timezone: "Not/AZone" }, "IANA"],
      [{ overlap: "queue" }, "overlap"],
      [{ maxConcurrent: 0 }, "maxConcurrent"],
      [{ maxConcurrent: 1.5 }, "maxConcurrent"],
      [{ timeout: 0 }, "timeout"],
      [{ timeout: MAX_TIMER_DELAY + 1 }, "timeout"],
      [{ maxSchedules: 0 }, "maxSchedules"],
      [{ schedules: "nope" }, "schedules"],
      [{ schedules: [null] }, "schedules[0]"],
      [{ schedules: [{ provider: 1, module: {} }] }, "schedules[0]"],
      [{ schedules: [{ provider: "x", module: 1 }] }, "schedules[0].module"],
      [{ schedules: [{ provider: "x", module: class Plain {} }] }, "schedules[0].module"],
      [{ modules: "nope" }, "modules"],
      [{ modules: [null] }, "modules[0]"],
      [{ modules: [class Plain {}] }, "modules[0]"],
      [{ imports: "nope" }, "imports"],
      [{ imports: [null] }, "imports[0]"],
      [{ imports: [class Plain {}] }, "imports[0]"],
      [{ logger: null }, "logger"],
      [{ logger: {} }, "logger"],
      [{ onError: 1 }, "onError"],
      [{ wrapExecution: 1 }, "wrapExecution"],
      [{ shutdown: 1 }, "shutdown"],
      [{ shutdown: { timeout: 0 } }, "shutdown.timeout"],
      [{ shutdown: { abortRunning: "no" } }, "shutdown.abortRunning"],
    ];
    for (const [options, message] of cases) {
      expect(() => normalizeScheduleModuleOptions(options as never)).toThrow(
        new RegExp(message.replace(/[[\]]/g, "\\$&")),
      );
    }
  });

  test("normalizes stop and abort options", () => {
    expect(normalizeStopOptions(undefined, defaults)).toEqual({
      timeout: 10_000,
      abortRunning: true,
    });
    expect(normalizeStopOptions({ timeout: 5, abortRunning: false }, defaults)).toEqual({
      timeout: 5,
      abortRunning: false,
    });
    expect(() => normalizeStopOptions(null as never, defaults)).toThrow(ScheduleConfigurationError);
    expect(() => normalizeStopOptions({ timeout: 0 }, defaults)).toThrow(
      ScheduleConfigurationError,
    );
    expect(() => normalizeStopOptions({ abortRunning: "x" as never }, defaults)).toThrow(
      ScheduleConfigurationError,
    );
    expect(assertAbortRunningOptions(undefined)).toBe(false);
    expect(assertAbortRunningOptions({})).toBe(false);
    expect(assertAbortRunningOptions({ abortRunning: true })).toBe(true);
    expect(() => assertAbortRunningOptions(null as never)).toThrow(ScheduleConfigurationError);
    expect(() => assertAbortRunningOptions({ abortRunning: 1 as never })).toThrow(
      ScheduleConfigurationError,
    );
  });

  test("validates forRootAsync options eagerly", () => {
    @Module({})
    class AsyncDepModule {}
    const normalized = normalizeScheduleModuleAsyncOptions({
      imports: [AsyncDepModule],
      inject: ["cfg"],
      useFactory: (_cfg: unknown) => ({}),
    });
    expect(normalized.imports).toEqual([AsyncDepModule]);
    expect(normalized.inject).toEqual(["cfg"]);

    const invalidCases: Array<[unknown, string]> = [
      [null, "options object"],
      [{}, "useFactory"],
      [{ useFactory: () => ({}), imports: "bad" }, "imports"],
      [{ useFactory: () => ({}), imports: [class Plain {}] }, "imports[0]"],
      [{ useFactory: () => ({}), inject: "bad" }, "inject"],
      [{ useFactory: () => ({}), inject: [123] }, "inject[0]"],
      [{ useFactory: (_a: unknown) => ({}), inject: [] }, "useFactory expects 1"],
    ];
    for (const [options, message] of invalidCases) {
      expect(() => normalizeScheduleModuleAsyncOptions(options as never)).toThrow(
        new RegExp(message.replace(/[[\]]/g, "\\$&")),
      );
    }
  });
});

describe("definition normalization", () => {
  test("normalizes cron, interval and once definitions", () => {
    const cron = normalizeScheduleDefinition(
      {
        id: "cron",
        kind: "cron",
        expression: "@daily",
        enabled: false,
        overlap: "allow",
        maxConcurrent: 2,
        timeout: 100,
        description: "daily",
      },
      defaults,
      source,
    );
    expect(cron.kind).toBe("cron");
    if (cron.kind !== "cron") throw new Error("expected cron");
    expect(cron.timezone).toBe("UTC");
    expect(cron.enabled).toBe(false);
    expect(cron.overlap).toBe("allow");
    expect(cron.maxConcurrent).toBe(2);
    expect(cron.timeout).toBe(100);
    expect(cron.description).toBe("daily");
    expect(cron.source).toEqual(source);
    expect(Object.isFrozen(cron)).toBe(true);

    const interval = normalizeScheduleDefinition(
      {
        id: "interval",
        kind: "interval",
        milliseconds: 10,
        timezone: "Asia/Shanghai",
      } as never,
      defaults,
      source,
    );
    expect(interval).toMatchObject({
      kind: "interval",
      milliseconds: 10,
      overlap: "skip",
      maxConcurrent: 1,
    });

    const once = normalizeScheduleDefinition(
      { id: "once", kind: "once", delay: 0 },
      defaults,
      source,
    );
    expect(once).toMatchObject({ kind: "once", delay: 0, autoRemove: false });

    const autoRemoveDefaults = normalizeScheduleModuleOptions({ autoRemoveCompletedOnce: true });
    const dynamicSource: ScheduleSource = Object.freeze({ type: "dynamic" });
    const dynamicOnce = normalizeScheduleDefinition(
      { id: "dyn-once", kind: "once", delay: 0 },
      autoRemoveDefaults,
      dynamicSource,
    );
    expect(dynamicOnce).toMatchObject({ kind: "once", autoRemove: true });
    const dynamicOnceOverride = normalizeScheduleDefinition(
      { id: "dyn-once-keep", kind: "once", delay: 0, autoRemove: false },
      autoRemoveDefaults,
      dynamicSource,
    );
    expect(dynamicOnceOverride).toMatchObject({ kind: "once", autoRemove: false });
    const decoratorOnceDefault = normalizeScheduleDefinition(
      { id: "dec-once", kind: "once", delay: 0 },
      autoRemoveDefaults,
      source,
    );
    expect(decoratorOnceDefault).toMatchObject({ kind: "once", autoRemove: false });
    const decoratorOnceOptIn = normalizeScheduleDefinition(
      { id: "dec-once-rm", kind: "once", delay: 0, autoRemove: true },
      defaults,
      source,
    );
    expect(decoratorOnceOptIn).toMatchObject({ kind: "once", autoRemove: true });
    expect(() =>
      normalizeScheduleDefinition(
        { id: "once-bad-rm", kind: "once", delay: 0, autoRemove: "yes" as never },
        defaults,
        dynamicSource,
      ),
    ).toThrow(ScheduleDefinitionError);
  });

  test("applies module defaults and skip concurrency rules", () => {
    const allowDefaults = normalizeScheduleModuleOptions({
      overlap: "allow",
      maxConcurrent: 4,
      timeout: 50,
    });
    const inherited = normalizeScheduleDefinition(
      { id: "a", kind: "interval", milliseconds: 1 },
      allowDefaults,
      source,
    );
    expect(inherited.overlap).toBe("allow");
    expect(inherited.maxConcurrent).toBe(4);
    expect(inherited.timeout).toBe(50);

    const skipDefaults = normalizeScheduleModuleOptions({ overlap: "skip", maxConcurrent: 4 });
    const skipped = normalizeScheduleDefinition(
      { id: "b", kind: "interval", milliseconds: 1 },
      skipDefaults,
      source,
    );
    expect(skipped.maxConcurrent).toBe(1);
    expect(() =>
      normalizeScheduleDefinition(
        {
          id: "bad",
          kind: "interval",
          milliseconds: 1,
          maxConcurrent: 2,
        },
        skipDefaults,
        source,
      ),
    ).toThrow(ScheduleDefinitionError);

    // Once 任务始终将有效 maxConcurrent 约束为 1，并拒绝显式大于 1 的配置
    const onceInherited = normalizeScheduleDefinition(
      { id: "once-a", kind: "once", delay: 10 },
      allowDefaults,
      source,
    );
    expect(onceInherited.maxConcurrent).toBe(1);
    expect(() =>
      normalizeScheduleDefinition(
        {
          id: "once-bad",
          kind: "once",
          delay: 10,
          overlap: "allow",
          maxConcurrent: 2,
        },
        allowDefaults,
        source,
      ),
    ).toThrow(ScheduleDefinitionError);
  });

  test("validates ids and common fields", () => {
    const invalid: Array<[unknown, string]> = [
      [{ kind: "interval", milliseconds: 1 }, "id"],
      [{ id: "", kind: "interval", milliseconds: 1 }, "id"],
      [{ id: "   ", kind: "interval", milliseconds: 1 }, "id"],
      [{ id: "x".repeat(257), kind: "interval", milliseconds: 1 }, "id"],
      [{ id: "a\u0001", kind: "interval", milliseconds: 1 }, "id"],
      [{ id: "a", kind: "interval", milliseconds: 1, enabled: 1 }, "enabled"],
      [{ id: "a", kind: "interval", milliseconds: 1, overlap: "queue" }, "overlap"],
      [{ id: "a", kind: "interval", milliseconds: 1, maxConcurrent: 0 }, "maxConcurrent"],
      [{ id: "a", kind: "interval", milliseconds: 1, timeout: 0 }, "timeout"],
      [{ id: "a", kind: "interval", milliseconds: 1, description: 2 }, "description"],
      [{ id: "a", kind: "bogus", milliseconds: 1 }, "kind"],
    ];
    for (const [definition, message] of invalid) {
      expect(() => normalizeScheduleDefinition(definition as never, defaults, source)).toThrow(
        new RegExp(message),
      );
    }
    expect(() => normalizeScheduleDefinition("x" as never, defaults, source)).toThrow(
      ScheduleDefinitionError,
    );
  });

  test("validates cron expressions and time zones", () => {
    const invalid = [
      { id: "a", kind: "cron", expression: "" },
      { id: "a", kind: "cron", expression: "bad" },
      { id: "a", kind: "cron", expression: "0 3 * * * *" },
      { id: "a", kind: "cron", expression: "0 0 30 2 *" },
      { id: "a", kind: "cron", expression: "0 3 * * *", timezone: "Bad/Zone" },
      { id: "a", kind: "cron", expression: "0 3 * * *", timezone: 1 },
    ];
    for (const definition of invalid) {
      expect(() => normalizeScheduleDefinition(definition as never, defaults, source)).toThrow(
        ScheduleDefinitionError,
      );
    }
  });

  test("validates timer bounds", () => {
    expect(assertIntervalMilliseconds(1)).toBe(1);
    expect(assertIntervalMilliseconds(MAX_TIMER_DELAY)).toBe(MAX_TIMER_DELAY);
    expect(assertOnceDelay(0)).toBe(0);
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_DELAY + 1]) {
      expect(() => assertIntervalMilliseconds(value)).toThrow(ScheduleDefinitionError);
    }
    for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_DELAY + 1]) {
      expect(() => assertOnceDelay(value)).toThrow(ScheduleDefinitionError);
    }
    expect(() =>
      normalizeScheduleDefinition({ id: "i", kind: "interval", milliseconds: 0 }, defaults, source),
    ).toThrow(ScheduleDefinitionError);
    expect(() =>
      normalizeScheduleDefinition({ id: "o", kind: "once", delay: -1 }, defaults, source),
    ).toThrow(ScheduleDefinitionError);
  });

  test("validates decorator-facing common options", () => {
    validateCommonScheduleOptions({}, "@Cron");
    expect(() => validateCommonScheduleOptions(null as never, "@Cron")).toThrow(
      ScheduleDefinitionError,
    );
    expect(() => validateCommonScheduleOptions({ id: "" }, "@Cron")).toThrow(
      ScheduleDefinitionError,
    );
    expect(() => validateCommonScheduleOptions({ enabled: 1 as never }, "@Cron")).toThrow(
      ScheduleDefinitionError,
    );
    expect(() => validateCommonScheduleOptions({ timeout: -1 }, "@Cron")).toThrow(
      ScheduleDefinitionError,
    );
    expect(() =>
      validateCommonScheduleOptions({}, "@Cron", ScheduleConfigurationError),
    ).not.toThrow();
  });

  test("validates lock option and allows optional() dependency in forRootAsync", () => {
    const validLock = { acquire: async () => ({ release: async () => {} }) };
    const withLock = normalizeScheduleModuleOptions({ lock: validLock });
    expect(withLock.lock).toBe(validLock);
    expect(() => normalizeScheduleModuleOptions({ lock: {} as never })).toThrow(
      ScheduleConfigurationError,
    );
    expect(() =>
      normalizeScheduleDefinition(
        { id: "bad-lock", kind: "interval", milliseconds: 10, lock: { acquire: 1 } as never },
        defaults,
        source,
      ),
    ).toThrow(ScheduleDefinitionError);
    expect(() => validateCommonScheduleOptions({ lock: null as never }, "@Cron")).toThrow(
      ScheduleDefinitionError,
    );

    const normalizedAsync = normalizeScheduleModuleAsyncOptions({
      inject: [{ token: Symbol("opt"), optional: true }] as const,
      useFactory: () => ({}),
    });
    expect(normalizedAsync.inject).toHaveLength(1);
    expect(() =>
      normalizeScheduleModuleAsyncOptions({
        inject: [{ token: 123, optional: true }] as never,
        useFactory: () => ({}),
      }),
    ).toThrow(ScheduleConfigurationError);
  });

  test("memoizes validated IANA timezones in cron.ts", async () => {
    const { timezoneProblem } = await import("../src/cron.ts");
    const orig = Intl.DateTimeFormat;
    let calls = 0;
    const Wrapped = function (
      this: unknown,
      ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
    ) {
      calls++;
      return new orig(...args);
    } as unknown as typeof Intl.DateTimeFormat;
    Wrapped.supportedLocalesOf = orig.supportedLocalesOf;
    globalThis.Intl.DateTimeFormat = Wrapped;
    try {
      expect(timezoneProblem("America/New_York")).toBeUndefined();
      const afterFirst = calls;
      expect(timezoneProblem("America/New_York")).toBeUndefined();
      expect(calls).toBe(afterFirst);
    } finally {
      globalThis.Intl.DateTimeFormat = orig;
    }
  });
});
