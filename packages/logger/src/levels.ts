import type { LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError } from "./errors.ts";
import { isString } from "@sunxjs/core/internal";

/** 可实际输出的日志级别（不含关闭输出的 `silent`）。 */
export type ActiveLogLevel = Exclude<LogLevel, "silent">;

/** 级别数值权重，数值越大越严重。 */
export const LOG_LEVEL_WEIGHTS: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

/** 校验并归一化日志级别；非法值立即抛出 `LoggerConfigurationError`。 */
export function assertLogLevel(value: unknown, fieldName = "level"): LogLevel {
  if (isString(value) && Object.hasOwn(LOG_LEVEL_WEIGHTS, value)) {
    return value as LogLevel;
  }
  throw new LoggerConfigurationError(
    `Invalid ${fieldName} "${String(value)}"; expected debug, info, warn, error or silent.`,
  );
}

/** 判断候选输出级别是否满足阈值要求。 */
export function isLevelEnabled(candidate: ActiveLogLevel, threshold: LogLevel): boolean {
  return LOG_LEVEL_WEIGHTS[candidate] >= LOG_LEVEL_WEIGHTS[threshold];
}
