import { isRecord, isTokenLike } from "@sunxjs/core/internal";
import type { InjectionToken, ProviderDependency } from "@sunxjs/core";
import { timezoneProblem } from "../cron.ts";
import { ScheduleConfigurationError } from "../errors.ts";
import {
  DEFAULT_MAX_SCHEDULES,
  DEFAULT_SHUTDOWN_TIMEOUT,
  type ScheduleModuleOptions,
  type ScheduleModuleAsyncOptions,
  type NormalizedScheduleModuleOptions,
  type NormalizedScheduleModuleAsyncOptions,
} from "./types.ts";
import {
  isOptionalDependency,
  fail,
  assertModuleInput,
  assertLogger,
  assertInteger,
  assertBoolean,
  assertOverlap,
  assertTimeout,
  assertLock,
} from "./validation.ts";

/** 校验并规范化 `ScheduleModule.forRoot()` 及 `forRootAsync()` 工厂返回的配置对象。 */
export function normalizeScheduleModuleOptions(
  options: ScheduleModuleOptions = {},
): NormalizedScheduleModuleOptions {
  if (!isRecord(options))
    fail(ScheduleConfigurationError, "Schedule module options must be an object.");
  const input: ScheduleModuleOptions = options;

  if (input.global !== undefined) {
    assertBoolean(input.global, "global", ScheduleConfigurationError);
  }
  const autoStart =
    input.autoStart === undefined
      ? true
      : assertBoolean(input.autoStart, "autoStart", ScheduleConfigurationError);
  const autoDiscover =
    input.autoDiscover === undefined
      ? true
      : assertBoolean(input.autoDiscover, "autoDiscover", ScheduleConfigurationError);
  const autoRemoveCompletedOnce =
    input.autoRemoveCompletedOnce === undefined
      ? false
      : assertBoolean(
          input.autoRemoveCompletedOnce,
          "autoRemoveCompletedOnce",
          ScheduleConfigurationError,
        );
  const keepAlive =
    input.keepAlive === undefined
      ? true
      : assertBoolean(input.keepAlive, "keepAlive", ScheduleConfigurationError);

  const timezone = input.timezone ?? "UTC";
  const zoneProblem = timezoneProblem(timezone);
  if (zoneProblem !== undefined) fail(ScheduleConfigurationError, `timezone: ${zoneProblem}`);

  const overlap =
    input.overlap === undefined
      ? "skip"
      : assertOverlap(input.overlap, "overlap", ScheduleConfigurationError);
  const maxConcurrent =
    input.maxConcurrent === undefined
      ? 1
      : assertInteger(
          input.maxConcurrent,
          1,
          Number.MAX_SAFE_INTEGER,
          "maxConcurrent",
          ScheduleConfigurationError,
        );
  const timeout =
    input.timeout === undefined
      ? undefined
      : assertTimeout(input.timeout, "timeout", ScheduleConfigurationError);
  const maxSchedules =
    input.maxSchedules === undefined
      ? DEFAULT_MAX_SCHEDULES
      : assertInteger(
          input.maxSchedules,
          1,
          Number.MAX_SAFE_INTEGER,
          "maxSchedules",
          ScheduleConfigurationError,
        );

  if (input.schedules !== undefined && !Array.isArray(input.schedules)) {
    fail(ScheduleConfigurationError, "schedules must be an array.");
  }
  const schedules = (input.schedules ?? []).map((entry, index) => {
    if (isTokenLike(entry)) return Object.freeze({ provider: entry as InjectionToken<object> });
    if (!isRecord(entry) || !isTokenLike(entry.provider)) {
      fail(
        ScheduleConfigurationError,
        `schedules[${index}] must be a provider token or contain a provider token.`,
      );
    }
    const module =
      entry.module === undefined
        ? undefined
        : assertModuleInput(entry.module, `schedules[${index}].module`);
    return Object.freeze({
      provider: entry.provider as InjectionToken<object>,
      ...(module === undefined ? {} : { module }),
    });
  });

  if (input.modules !== undefined && !Array.isArray(input.modules)) {
    fail(ScheduleConfigurationError, "modules must be an array.");
  }
  const modules = (input.modules ?? []).map((entry, index) =>
    assertModuleInput(entry, `modules[${index}]`),
  );

  if (input.imports !== undefined && !Array.isArray(input.imports)) {
    fail(ScheduleConfigurationError, "imports must be an array.");
  }
  const imports = (input.imports ?? []).map((entry, index) =>
    assertModuleInput(entry, `imports[${index}]`),
  );

  const logger = input.logger === undefined ? undefined : assertLogger(input.logger);
  if (input.onError !== undefined && typeof input.onError !== "function") {
    fail(ScheduleConfigurationError, "onError must be a function.");
  }
  if (input.wrapExecution !== undefined && typeof input.wrapExecution !== "function") {
    fail(ScheduleConfigurationError, "wrapExecution must be a function.");
  }
  const lock =
    input.lock === undefined
      ? undefined
      : assertLock(input.lock, "lock", ScheduleConfigurationError);

  const shutdown = input.shutdown;
  if (shutdown !== undefined && !isRecord(shutdown)) {
    fail(ScheduleConfigurationError, "shutdown must be an object.");
  }
  const shutdownTimeout =
    shutdown?.timeout === undefined
      ? DEFAULT_SHUTDOWN_TIMEOUT
      : assertTimeout(shutdown.timeout, "shutdown.timeout", ScheduleConfigurationError);
  const abortRunning =
    shutdown?.abortRunning === undefined
      ? true
      : assertBoolean(shutdown.abortRunning, "shutdown.abortRunning", ScheduleConfigurationError);

  return Object.freeze({
    autoStart,
    autoDiscover,
    explicitDiscovery: input.schedules !== undefined || input.modules !== undefined,
    autoRemoveCompletedOnce,
    timezone,
    overlap,
    maxConcurrent,
    ...(timeout === undefined ? {} : { timeout }),
    keepAlive,
    maxSchedules,
    schedules: Object.freeze(schedules),
    modules: Object.freeze(modules),
    imports: Object.freeze(imports),
    ...(logger === undefined ? {} : { logger }),
    ...(input.onError === undefined ? {} : { onError: input.onError }),
    ...(input.wrapExecution === undefined ? {} : { wrapExecution: input.wrapExecution }),
    ...(lock === undefined ? {} : { lock }),
    shutdown: Object.freeze({ timeout: shutdownTimeout, abortRunning }),
  });
}

/** 在 `ScheduleModule.forRootAsync()` 调用期即刻校验异步配置的外层结构，尽早暴露接线错误。 */
export function normalizeScheduleModuleAsyncOptions<const D extends readonly ProviderDependency[]>(
  options: ScheduleModuleAsyncOptions<D>,
): NormalizedScheduleModuleAsyncOptions<D> {
  if (!isRecord(options)) {
    fail(ScheduleConfigurationError, "ScheduleModule.forRootAsync() requires an options object.");
  }
  const global =
    options.global === undefined
      ? false
      : assertBoolean(options.global, "global", ScheduleConfigurationError);
  if (typeof options.useFactory !== "function") {
    fail(ScheduleConfigurationError, "useFactory must be a function.");
  }
  if (options.imports !== undefined && !Array.isArray(options.imports)) {
    fail(ScheduleConfigurationError, "imports must be an array.");
  }
  const imports = (options.imports ?? []).map((entry, index) =>
    assertModuleInput(entry, `imports[${index}]`),
  );

  if (options.inject !== undefined && !Array.isArray(options.inject)) {
    fail(ScheduleConfigurationError, "inject must be an array.");
  }
  const inject = (options.inject ?? []).map((entry, index) => {
    if (!isTokenLike(entry) && !isOptionalDependency(entry)) {
      fail(
        ScheduleConfigurationError,
        `inject[${index}] must be a provider token or optional() dependency.`,
      );
    }
    return entry;
  });
  if (inject.length < options.useFactory.length) {
    fail(
      ScheduleConfigurationError,
      `useFactory expects ${options.useFactory.length} argument(s) but inject has ${inject.length}.`,
    );
  }

  return Object.freeze({
    global,
    imports: Object.freeze(imports),
    inject: Object.freeze(inject),
    useFactory: options.useFactory,
  });
}
