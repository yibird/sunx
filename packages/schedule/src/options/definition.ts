import { isRecord } from "@sunxjs/core/internal";
import { nextCronAt, timezoneProblem } from "../cron.ts";
import { ScheduleDefinitionError } from "../errors.ts";
import type {
  CommonScheduleOptions,
  NormalizedScheduleDefinition,
  ScheduleSource,
} from "../types.ts";
import { MAX_TIMER_DELAY, type NormalizedScheduleModuleOptions } from "./types.ts";
import {
  fail,
  assertInteger,
  assertBoolean,
  assertOverlap,
  assertTimeout,
  assertLock,
  assertDescription,
  assertScheduleId,
} from "./validation.ts";

interface RawScheduleBase extends CommonScheduleOptions {
  readonly kind: "cron" | "interval" | "once";
}

/** 尚未合并模块默认值的原始调度定义（来源于装饰器元数据或动态 `add()` 入参）。 */
export type RawScheduleDefinition =
  | (RawScheduleBase & {
      readonly kind: "cron";
      readonly expression: string;
      readonly timezone?: string;
    })
  | (RawScheduleBase & {
      readonly kind: "interval";
      readonly milliseconds: number;
    })
  | (RawScheduleBase & {
      readonly kind: "once";
      readonly delay: number;
      readonly autoRemove?: boolean;
    });

/**
 * 单遍校验并规范化单条调度定义：合并模块默认值、约束一次性/skip 并发上限并验证 Cron/Timer 参数。
 * `now` 默认取 `Date.now()`，由 `Scheduler` 调用时传入注入时钟的当前时间以保证测试确定性。
 */
export function normalizeScheduleDefinition(
  input: RawScheduleDefinition,
  defaults: NormalizedScheduleModuleOptions,
  source: ScheduleSource,
  fallbackId?: string,
  now: number = Date.now(),
): NormalizedScheduleDefinition {
  if (!isRecord(input)) fail(ScheduleDefinitionError, "Schedule definition must be an object.");
  const id = assertScheduleId(input.id ?? fallbackId);
  const label = `Schedule "${id}"`;

  const enabled =
    input.enabled === undefined
      ? true
      : assertBoolean(input.enabled, `${label}: enabled`, ScheduleDefinitionError);
  const overlap =
    input.overlap === undefined
      ? defaults.overlap
      : assertOverlap(input.overlap, `${label}: overlap`, ScheduleDefinitionError);
  const rawMaxConcurrent =
    input.maxConcurrent === undefined
      ? undefined
      : assertInteger(
          input.maxConcurrent,
          1,
          Number.MAX_SAFE_INTEGER,
          `${label}: maxConcurrent`,
          ScheduleDefinitionError,
        );
  if (input.kind === "once" && rawMaxConcurrent !== undefined && rawMaxConcurrent !== 1) {
    fail(
      ScheduleDefinitionError,
      `${label}: once schedules cannot use maxConcurrent greater than 1.`,
    );
  }
  if (overlap === "skip" && rawMaxConcurrent !== undefined && rawMaxConcurrent !== 1) {
    fail(
      ScheduleDefinitionError,
      `${label}: overlap "skip" cannot use maxConcurrent greater than 1.`,
    );
  }
  // 一次性任务与 skip 策略强制有效并发上限为 1，不继承模块级 allow/maxConcurrent。
  const maxConcurrent =
    input.kind === "once" || overlap === "skip" ? 1 : (rawMaxConcurrent ?? defaults.maxConcurrent);
  const timeout =
    input.timeout === undefined
      ? defaults.timeout
      : assertTimeout(input.timeout, `${label}: timeout`, ScheduleDefinitionError);
  const lock =
    input.lock === undefined
      ? defaults.lock
      : assertLock(input.lock, `${label}: lock`, ScheduleDefinitionError);
  const description = assertDescription(
    input.description,
    `${label}: description`,
    ScheduleDefinitionError,
  );

  const base = {
    id,
    enabled,
    overlap,
    maxConcurrent,
    ...(timeout === undefined ? {} : { timeout }),
    ...(lock === undefined ? {} : { lock }),
    ...(description === undefined ? {} : { description }),
    source: Object.freeze({ ...source }),
  } as const;

  switch (input.kind) {
    case "cron": {
      if (typeof input.expression !== "string" || input.expression.trim() === "") {
        fail(ScheduleDefinitionError, `${label}: cron expression must be a non-empty string.`);
      }
      const expression = input.expression.trim();
      if (input.timezone !== undefined && typeof input.timezone !== "string") {
        fail(ScheduleDefinitionError, `${label}: timezone must be a string.`);
      }
      const timezone = input.timezone ?? defaults.timezone;
      const zoneProblem = timezoneProblem(timezone);
      if (zoneProblem !== undefined) fail(ScheduleDefinitionError, `${label}: ${zoneProblem}`);
      const parsed = nextCronAt(expression, timezone, now);
      if (parsed.error !== undefined)
        fail(ScheduleDefinitionError, `${label}: invalid cron: ${parsed.error}`);
      return Object.freeze({ ...base, kind: "cron", expression, timezone });
    }
    case "interval": {
      const milliseconds = assertInteger(
        input.milliseconds,
        1,
        MAX_TIMER_DELAY,
        `${label}: milliseconds`,
        ScheduleDefinitionError,
      );
      return Object.freeze({ ...base, kind: "interval", milliseconds });
    }
    case "once": {
      const delay = assertInteger(
        input.delay,
        0,
        MAX_TIMER_DELAY,
        `${label}: delay`,
        ScheduleDefinitionError,
      );
      const autoRemove =
        input.autoRemove === undefined
          ? source.type === "dynamic" && defaults.autoRemoveCompletedOnce === true
          : assertBoolean(input.autoRemove, `${label}: autoRemove`, ScheduleDefinitionError);
      return Object.freeze({ ...base, kind: "once", delay, autoRemove });
    }
    default:
      fail(ScheduleDefinitionError, `${label}: kind must be "cron", "interval", or "once".`);
  }
}
