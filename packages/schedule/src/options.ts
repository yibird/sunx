import {
  readModuleDefinition,
  type AsyncModuleConfig,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type OptionalDependency,
  type ProviderDependency,
} from "@sunxjs/core";
import { nextCronAt, timezoneProblem } from "./cron.ts";
import { ScheduleConfigurationError, ScheduleDefinitionError, ScheduleError } from "./errors.ts";
import type {
  CommonScheduleOptions,
  NormalizedScheduleDefinition,
  OverlapPolicy,
  ScheduleExecutionWrapper,
  ScheduleFailureContext,
  ScheduleLock,
  ScheduleSource,
} from "./types.ts";

/** Bun / Node 32 位有符号定时器最大延迟上限（约 24.8 天），超过会被运行时钳制为 1ms。 */
export const MAX_TIMER_DELAY = 2_147_483_647;
/** 默认允许注册的最大调度条目数。 */
export const DEFAULT_MAX_SCHEDULES = 10_000;
/** 默认关闭排空等待上限（毫秒）。 */
export const DEFAULT_SHUTDOWN_TIMEOUT = 10_000;

/** 显式注册单个带调度装饰器的 Provider 条目。 */
export interface ScheduledProvider {
  /** 包含调度装饰器方法的 Provider Token。 */
  readonly provider: InjectionToken<object>;
  /**
   * 声明模块（支持 `defineModule` 对象或 `@Module` 类）。
   * 省略时从唯一的 class Provider 声明推断；工厂、`useValue`、alias 或多模块声明时必须显式提供。
   */
  readonly module?: ModuleInput;
}

/** `schedules` 数组支持的条目形态：直接传 Token 或完整配置对象。 */
export type ScheduledProviderInput = InjectionToken<object> | ScheduledProvider;

/** 调度器关闭排空配置。 */
export interface ScheduleShutdownOptions {
  /** 等待活动执行落定的最长时间（毫秒），默认 `10_000`。 */
  readonly timeout?: number;
  /** 关闭时是否向活动执行发送中止信号，默认 `true`。 */
  readonly abortRunning?: boolean;
}

/** `ScheduleModule.forRoot()` 模块配置选项。 */
export interface ScheduleModuleOptions {
  /** 是否在 `onApplicationReady` 阶段自动启动调度器，默认 `true`。 */
  readonly autoStart?: boolean;
  /**
   * 未指定 `schedules` 与 `modules` 时，是否自动扫描应用图中所有带调度装饰器的 class Provider，默认 `true`。
   * 设为 `false` 可关闭隐式全图扫描，仅启用显式注册或动态 `add()`。
   */
  readonly autoDiscover?: boolean;
  /**
   * 动态注册的 `once` 任务在进入终态且全部在途执行落定后是否立即自动移出注册表，默认 `false`。
   * 即使为 `false`，当注册表达到 `maxSchedules` 上限时也会按完成顺序自动淘汰最早的已完成动态 `once` 条目。
   */
  readonly autoRemoveCompletedOnce?: boolean;
  /** Cron 默认 IANA 时区，默认 `"UTC"`。 */
  readonly timezone?: string;
  /** 默认重叠处理策略，默认 `"skip"`。 */
  readonly overlap?: OverlapPolicy;
  /** `"allow"` 模式默认最大并发数，默认 `1`。 */
  readonly maxConcurrent?: number;
  /** 默认单次执行超时时间（毫秒）；省略表示不限制。 */
  readonly timeout?: number;
  /** 是否保持定时器与 Cron 句柄引用以阻止进程退出，默认 `true`；设为 `false` 会调用 `unref()`。 */
  readonly keepAlive?: boolean;
  /** 允许注册的最大调度条目数，默认 `10_000`。 */
  readonly maxSchedules?: number;
  /** 显式指定要注册的带调度装饰器 Provider 列表；提供后进入精确模式，不再全图自动发现。 */
  readonly schedules?: readonly ScheduledProviderInput[];
  /**
   * 要扫描的业务模块列表（支持 `defineModule` 对象或 `@Module` 类）：
   * 自动注册其中带 `@Cron` / `@Interval` / `@Once` 的 class Provider。
   * 模块必须已进入应用图（根模块导入或通过 `imports` 引入）；显式 `schedules` 优先。
   * 省略且未指定 `schedules` 且 `autoDiscover !== false` 时，默认扫描全应用图中的 class Provider。
   */
  readonly modules?: readonly ModuleInput[];
  /** 需要随调度模块一并引入应用图的附加模块列表。 */
  readonly imports?: readonly ModuleInput[];
  /** 可选自定义 Logger；省略时使用 Core 注入的 `LOGGER`。 */
  readonly logger?: Logger;
  /** 可选失败/超时旁路回调；调度器不会等待其返回 Promise，抛错亦被隔离。 */
  readonly onError?: (context: ScheduleFailureContext) => void | Promise<void>;
  /** 可选执行包装钩子，环绕每次调度执行以注入 `AsyncLocalStorage` 上下文或追踪 Span；钩子异常会被安全隔离。 */
  readonly wrapExecution?: ScheduleExecutionWrapper;
  /** 可选默认分布式锁实现，用于在多实例部署中协调单节点执行互斥。 */
  readonly lock?: ScheduleLock;
  /** 停机排空配置。 */
  readonly shutdown?: ScheduleShutdownOptions;
  /** 是否注册为受控全局模块，默认 `false`（仅 `ScheduleModule.forRoot()` 使用）。 */
  readonly global?: boolean;
}

/** `ScheduleModule.forRootAsync()` 异步配置；`imports` 同时参与工厂依赖和目标模块图。 */
export type ScheduleModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<ScheduleModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

/** `Scheduler.remove()` 操作选项。 */
export interface RemoveScheduleOptions {
  /** 是否向该调度当前活动中的执行发送中止信号，默认 `false`。 */
  readonly abortRunning?: boolean;
}

/** `Scheduler.pause()` 操作选项。 */
export interface PauseScheduleOptions {
  /** 是否向该调度当前活动中的执行发送中止信号，默认 `false`。 */
  readonly abortRunning?: boolean;
}

/** `Scheduler.stop()` 操作选项，未提供字段回退到模块级 `shutdown` 配置。 */
export interface StopOptions {
  /** 等待活动执行落定的最长时间（毫秒），默认取模块 `shutdown.timeout`。 */
  readonly timeout?: number;
  /** 是否向活动执行发送中止信号，默认取模块 `shutdown.abortRunning`。 */
  readonly abortRunning?: boolean;
}

/** 规范化并冻结后的调度模块配置。 */
export interface NormalizedScheduleModuleOptions {
  readonly autoStart: boolean;
  readonly autoDiscover?: boolean;
  readonly explicitDiscovery?: boolean;
  readonly autoRemoveCompletedOnce?: boolean;
  readonly timezone: string;
  readonly overlap: OverlapPolicy;
  readonly maxConcurrent: number;
  readonly timeout?: number;
  readonly keepAlive: boolean;
  readonly maxSchedules: number;
  readonly schedules: readonly ScheduledProvider[];
  readonly modules: readonly ModuleInput[];
  readonly imports: readonly ModuleInput[];
  readonly logger?: Logger;
  readonly onError?: (context: ScheduleFailureContext) => void | Promise<void>;
  readonly wrapExecution?: ScheduleExecutionWrapper;
  readonly lock?: ScheduleLock;
  readonly shutdown: {
    readonly timeout: number;
    readonly abortRunning: boolean;
  };
}

/** 规范化后的 `forRootAsync` 静态配置。 */
export interface NormalizedScheduleModuleAsyncOptions<D extends readonly ProviderDependency[]> {
  readonly global: boolean;
  readonly imports: readonly ModuleInput[];
  readonly inject: readonly ProviderDependency[];
  readonly useFactory: ScheduleModuleAsyncOptions<D>["useFactory"];
}

type ErrorClass = new (message: string, options?: ErrorOptions) => ScheduleError;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToken(value: unknown): value is InjectionToken<unknown> {
  return typeof value === "function" || typeof value === "string" || typeof value === "symbol";
}

function isOptionalDependency(value: unknown): value is OptionalDependency {
  return isRecord(value) && value.optional === true && isToken(value.token);
}

function fail(ErrorType: ErrorClass, message: string, options?: ErrorOptions): never {
  throw new ErrorType(message, options);
}

/** 校验模块引用为合法的 `defineModule` 定义对象或被 `@Module` 装饰的类。 */
function assertModuleInput(value: unknown, label: string): ModuleInput {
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
function assertLogger(value: unknown): Logger {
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

function assertInteger(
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

function assertBoolean(value: unknown, label: string, ErrorType: ErrorClass): boolean {
  if (typeof value !== "boolean") fail(ErrorType, `${label} must be a boolean.`);
  return value;
}

function assertOverlap(value: unknown, label: string, ErrorType: ErrorClass): OverlapPolicy {
  if (value !== "skip" && value !== "allow") {
    fail(ErrorType, `${label} must be "skip" or "allow".`);
  }
  return value;
}

function assertTimeout(value: unknown, label: string, ErrorType: ErrorClass): number {
  return assertInteger(value, 1, MAX_TIMER_DELAY, label, ErrorType);
}

function assertLock(value: unknown, label: string, ErrorType: ErrorClass): ScheduleLock {
  if (!isRecord(value) || typeof value.acquire !== "function") {
    fail(ErrorType, `${label} must be an object implementing acquire().`);
  }
  return value as unknown as ScheduleLock;
}

function assertDescription(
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
    if (isToken(entry)) return Object.freeze({ provider: entry as InjectionToken<object> });
    if (!isRecord(entry) || !isToken(entry.provider)) {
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
    if (!isToken(entry) && !isOptionalDependency(entry)) {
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
