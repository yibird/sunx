import { expect, test } from "bun:test";
import * as schedule from "../index.ts";

const RUNTIME_EXPORTS = [
  "Cron",
  "CronExpression",
  "DuplicateScheduleError",
  "SCHEDULE_ERROR_CODES",
  "SCHEDULE_EVENTS",
  "Interval",
  "Once",
  "ScheduleConfigurationError",
  "ScheduleDefinitionError",
  "ScheduleError",
  "ScheduleFinishedError",
  "ScheduleLimitError",
  "ScheduleModule",
  "ScheduleNotFoundError",
  "ScheduleStoppedError",
  "ScheduleTimeoutError",
  "Scheduler",
  "createScheduler",
].sort();

test("@sunx/schedule runtime public API is fixed", () => {
  expect(Object.keys(schedule).sort()).toEqual(RUNTIME_EXPORTS);
  expect((schedule as Record<string, unknown>).default).toBeUndefined();
});

test("public error classes preserve names, inheritance and contexts", () => {
  const cause = new Error("cause");
  const errors = [
    new schedule.ScheduleError("base", { cause }),
    new schedule.ScheduleConfigurationError("config", { cause }),
    new schedule.ScheduleDefinitionError("definition", { cause }),
    new schedule.DuplicateScheduleError("job"),
    new schedule.ScheduleLimitError(3),
    new schedule.ScheduleNotFoundError("missing"),
    new schedule.ScheduleFinishedError("once"),
    new schedule.ScheduleStoppedError(),
    new schedule.ScheduleTimeoutError("slow", 10),
  ];
  expect(errors.map((error) => error.name)).toEqual([
    "ScheduleError",
    "ScheduleConfigurationError",
    "ScheduleDefinitionError",
    "DuplicateScheduleError",
    "ScheduleLimitError",
    "ScheduleNotFoundError",
    "ScheduleFinishedError",
    "ScheduleStoppedError",
    "ScheduleTimeoutError",
  ]);
  expect(errors.every((error) => error instanceof schedule.ScheduleError)).toBe(true);
  expect(errors[0]!.cause).toBe(cause);
  expect(errors[1]!.cause).toBe(cause);
  expect(errors[2]!.cause).toBe(cause);
  expect(errors[3]!.message).toContain("job");
  expect(errors[4]!.message).toContain("3");
  expect(errors[5]!.message).toContain("missing");
  expect(errors[6]!.message).toContain("once");
  expect(errors[8]).toMatchObject({ id: "slow", timeout: 10 });
});

test("CronExpression values are stable", () => {
  expect(schedule.CronExpression.DAILY).toBe("@daily");
  expect(schedule.CronExpression.MIDNIGHT).toBe("@midnight");
  expect(Object.isFrozen(schedule.CronExpression)).toBe(true);
});

test("error codes and event names are frozen, unique and stable", () => {
  expect(Object.isFrozen(schedule.SCHEDULE_ERROR_CODES)).toBe(true);
  const codes = Object.values(schedule.SCHEDULE_ERROR_CODES);
  expect(new Set(codes).size).toBe(codes.length);
  expect(new schedule.ScheduleTimeoutError("job", 10).code).toBe("SXS4008");
  expect(new schedule.ScheduleStoppedError().code).toBe("SXS4007");

  expect(Object.isFrozen(schedule.SCHEDULE_EVENTS)).toBe(true);
  const names = Object.values(schedule.SCHEDULE_EVENTS);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(/^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)+$/);
  expect(schedule.SCHEDULE_EVENTS.ScheduleTimedOut).toBe("schedule.timedOut");
});
