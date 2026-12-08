import { expect, test } from "bun:test";
import { Cron, CronExpression, Interval, Once, scheduledMethods } from "../src/decorators.ts";
import { discoverScheduledMethods, tokenName } from "../src/discovery.ts";
import { ScheduleDefinitionError } from "../src/errors.ts";

test("CronExpression exposes the seven named expressions", () => {
  expect(CronExpression).toEqual({
    YEARLY: "@yearly",
    ANNUALLY: "@annually",
    MONTHLY: "@monthly",
    WEEKLY: "@weekly",
    DAILY: "@daily",
    MIDNIGHT: "@midnight",
    HOURLY: "@hourly",
  });
  expect(Object.isFrozen(CronExpression)).toBe(true);
});

test("decorators store metadata without executing tasks", () => {
  let calls = 0;
  class Tasks {
    @Cron("@daily", { id: "cron", timezone: "UTC", description: "daily" })
    cron(): void {
      calls++;
    }

    @Interval(10_000, { id: "interval", overlap: "allow", maxConcurrent: 2 })
    interval(): void {
      calls++;
    }

    @Once(0, { id: "once", enabled: false, autoRemove: true })
    once(): void {
      calls++;
    }
  }
  expect(calls).toBe(0);
  const methods = discoverScheduledMethods(new Tasks());
  expect(methods.map((method) => method.name)).toEqual(["cron", "interval", "once"]);
  expect(methods.map((method) => method.definition.kind)).toEqual(["cron", "interval", "once"]);
  expect(methods[0]!.definition).toMatchObject({
    id: "cron",
    timezone: "UTC",
    description: "daily",
  });
  expect(methods[1]!.definition).toMatchObject({
    id: "interval",
    overlap: "allow",
    maxConcurrent: 2,
  });
  expect(methods[2]!.definition).toMatchObject({ id: "once", enabled: false, autoRemove: true });
  expect(calls).toBe(0);
});

test("decorator options are copied and frozen", () => {
  const options = { id: "stable", enabled: true };
  class Tasks {
    @Cron("0 3 * * *", options)
    run(): void {}
  }
  options.id = "changed";
  const [method] = discoverScheduledMethods(new Tasks());
  expect(method!.definition.id).toBe("stable");
  expect(Object.isFrozen(method!.definition)).toBe(true);
});

test("rejects invalid decorator arguments and duplicate schedules", () => {
  expect(() => Cron("")).toThrow(ScheduleDefinitionError);
  expect(() => Cron("0 3 * * *", { timezone: "" })).toThrow(ScheduleDefinitionError);
  expect(() => Cron("0 3 * * *", null as never)).toThrow(ScheduleDefinitionError);
  expect(() => Cron("0 3 * * *", [] as never)).toThrow(ScheduleDefinitionError);
  expect(() => Interval(0)).toThrow(ScheduleDefinitionError);
  expect(() => Interval(1.5)).toThrow(ScheduleDefinitionError);
  expect(() => Interval(1, { overlap: "bad" as never })).toThrow(ScheduleDefinitionError);
  expect(() => Interval(1, { maxConcurrent: 0 })).toThrow(ScheduleDefinitionError);
  expect(() => Interval(1, { timeout: 0 })).toThrow(ScheduleDefinitionError);
  expect(() => Interval(1, { id: "" })).toThrow(ScheduleDefinitionError);
  expect(() => Interval(1, { id: "   " })).toThrow(ScheduleDefinitionError);
  expect(() => Once(-1)).toThrow(ScheduleDefinitionError);
  expect(() => Once(10, { maxConcurrent: 2 } as never)).toThrow(ScheduleDefinitionError);
  expect(() => Once(10, { autoRemove: "yes" as never })).toThrow(ScheduleDefinitionError);

  expect(() => {
    class Duplicate {
      @Cron("0 3 * * *")
      @Interval(1_000)
      run(): void {}
    }
    void Duplicate;
  }).toThrow(ScheduleDefinitionError);

  expect(() => {
    class Static {
      @Interval(1_000)
      static run(): void {}
    }
    void Static;
  }).toThrow(ScheduleDefinitionError);

  expect(() => {
    class SymbolMethod {
      @Interval(1_000)
      [Symbol("run")](): void {}
    }
    void SymbolMethod;
  }).toThrow(ScheduleDefinitionError);
});

test("inheritance only keeps methods that were not overridden", () => {
  class Base {
    @Interval(1_000, { id: "base" })
    run(): string {
      return "base";
    }
  }
  class Child extends Base {}

  const inherited = discoverScheduledMethods(new Child());
  expect(inherited.map((method) => method.name)).toEqual(["run"]);
  expect(inherited[0]!.definition.id).toBe("base");

  class Shadowed extends Base {
    override run(): string {
      return "shadowed";
    }
  }
  expect(discoverScheduledMethods(new Shadowed())).toEqual([]);

  class Redeclared extends Base {
    @Interval(1_000, { id: "child" })
    override run(): string {
      return "child";
    }
  }
  const redeclared = discoverScheduledMethods(new Redeclared());
  expect(redeclared).toHaveLength(1);
  expect(redeclared[0]!.definition.id).toBe("child");
});

test("scheduledMethods skips getters and constructors", () => {
  class WithGetter {
    get virtual(): () => void {
      return () => {};
    }
    run(): void {}
  }
  expect([...scheduledMethods(WithGetter.prototype)]).toEqual([]);
});

test("tokenName produces stable diagnostics", () => {
  class Service {}
  expect(tokenName(Service)).toBe("Service");
  expect(tokenName("token")).toBe("token");
  expect(tokenName(Symbol("symbol"))).toBe("symbol");
  expect(tokenName(Symbol(""))).toBe("Symbol()");
  expect(tokenName(class {})).toBe("<anonymous>");
  expect(() => discoverScheduledMethods(null as never)).toThrow(ScheduleDefinitionError);
});
