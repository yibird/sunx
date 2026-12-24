import { ScheduleDefinitionError } from "./errors.ts";
import {
  assertIntervalMilliseconds,
  assertOnceDelay,
  validateCommonScheduleOptions,
} from "./options/validation.ts";
import type {
  CommonScheduleOptions,
  CronOptions,
  IntervalOptions,
  OnceOptions,
  ScheduleTaskContext,
} from "./types.ts";
import { isArray, isBoolean, isFunc, isString } from "@sunxjs/core/internal";

/** `Bun.cron` 原生支持的 7 个命名 Cron 表达式常量。 */
export const CronExpression = Object.freeze({
  YEARLY: "@yearly",
  ANNUALLY: "@annually",
  MONTHLY: "@monthly",
  WEEKLY: "@weekly",
  DAILY: "@daily",
  MIDNIGHT: "@midnight",
  HOURLY: "@hourly",
} as const);

/** 命名 Cron 表达式联合类型。 */
export type CronExpression = (typeof CronExpression)[keyof typeof CronExpression];

/** 写入方法元数据的原始调度定义（尚未合并模块级默认配置）。 */
export type MethodScheduleDefinition =
  | (CommonScheduleOptions & {
      readonly kind: "cron";
      readonly expression: string;
      readonly timezone?: string;
    })
  | (CommonScheduleOptions & {
      readonly kind: "interval";
      readonly milliseconds: number;
    })
  | (CommonScheduleOptions & {
      readonly kind: "once";
      readonly delay: number;
      readonly autoRemove?: boolean;
    });

/** 方法函数到调度元数据的弱引用映射，避免阻止类与方法回收。 */
const schedules = new WeakMap<Function, MethodScheduleDefinition>();

/** 浅拷贝并冻结装饰器选项，防止外部后续修改对象影响已登记的元数据。 */
function copyOptions<T extends CommonScheduleOptions>(options: T | undefined, label: string): T {
  if (options === undefined) return Object.freeze({}) as T;
  if (typeof options !== "object" || options === null || isArray(options)) {
    throw new ScheduleDefinitionError(`${label}: options must be an object.`);
  }
  validateCommonScheduleOptions(options, label);
  return Object.freeze({ ...options });
}

/** 构造标准 TC39 方法装饰器：仅接受公开、字符串命名的实例方法，并禁止同一方法重复声明。 */
function mark(definition: MethodScheduleDefinition) {
  return <T extends (context: ScheduleTaskContext) => unknown>(
    value: T,
    context: ClassMethodDecoratorContext,
  ): T => {
    if (
      context.kind !== "method" ||
      context.static ||
      context.private ||
      !isString(context.name) ||
      context.name.startsWith("#")
    ) {
      throw new ScheduleDefinitionError(
        `Schedule "${String(context.name)}" must be a public, string-named instance method.`,
      );
    }
    if (schedules.has(value)) {
      throw new ScheduleDefinitionError(
        `Method "${context.name}" declares more than one schedule.`,
      );
    }
    schedules.set(value, Object.freeze(definition));
    return value;
  };
}

/**
 * 声明 Cron 定时调度方法。仅写入元数据，不启动定时器；表达式与时区在调度器准备阶段完整校验。
 */
export function Cron(expression: CronExpression | (string & {}), options?: CronOptions) {
  if (!isString(expression) || expression.trim() === "") {
    throw new ScheduleDefinitionError("@Cron: expression must be a non-empty string.");
  }
  const copied = copyOptions(options, "@Cron");
  if (
    copied.timezone !== undefined &&
    (!isString(copied.timezone) || copied.timezone.trim() === "")
  ) {
    throw new ScheduleDefinitionError("@Cron: timezone must be a non-empty IANA name.");
  }
  return mark({ ...copied, kind: "cron", expression });
}

/**
 * 声明固定时间间隔调度方法（毫秒）。从装载时刻起按固定周期触发，错过的 tick 不补发。
 */
export function Interval(milliseconds: number, options?: IntervalOptions) {
  const copied = copyOptions(options, "@Interval");
  return mark({
    ...copied,
    kind: "interval",
    milliseconds: assertIntervalMilliseconds(milliseconds),
  });
}

/**
 * 声明一次性延迟调度方法（毫秒）。最多执行一次，不允许配置大于 `1` 的并发上限。
 */
export function Once(delay: number, options?: OnceOptions) {
  const copied = copyOptions(options as CommonScheduleOptions | undefined, "@Once") as OnceOptions &
    CommonScheduleOptions;
  if (copied.maxConcurrent !== undefined && copied.maxConcurrent !== 1) {
    throw new ScheduleDefinitionError(
      "@Once: once schedules cannot use maxConcurrent greater than 1.",
    );
  }
  if (copied.autoRemove !== undefined && !isBoolean(copied.autoRemove)) {
    throw new ScheduleDefinitionError("@Once: autoRemove must be a boolean.");
  }
  return mark({
    ...copied,
    kind: "once",
    delay: assertOnceDelay(delay),
  });
}

/** 从原型链上发现的单条带装饰器方法记录。 */
export interface ScheduledMethod {
  readonly name: string;
  readonly definition: MethodScheduleDefinition;
}

/**
 * 沿原型链读取被调度装饰器标记的方法，且不触发 getter。
 * 子类覆写同名方法时会自动遮蔽父类方法，即使子类覆写未重新声明调度装饰器。
 */
export function* scheduledMethods(prototype: object): Generator<ScheduledMethod> {
  const seen = new Set(["constructor"]);
  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      const value = descriptor?.value as unknown;
      if (!isFunc(value)) continue;
      const definition = schedules.get(value);
      if (definition) yield { name, definition };
    }
  }
}
