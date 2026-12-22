import { isRecord } from "@sunxjs/core/internal";
import { ScheduleConfigurationError } from "../errors.ts";
import type {
  RemoveScheduleOptions,
  PauseScheduleOptions,
  StopOptions,
  NormalizedScheduleModuleOptions,
} from "./types.ts";
import { fail, assertBoolean, assertTimeout } from "./validation.ts";

/** 校验并规范化 `Scheduler.stop()` 入参，缺省字段回退到模块级 `shutdown` 配置。 */
export function normalizeStopOptions(
  options: StopOptions | undefined,
  defaults: NormalizedScheduleModuleOptions,
): { readonly timeout: number; readonly abortRunning: boolean } {
  if (options !== undefined && !isRecord(options)) {
    fail(ScheduleConfigurationError, "stop options must be an object.");
  }
  const timeout =
    options?.timeout === undefined
      ? defaults.shutdown.timeout
      : assertTimeout(options.timeout, "stop.timeout", ScheduleConfigurationError);
  const abortRunning =
    options?.abortRunning === undefined
      ? defaults.shutdown.abortRunning
      : assertBoolean(options.abortRunning, "stop.abortRunning", ScheduleConfigurationError);
  return { timeout, abortRunning };
}

/** 校验 `remove()` / `pause()` 的 `{ abortRunning }` 选项，返回解析后的布尔值。 */
export function assertAbortRunningOptions(
  options: RemoveScheduleOptions | PauseScheduleOptions | undefined,
): boolean {
  if (options === undefined) return false;
  if (!isRecord(options))
    fail(ScheduleConfigurationError, "Schedule operation options must be an object.");
  if (options.abortRunning === undefined) return false;
  return assertBoolean(options.abortRunning, "abortRunning", ScheduleConfigurationError);
}
