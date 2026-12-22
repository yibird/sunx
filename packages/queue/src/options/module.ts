import { isNonArrayObject, isRecord, isTokenLike } from "@sunxjs/core/internal";
import type { InjectionToken, ModuleInput } from "@sunxjs/core";
import { MAX_BACKOFF_DELAY_MS, normalizeBackoffOptions } from "../backoff.ts";
import { systemQueueClock, type QueueDriver } from "../contracts.ts";
import { QueueConfigurationError } from "../errors.ts";
import { jsonQueueSerializer } from "../serializer.ts";
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_SHUTDOWN_TIMEOUT,
  DEFAULT_BACKOFF,
  EMPTY_IMPORTS,
  EMPTY_OBSERVERS,
  EMPTY_INTERCEPTORS,
} from "./defaults.ts";
import type {
  ProcessorProviderEntry,
  StopQueueOptions,
  QueueModuleOptions,
  NormalizedQueueModuleOptions,
} from "./types.ts";
import { isModuleInput, assertInteger, assertBoolean } from "./validation.ts";

/** 校验并归一化 `QueueModule.forRoot()` / `createQueueManager()` 选项。 */
export function normalizeQueueModuleOptions(
  options: QueueModuleOptions = {},
): NormalizedQueueModuleOptions {
  if (!isNonArrayObject(options)) {
    throw new QueueConfigurationError("Queue module options must be an object.");
  }

  if (options.driver !== undefined) {
    const d = options.driver as Partial<QueueDriver>;
    if (
      !isNonArrayObject(d) ||
      typeof d.name !== "string" ||
      d.name.trim() === "" ||
      !isNonArrayObject(d.capabilities) ||
      typeof d.enqueue !== "function" ||
      typeof d.consume !== "function"
    ) {
      throw new QueueConfigurationError(
        "driver must implement QueueDriver (name, capabilities, enqueue, consume).",
      );
    }
  }

  const ownsDriverOpt =
    options.ownsDriver === undefined
      ? undefined
      : assertBoolean(options.ownsDriver, "ownsDriver", QueueConfigurationError);
  const closeDriverOpt =
    options.closeDriver === undefined
      ? undefined
      : assertBoolean(options.closeDriver, "closeDriver", QueueConfigurationError);
  const ownsDriver = ownsDriverOpt ?? closeDriverOpt ?? false;
  const closeDriver = ownsDriver;

  const serializer = options.serializer ?? jsonQueueSerializer;
  if (
    !isNonArrayObject(serializer) ||
    typeof serializer.serialize !== "function" ||
    typeof serializer.deserialize !== "function"
  ) {
    throw new QueueConfigurationError("serializer must implement serialize() and deserialize().");
  }

  const mode = options.mode ?? "all";
  if (mode !== "all" && mode !== "producer") {
    throw new QueueConfigurationError('mode must be "all" or "producer".');
  }

  const autoStart =
    options.autoStart === undefined
      ? true
      : assertBoolean(options.autoStart, "autoStart", QueueConfigurationError);

  const rawDefaults = options.defaults;
  if (rawDefaults !== undefined && !isNonArrayObject(rawDefaults)) {
    throw new QueueConfigurationError("defaults must be an object.");
  }
  const concurrency =
    rawDefaults?.concurrency === undefined
      ? DEFAULT_CONCURRENCY
      : assertInteger(rawDefaults.concurrency, 1, Number.MAX_SAFE_INTEGER, "defaults.concurrency");
  const maxAttempts =
    rawDefaults?.maxAttempts === undefined
      ? DEFAULT_MAX_ATTEMPTS
      : assertInteger(rawDefaults.maxAttempts, 1, Number.MAX_SAFE_INTEGER, "defaults.maxAttempts");
  const backoff =
    rawDefaults?.backoff === undefined
      ? DEFAULT_BACKOFF
      : normalizeBackoffOptions(rawDefaults.backoff, "defaults.backoff", QueueConfigurationError);
  const timeout =
    rawDefaults?.timeout === undefined
      ? undefined
      : assertInteger(rawDefaults.timeout, 1, MAX_BACKOFF_DELAY_MS, "defaults.timeout");

  let processors: readonly ProcessorProviderEntry[] | undefined;
  if (options.processors !== undefined) {
    if (!Array.isArray(options.processors)) {
      throw new QueueConfigurationError("processors must be an array.");
    }
    processors = Object.freeze(
      options.processors.map((entry, index) => {
        if (isTokenLike(entry)) {
          return Object.freeze({ provider: entry as InjectionToken<object> });
        }
        if (!isRecord(entry) || !isTokenLike(entry.provider)) {
          throw new QueueConfigurationError(
            `processors[${index}] must be a provider token or { provider, module? }.`,
          );
        }
        if (entry.module !== undefined && !isModuleInput(entry.module)) {
          throw new QueueConfigurationError(
            `processors[${index}].module must be a module definition or @Module class.`,
          );
        }
        return Object.freeze({
          provider: entry.provider as InjectionToken<object>,
          ...(entry.module === undefined ? {} : { module: entry.module }),
        });
      }),
    );
  }

  let modules: readonly ModuleInput[] | undefined;
  if (options.modules !== undefined) {
    if (!Array.isArray(options.modules)) {
      throw new QueueConfigurationError("modules must be an array.");
    }
    modules = Object.freeze(
      options.modules.map((entry, index) => {
        if (!isModuleInput(entry)) {
          throw new QueueConfigurationError(
            `modules[${index}] must be a module definition or @Module class.`,
          );
        }
        return entry;
      }),
    );
  }

  if (options.imports !== undefined && !Array.isArray(options.imports)) {
    throw new QueueConfigurationError("imports must be an array.");
  }
  const imports =
    options.imports === undefined || options.imports.length === 0
      ? EMPTY_IMPORTS
      : Object.freeze(
          options.imports.map((entry, index) => {
            if (!isModuleInput(entry)) {
              throw new QueueConfigurationError(
                `imports[${index}] must be a module definition or @Module class.`,
              );
            }
            return entry;
          }),
        );

  if (options.observers !== undefined && !Array.isArray(options.observers)) {
    throw new QueueConfigurationError("observers must be an array.");
  }
  const observers =
    options.observers === undefined || options.observers.length === 0
      ? EMPTY_OBSERVERS
      : Object.freeze(
          options.observers.map((observer, index) => {
            if (!isNonArrayObject(observer) || typeof observer.record !== "function") {
              throw new QueueConfigurationError(
                `observers[${index}] must implement record(observation).`,
              );
            }
            return observer;
          }),
        );

  if (options.interceptors !== undefined && !Array.isArray(options.interceptors)) {
    throw new QueueConfigurationError("interceptors must be an array.");
  }
  const interceptors =
    options.interceptors === undefined || options.interceptors.length === 0
      ? EMPTY_INTERCEPTORS
      : Object.freeze(
          options.interceptors.map((interceptor, index) => {
            if (
              !isNonArrayObject(interceptor) ||
              (interceptor.onEnqueue !== undefined &&
                typeof interceptor.onEnqueue !== "function") ||
              (interceptor.wrapExecution !== undefined &&
                typeof interceptor.wrapExecution !== "function")
            ) {
              throw new QueueConfigurationError(
                `interceptors[${index}] must be an object with optional onEnqueue() and/or wrapExecution() functions.`,
              );
            }
            return interceptor;
          }),
        );

  const rawShutdown = options.shutdown;
  if (rawShutdown !== undefined && !isNonArrayObject(rawShutdown)) {
    throw new QueueConfigurationError("shutdown must be an object.");
  }
  const shutdownTimeout =
    rawShutdown?.timeout === undefined
      ? DEFAULT_SHUTDOWN_TIMEOUT
      : assertInteger(rawShutdown.timeout, 1, MAX_BACKOFF_DELAY_MS, "shutdown.timeout");
  const abortRunning =
    rawShutdown?.abortRunning === undefined
      ? true
      : assertBoolean(rawShutdown.abortRunning, "shutdown.abortRunning");

  const clock = options.clock ?? systemQueueClock;
  if (
    !isNonArrayObject(clock) ||
    typeof clock.now !== "function" ||
    typeof clock.monotonicNow !== "function" ||
    typeof clock.setTimeout !== "function" ||
    typeof clock.clearTimeout !== "function"
  ) {
    throw new QueueConfigurationError("clock must implement QueueClock.");
  }

  return Object.freeze({
    ...(options.driver === undefined ? {} : { driver: options.driver }),
    ownsDriver,
    closeDriver,
    serializer,
    mode,
    autoStart,
    defaults: Object.freeze({
      concurrency,
      maxAttempts,
      backoff,
      ...(timeout === undefined ? {} : { timeout }),
    }),
    ...(processors === undefined ? {} : { processors }),
    ...(modules === undefined ? {} : { modules }),
    imports,
    observers,
    interceptors,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    shutdown: Object.freeze({ timeout: shutdownTimeout, abortRunning }),
    clock,
  });
}

/** 校验并归一化 `stop(options?)` 参数。 */
export function normalizeStopQueueOptions(
  options: StopQueueOptions | undefined,
  defaults: NormalizedQueueModuleOptions["shutdown"],
): { readonly timeout: number; readonly abortRunning: boolean } {
  if (options === undefined) return defaults;
  if (!isRecord(options)) {
    throw new QueueConfigurationError("stop options must be an object.");
  }
  const timeout =
    options.timeout === undefined
      ? defaults.timeout
      : assertInteger(options.timeout, 1, MAX_BACKOFF_DELAY_MS, "stop.timeout");
  const abortRunning =
    options.abortRunning === undefined
      ? defaults.abortRunning
      : assertBoolean(options.abortRunning, "stop.abortRunning");
  return { timeout, abortRunning };
}
