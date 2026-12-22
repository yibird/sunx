import type { InjectionToken, ModuleInput } from "@sunxjs/core";
import { QueueConfigurationError, QueueDefinitionError, QueueError } from "../errors.ts";

export type ErrorClass = new (message: string, options?: ErrorOptions) => QueueError;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 仅做运行时对象形态校验，不破坏已具名接口的静态类型收窄。 */
export function isObjectLike(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isToken(value: unknown): value is InjectionToken<unknown> {
  return typeof value === "function" || typeof value === "string" || typeof value === "symbol";
}

export function isModuleInput(value: unknown): value is ModuleInput {
  return isRecord(value) || typeof value === "function";
}

export function assertInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
  ErrorType: ErrorClass = QueueConfigurationError,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new ErrorType(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

export function assertBoolean(
  value: unknown,
  label: string,
  ErrorType: ErrorClass = QueueConfigurationError,
): boolean {
  if (typeof value !== "boolean") {
    throw new ErrorType(`${label} must be a boolean.`);
  }
  return value;
}

/** 校验队列名：非空、不含空白或控制字符、长度不超过 128。 */
export function assertQueueName(value: unknown, label = "Queue name"): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 128 ||
    /[\s\p{Cc}]/u.test(value)
  ) {
    throw new QueueDefinitionError(
      `${label} must be a non-empty string of at most 128 characters without whitespace or control characters.`,
    );
  }
  return value;
}

/** 校验任务名：非空、不含控制字符、长度不超过 256（允许 `"*"` 作为默认通配处理器）。 */
export function assertJobName(value: unknown, label = "Job name"): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 256 ||
    /\p{Cc}/u.test(value)
  ) {
    throw new QueueDefinitionError(
      `${label} must be a non-empty string of at most 256 characters without control characters.`,
    );
  }
  return value;
}

/** 校验任务 ID：非空、不含控制字符、长度不超过 256。 */
export function assertJobId(value: unknown, label = "jobId"): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 256 ||
    /\p{Cc}/u.test(value)
  ) {
    throw new QueueDefinitionError(
      `${label} must be a non-empty string of at most 256 characters without control characters.`,
    );
  }
  return value;
}
