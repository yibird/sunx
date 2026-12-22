import {
  readModuleDefinition,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type OptionalDependency,
} from "@sunxjs/core";
import { ScheduleConfigurationError, ScheduleDefinitionError, ScheduleError } from "../errors.ts";
import type { CommonScheduleOptions, OverlapPolicy, ScheduleLock } from "../types.ts";
import { MAX_TIMER_DELAY } from "./types.ts";

type ErrorClass = new (message: string, options?: ErrorOptions) => ScheduleError;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isToken(value: unknown): value is InjectionToken<unknown> {
  return typeof value === "function" || typeof value === "string" || typeof value === "symbol";
}

export function isOptionalDependency(value: unknown): value is OptionalDependency {
  return isRecord(value) && value.optional === true && isToken(value.token);
}

export function fail(ErrorType: ErrorClass, message: string, options?: ErrorOptions): never {
  throw new ErrorType(message, options);
}

/** 校验模块引用为合法的 `defineModule` 定义对象或被 `@Module` 装饰的类。 */
export function assertModuleInput(value: unknown, label: string): ModuleInput {
  try {
    readModuleDefinition(value as ModuleInput);
  } catch (cause) {
    fail(
      ScheduleConfigurationError,
      `${label} must be a module definition or a class decorated with @Module.`,
      { cause },
    );
  }
  return value as ModuleInput;
}

/** 提取模块定义对象或 `@Module` 类的稳定可读名称，供错误消息与日志诊断使用。 */
export function moduleInputName(module: ModuleInput): string {
  return (
    readModuleDefinition(module).name ||
    (typeof module === "function" ? module.name : "") ||
    "<anonymous>"
  );
}

/** 校验自定义 Logger 满足 Core `Logger` 最小方法契约。 */
export function assertLogger(value: unknown): Logger {
  if (
    !isRecord(value) ||
    typeof value.debug !== "function" ||
    typeof value.info !== "function" ||
    typeof value.warn !== "function" ||
    typeof value.error !== "function" ||
    typeof value.child !== "function"
  ) {
    fail(
      ScheduleConfigurationError,
      "logger must implement debug(), info(), warn(), error() and child().",
    );
  }
  return value as unknown as Logger;
}

export function assertInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
  ErrorType: ErrorClass,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    fail(ErrorType, `${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

export function assertBoolean(value: unknown, label: string, ErrorType: ErrorClass): boolean {
  if (typeof value !== "boolean") fail(ErrorType, `${label} must be a boolean.`);
  return value;
}

export function assertOverlap(value: unknown, label: string, ErrorType: ErrorClass): OverlapPolicy {
  if (value !== "skip" && value !== "allow") {
    fail(ErrorType, `${label} must be "skip" or "allow".`);
  }
  return value;
}

export function assertTimeout(value: unknown, label: string, ErrorType: ErrorClass): number {
  return assertInteger(value, 1, MAX_TIMER_DELAY, label, ErrorType);
}

export function assertLock(value: unknown, label: string, ErrorType: ErrorClass): ScheduleLock {
  if (!isRecord(value) || typeof value.acquire !== "function") {
    fail(ErrorType, `${label} must be an object implementing acquire().`);
  }
  return value as unknown as ScheduleLock;
}

export function assertDescription(
  value: unknown,
  label: string,
  ErrorType: ErrorClass,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(ErrorType, `${label} must be a string.`);
  return value;
}

/** 校验调度 ID：必须是非空、非纯空白、长度不超过 256 且不含 Unicode 控制字符的字符串。 */
export function assertScheduleId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim().length === 0 ||
    value.length > 256 ||
    /\p{Cc}/u.test(value)
  ) {
    fail(
      ScheduleDefinitionError,
      "Schedule id must be a non-empty, non-whitespace string of at most 256 characters without control characters.",
    );
  }
  return value;
}

/** 供装饰器阶段调用的通用选项结构校验（此时模块级默认配置尚未可知）。 */
export function validateCommonScheduleOptions(
  options: CommonScheduleOptions,
  label: string,
  ErrorType: ErrorClass = ScheduleDefinitionError,
): void {
  if (!isRecord(options)) fail(ErrorType, `${label}: options must be an object.`);
  if (options.id !== undefined) assertScheduleId(options.id);
  if (options.enabled !== undefined) assertBoolean(options.enabled, `${label}: enabled`, ErrorType);
  if (options.overlap !== undefined) assertOverlap(options.overlap, `${label}: overlap`, ErrorType);
  if (options.maxConcurrent !== undefined) {
    assertInteger(
      options.maxConcurrent,
      1,
      Number.MAX_SAFE_INTEGER,
      `${label}: maxConcurrent`,
      ErrorType,
    );
  }
  if (options.timeout !== undefined) assertTimeout(options.timeout, `${label}: timeout`, ErrorType);
  if (options.lock !== undefined) assertLock(options.lock, `${label}: lock`, ErrorType);
  assertDescription(options.description, `${label}: description`, ErrorType);
}

/** 校验 `@Interval` 周期毫秒数（`1` 至 `MAX_TIMER_DELAY` 的安全整数）。 */
export function assertIntervalMilliseconds(value: unknown, label = "@Interval"): number {
  return assertInteger(value, 1, MAX_TIMER_DELAY, label, ScheduleDefinitionError);
}

/** 校验 `@Once` 延迟毫秒数（`0` 至 `MAX_TIMER_DELAY` 的安全整数）。 */
export function assertOnceDelay(value: unknown, label = "@Once"): number {
  return assertInteger(value, 0, MAX_TIMER_DELAY, label, ScheduleDefinitionError);
}
