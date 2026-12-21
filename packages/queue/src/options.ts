import type {
  AsyncModuleConfig,
  InjectionToken,
  Logger,
  ModuleInput,
  ProviderDependency,
} from "@sunxjs/core";
import { MAX_BACKOFF_DELAY_MS, normalizeBackoffOptions } from "./backoff.ts";
import {
  systemQueueClock,
  type EnqueueOptions,
  type ListDeadLettersOptions,
  type QueueBackoffOptions,
  type QueueClock,
  type QueueDriver,
  type QueueInterceptor,
  type QueueObserver,
  type QueueSerializer,
} from "./contracts.ts";
import { QueueConfigurationError, QueueDefinitionError, QueueError } from "./errors.ts";
import { jsonQueueSerializer } from "./serializer.ts";

/** 默认任务并发度。 */
export const DEFAULT_CONCURRENCY = 1;
/** 默认最大尝试次数（仅执行 1 次，不自动重试）。 */
export const DEFAULT_MAX_ATTEMPTS = 1;
/** 默认关闭排空等待超时（毫秒）。 */
export const DEFAULT_SHUTDOWN_TIMEOUT = 10_000;
/** 默认固定退避（0ms 立即重试）。 */
export const DEFAULT_BACKOFF: QueueBackoffOptions = Object.freeze({
  type: "fixed",
  delayMs: 0,
});
/** 共享冻结空 Headers，避免高频无头入队与消费时重复分配。 */
export const EMPTY_HEADERS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_PROCESSOR_OPTIONS: ProcessorOptions = Object.freeze({});
const DEFAULT_NORMALIZED_ENQUEUE_OPTIONS = Object.freeze({
  delayMs: 0,
  headers: EMPTY_HEADERS,
});
const EMPTY_IMPORTS: readonly ModuleInput[] = Object.freeze([]);
const EMPTY_OBSERVERS: readonly QueueObserver[] = Object.freeze([]);
const EMPTY_INTERCEPTORS: readonly QueueInterceptor[] = Object.freeze([]);

/** 队列运行模式：`"all"` 同时允许生产与消费；`"producer"` 仅允许入队/查询，不启动任何 Worker。 */
export type QueueMode = "all" | "producer";

/** `QueueManager` 生命周期状态。 */
export type QueueManagerState = "idle" | "running" | "stopping" | "stopped";

/** 显式注册 `@Processor` 提供者条目。 */
export interface ProcessorProviderEntry {
  /** 提供者 Token（通常是带 `@Processor` 装饰器的类）。 */
  readonly provider: InjectionToken<object>;
  /** 声明模块；省略时从应用图中唯一的 class Provider 推断。 */
  readonly module?: ModuleInput;
}

/** 允许直接传 Token 或完整 `{ provider, module }` 描述。 */
export type ProcessorProviderInput = InjectionToken<object> | ProcessorProviderEntry;

/** 队列与 Worker 的默认执行策略。 */
export interface QueueDefaultsOptions {
  /** 默认并发消费数（>= 1 整数），默认 1。 */
  readonly concurrency?: number;
  /** 默认最大尝试次数（>= 1 整数），默认 1。 */
  readonly maxAttempts?: number;
  /** 默认失败退避策略，默认 `{ type: "fixed", delayMs: 0 }`。 */
  readonly backoff?: QueueBackoffOptions;
  /** 默认单次任务执行超时毫秒数（可选，不设表示无超时）。 */
  readonly timeout?: number;
}

/** 优雅停机排空选项。 */
export interface QueueShutdownOptions {
  /** 等待在途任务排空的最长毫秒数，默认 10,000。 */
  readonly timeout?: number;
  /** 停机时是否向在途任务触发 `AbortSignal`，默认 `true`。 */
  readonly abortRunning?: boolean;
}

/** 传给 `QueueManager.stop()` 的单次覆盖选项。 */
export interface StopQueueOptions {
  readonly timeout?: number;
  readonly abortRunning?: boolean;
}

/** 传给 `@Processor(queueName, options?)` 的类级默认 Worker 参数。 */
export interface ProcessorOptions {
  readonly concurrency?: number;
  readonly timeout?: number;
  readonly maxAttempts?: number;
  readonly backoff?: QueueBackoffOptions;
}

/** 传给 `QueueManager.registerWorker(queueName, handler, options?)` 的函数式 Worker 配置。 */
export interface WorkerOptions extends ProcessorOptions {
  /** 绑定的任务名；省略或 `"*"` 表示该队列的默认/兜底处理器。 */
  readonly jobName?: string;
  /** 可选业务模块，用于在 Core 容器中为每个任务创建对应模块可见性的 `ScopeContext("job")`。 */
  readonly module?: ModuleInput;
}

/** `QueueModule.forRoot()` / `createQueueManager()` 完整配置。 */
export interface QueueModuleOptions {
  /** 底层队列驱动；省略时自动创建并托管一个 `MemoryQueueDriver`。 */
  readonly driver?: QueueDriver;
  /**
   * 停机时是否由 `QueueManager` 负责关闭外部传入的 `driver`。
   * 默认 `false`（外部驱动由调用方管理所有权；未传 `driver` 时内部创建的默认驱动始终会被关闭）。
   * 与 `closeDriver` 等价；同时指定时 `ownsDriver` 优先。
   */
  readonly ownsDriver?: boolean;
  /**
   * `ownsDriver` 的兼容别名；停机时是否关闭外部传入的 `driver`。
   * 默认 `false`（外部驱动由调用方管理所有权；未传 `driver` 时内部创建的默认驱动始终会被关闭）。
   */
  readonly closeDriver?: boolean;
  /** 负载序列化器，默认 `JsonQueueSerializer`。 */
  readonly serializer?: QueueSerializer;
  /** 运行模式：`"all"`（默认）或 `"producer"`（纯生产端，不启动消费者）。 */
  readonly mode?: QueueMode;
  /** 是否在 `onApplicationReady` 自动启动消费者，默认 `true`。 */
  readonly autoStart?: boolean;
  /** 全局默认并发、重试、退避与超时参数。 */
  readonly defaults?: QueueDefaultsOptions;
  /** 精确注册的 `@Processor` 提供者列表；提供时只加载列出的处理器（与 `modules` 可并存）。 */
  readonly processors?: readonly ProcessorProviderInput[];
  /** 限定扫描的业务模块列表（支持 `defineModule`、`@Module` 类与动态模块）。 */
  readonly modules?: readonly ModuleInput[];
  /** 需要同时纳入模块图的依赖模块。 */
  readonly imports?: readonly ModuleInput[];
  /** 可观测性钩子列表（同步与异步异常均会被管理器隔离）。 */
  readonly observers?: readonly QueueObserver[];
  /** 全局入队/消费拦截器列表（如分布式链路追踪头注入与日志上下文恢复）。 */
  readonly interceptors?: readonly QueueInterceptor[];
  /** 可选 Logger 覆盖；默认使用 Core 注入的 `LOGGER`。 */
  readonly logger?: Logger;
  /** 优雅停机排空配置。 */
  readonly shutdown?: QueueShutdownOptions;
  /** 可注入时钟，主要用于确定性单元测试。 */
  readonly clock?: QueueClock;
  /** 是否注册为受控全局模块，默认 `false`（仅 `QueueModule.forRoot()` 使用）。 */
  readonly global?: boolean;
}

/** `QueueModule.forRootAsync()` 配置类型。 */
export type QueueModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<QueueModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

/** 归一化后的队列模块内部配置。 */
export interface NormalizedQueueModuleOptions {
  readonly driver?: QueueDriver;
  readonly ownsDriver: boolean;
  readonly closeDriver: boolean;
  readonly serializer: QueueSerializer;
  readonly mode: QueueMode;
  readonly autoStart: boolean;
  readonly defaults: {
    readonly concurrency: number;
    readonly maxAttempts: number;
    readonly backoff: QueueBackoffOptions;
    readonly timeout?: number;
  };
  readonly processors?: readonly ProcessorProviderEntry[];
  readonly modules?: readonly ModuleInput[];
  readonly imports: readonly ModuleInput[];
  readonly observers: readonly QueueObserver[];
  readonly interceptors: readonly QueueInterceptor[];
  readonly logger?: Logger;
  readonly shutdown: {
    readonly timeout: number;
    readonly abortRunning: boolean;
  };
  readonly clock: QueueClock;
}

type ErrorClass = new (message: string, options?: ErrorOptions) => QueueError;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 仅做运行时对象形态校验，不破坏已具名接口的静态类型收窄。 */
export function isObjectLike(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToken(value: unknown): value is InjectionToken<unknown> {
  return typeof value === "function" || typeof value === "string" || typeof value === "symbol";
}

function isModuleInput(value: unknown): value is ModuleInput {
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

/** 校验并复制字符串 Headers。 */
export function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  label = "headers",
): Readonly<Record<string, string>> {
  if (headers === undefined) return EMPTY_HEADERS;
  if (!isRecord(headers)) {
    throw new QueueDefinitionError(
      `${label} must be a plain object mapping string keys to string values.`,
    );
  }
  const entries = Object.entries(headers);
  if (entries.length === 0) return EMPTY_HEADERS;
  const copy: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (typeof value !== "string") {
      throw new QueueDefinitionError(`${label}["${key}"] must be a string.`);
    }
    copy[key] = value;
  }
  return Object.freeze(copy);
}

/** 校验处理器/Worker 可选参数（`@Processor`、`registerWorker` 共用）。 */
export function normalizeProcessorOptions(
  options: ProcessorOptions | undefined,
  label: string,
  ErrorType: ErrorClass = QueueDefinitionError,
): ProcessorOptions {
  if (options === undefined) return EMPTY_PROCESSOR_OPTIONS;
  if (!isObjectLike(options)) {
    throw new ErrorType(`${label}: options must be an object.`);
  }
  const concurrency =
    options.concurrency === undefined
      ? undefined
      : assertInteger(
          options.concurrency,
          1,
          Number.MAX_SAFE_INTEGER,
          `${label}: concurrency`,
          ErrorType,
        );
  const timeout =
    options.timeout === undefined
      ? undefined
      : assertInteger(options.timeout, 1, MAX_BACKOFF_DELAY_MS, `${label}: timeout`, ErrorType);
  const maxAttempts =
    options.maxAttempts === undefined
      ? undefined
      : assertInteger(
          options.maxAttempts,
          1,
          Number.MAX_SAFE_INTEGER,
          `${label}: maxAttempts`,
          ErrorType,
        );
  const backoff =
    options.backoff === undefined
      ? undefined
      : normalizeBackoffOptions(options.backoff, `${label}: backoff`, ErrorType);

  return Object.freeze({
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(backoff === undefined ? {} : { backoff }),
  });
}

/** 校验并归一化单次入队选项。 */
export function normalizeEnqueueOptions(options: EnqueueOptions | undefined): {
  readonly jobId?: string;
  readonly delayMs: number;
  readonly priority?: number;
  readonly maxAttempts?: number;
  readonly backoff?: QueueBackoffOptions;
  readonly timeout?: number;
  readonly deduplicationTtlMs?: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
} {
  if (options === undefined) {
    return DEFAULT_NORMALIZED_ENQUEUE_OPTIONS;
  }
  if (!isObjectLike(options)) {
    throw new QueueDefinitionError("Enqueue options must be an object.");
  }
  const jobId =
    options.jobId === undefined ? undefined : assertJobId(options.jobId, "options.jobId");
  const delayMs =
    options.delayMs === undefined
      ? 0
      : assertInteger(
          options.delayMs,
          0,
          MAX_BACKOFF_DELAY_MS,
          "options.delayMs",
          QueueDefinitionError,
        );
  const priority =
    options.priority === undefined
      ? undefined
      : assertInteger(
          options.priority,
          0,
          Number.MAX_SAFE_INTEGER,
          "options.priority",
          QueueDefinitionError,
        );
  const maxAttempts =
    options.maxAttempts === undefined
      ? undefined
      : assertInteger(
          options.maxAttempts,
          1,
          Number.MAX_SAFE_INTEGER,
          "options.maxAttempts",
          QueueDefinitionError,
        );
  const backoff =
    options.backoff === undefined
      ? undefined
      : normalizeBackoffOptions(options.backoff, "options.backoff", QueueDefinitionError);
  const timeout =
    options.timeout === undefined
      ? undefined
      : assertInteger(
          options.timeout,
          1,
          MAX_BACKOFF_DELAY_MS,
          "options.timeout",
          QueueDefinitionError,
        );
  const deduplicationTtlMs =
    options.deduplicationTtlMs === undefined
      ? undefined
      : assertInteger(
          options.deduplicationTtlMs,
          1,
          MAX_BACKOFF_DELAY_MS,
          "options.deduplicationTtlMs",
          QueueDefinitionError,
        );
  const headers = normalizeHeaders(options.headers, "options.headers");
  if (options.driverOptions !== undefined && !isRecord(options.driverOptions)) {
    throw new QueueDefinitionError("options.driverOptions must be a plain object.");
  }

  return Object.freeze({
    ...(jobId === undefined ? {} : { jobId }),
    delayMs,
    ...(priority === undefined ? {} : { priority }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(backoff === undefined ? {} : { backoff }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(deduplicationTtlMs === undefined ? {} : { deduplicationTtlMs }),
    headers,
    ...(options.driverOptions === undefined
      ? {}
      : { driverOptions: Object.freeze({ ...options.driverOptions }) }),
  });
}

/** 校验并归一化死信分页查询参数。 */
export function normalizeListDeadLettersOptions(options: ListDeadLettersOptions | undefined): {
  readonly limit: number;
  readonly offset: number;
} {
  if (options === undefined) return { limit: 100, offset: 0 };
  if (!isRecord(options)) {
    throw new QueueDefinitionError("listDeadLetters options must be an object.");
  }
  const limit =
    options.limit === undefined
      ? 100
      : assertInteger(options.limit, 1, 10_000, "options.limit", QueueDefinitionError);
  const offset =
    options.offset === undefined
      ? 0
      : assertInteger(
          options.offset,
          0,
          Number.MAX_SAFE_INTEGER,
          "options.offset",
          QueueDefinitionError,
        );
  return { limit, offset };
}

/** 校验并归一化 `QueueModule.forRoot()` / `createQueueManager()` 选项。 */
export function normalizeQueueModuleOptions(
  options: QueueModuleOptions = {},
): NormalizedQueueModuleOptions {
  if (!isObjectLike(options)) {
    throw new QueueConfigurationError("Queue module options must be an object.");
  }

  if (options.driver !== undefined) {
    const d = options.driver as Partial<QueueDriver>;
    if (
      !isObjectLike(d) ||
      typeof d.name !== "string" ||
      d.name.trim() === "" ||
      !isObjectLike(d.capabilities) ||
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
    !isObjectLike(serializer) ||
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
  if (rawDefaults !== undefined && !isObjectLike(rawDefaults)) {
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
        if (isToken(entry)) {
          return Object.freeze({ provider: entry as InjectionToken<object> });
        }
        if (!isRecord(entry) || !isToken(entry.provider)) {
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
            if (!isObjectLike(observer) || typeof observer.record !== "function") {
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
              !isObjectLike(interceptor) ||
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
  if (rawShutdown !== undefined && !isObjectLike(rawShutdown)) {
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
    !isObjectLike(clock) ||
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
