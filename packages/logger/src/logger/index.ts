import type { LogContext, LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError, LoggerTransportError } from "../errors.ts";
import { jsonFormat } from "../formats/json.ts";
import { defaultTimestamp, hasOwnKeys } from "../internal.ts";
import {
  assertLogLevel,
  isLevelEnabled,
  LOG_LEVEL_WEIGHTS,
  type ActiveLogLevel,
} from "../levels.ts";
import { createSanitizer } from "../sanitize/index.ts";
import { serializeError } from "../serializers.ts";
import { ConsoleTransport } from "../transports/console.ts";
import type {
  LogSerializer,
  LogTransport,
  StructuredLogger,
  StructuredLoggerOptions,
} from "../types.ts";
import {
  STRUCTURED_LOGGER_BRAND,
  HAS_CONTEXT_PROVIDERS_BRAND,
  REBIND_METHODS,
  noop,
  type Rebindable,
  type RootLoggerState,
  rebindAll,
  registerRebindable,
  reportInternalError,
} from "./state.ts";
import { copyAndPreSanitizeInto, copyContextInto, evaluateProviders } from "./context.ts";
import { createLoggerRuntime } from "./runtime.ts";
import { createLogMethods } from "./methods.ts";
import { createTemplateCompiler } from "./template/compiler.ts";
import { isFunc, isObject, isString } from "@sunxjs/core/internal";

/** 判断一个对象是否为本包创建的 `StructuredLogger`。 */
export function isStructuredLogger(value: unknown): value is StructuredLogger {
  return isObject(value) && (value as Record<symbol, unknown>)[STRUCTURED_LOGGER_BRAND] === true;
}

/**
 * 创建面向生产环境的结构化 Logger：
 * - 完全兼容 `@sunxjs/core` `Logger` 契约，可直接传入 `createApp(..., { logger })` / `HttpFactory.create(..., { logger })`；
 * - 支持扁平 JSON（保护保留字段防覆盖）、Pretty 彩色输出、敏感字段脱敏、自定义过滤器与序列化器；
 * - 内置 `AsyncLocalStorage` 异步上下文与动态 `contextProviders`（可 3 行对接 OpenTelemetry）。
 */
export function createStructuredLogger(options: StructuredLoggerOptions = {}): StructuredLogger {
  const initialLevel = assertLogLevel(options.level ?? "info", "level");

  const packageLevels = new Map<string, LogLevel>();
  if (options.packageLevels) {
    for (const [pkg, pkgLevel] of Object.entries(options.packageLevels)) {
      if (pkg.trim().length === 0) {
        throw new LoggerConfigurationError("packageLevels keys must be non-empty strings.");
      }
      packageLevels.set(pkg, assertLogLevel(pkgLevel, `packageLevels.${pkg}`));
    }
  }

  const defaultFormat = options.format ?? jsonFormat();
  const transports: readonly LogTransport[] =
    options.transports === undefined ? [new ConsoleTransport()] : [...options.transports];

  // 预计算所有传输器中的最低可接收权重，便于 Stage 1 在无任何端会消费该级别时零分配短路。
  let minTransportWeight: number = LOG_LEVEL_WEIGHTS.silent;
  for (const transport of transports) {
    if (transport.level !== undefined) {
      const validated = assertLogLevel(
        transport.level,
        `transport(${transport.name ?? "unnamed"}).level`,
      );
      const weight = LOG_LEVEL_WEIGHTS[validated];
      if (weight < minTransportWeight) minTransportWeight = weight;
    } else {
      minTransportWeight = 0;
    }
  }

  const serializers = new Map<string, LogSerializer>();
  if (options.serializers) {
    for (const [key, fn] of Object.entries(options.serializers)) {
      serializers.set(key, fn);
    }
  }
  const errorSerializer = serializers.get("error") ?? serializeError;
  const sanitizer = createSanitizer(options.mask, options.sanitize);
  const base: Record<string, unknown> = {};
  const baseCleanKeys = new Set<string>();
  copyAndPreSanitizeInto(base, options.base, { sanitizer, serializers }, baseCleanKeys);
  const hasBase = hasOwnKeys(base);

  const state: RootLoggerState = {
    level: initialLevel,
    version: 0,
    instances: new Set(),
    addsSincePrune: 0,
    pruneIter: undefined,
    packageLevels,
    base,
    hasBase,
    defaultFormat,
    transports,
    minTransportWeight,
    contextProviders: options.contextProviders ? [...options.contextProviders] : [],
    useAsyncContext: options.useAsyncContext ?? true,
    serializers,
    errorSerializer,
    filters: options.filters ? [...options.filters] : [],
    sanitizer,
    timestamp: options.timestamp ?? defaultTimestamp,
    onError: options.onError,
    closed: false,
    closing: undefined,
  };

  return buildLoggerInstance(state, base, undefined, baseCleanKeys);
}

function buildLoggerInstance(
  state: RootLoggerState,
  staticContext: Readonly<Record<string, unknown>>,
  childContext: Readonly<Record<string, unknown>> | undefined,
  staticCleanKeys: ReadonlySet<string>,
): StructuredLogger {
  const runtime = createLoggerRuntime(state, staticContext, childContext, staticCleanKeys);
  const methods = createLogMethods(runtime);
  const compileTemplate = createTemplateCompiler(runtime, methods.emit, (fields) =>
    instance.child(fields),
  );
  const { levels, thresholdFor, syncLevelCache } = runtime;
  const { directRawTransport, directTransportMinWeight } = runtime.output;
  const {
    gatedDebug,
    gatedInfo,
    gatedWarn,
    gatedError,
    fastDirectDebug,
    fastDirectInfo,
    fastDirectWarn,
    fastDirectError,
  } = methods;
  const close = async (): Promise<void> => {
    if (state.closing) return state.closing;
    state.closed = true;
    state.version++;
    rebindAll(state);
    state.instances.clear();
    state.pruneIter = undefined;
    state.addsSincePrune = 0;

    const runClose = (async () => {
      const errors: unknown[] = [];
      for (let i = 0; i < state.transports.length; i++) {
        const transport = state.transports[i]!;
        try {
          if (isFunc(transport.close)) {
            await transport.close();
          } else if (isFunc(transport.flush)) {
            await transport.flush();
          }
        } catch (cause) {
          const wrapped =
            cause instanceof LoggerTransportError
              ? cause
              : new LoggerTransportError(`Failed to close transport "${transport.name ?? i}".`, {
                  transport: transport.name ?? String(i),
                  cause,
                });
          reportInternalError(state, wrapped, `transport.${transport.name ?? i}.close`);
          errors.push(wrapped);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "Errors while closing logger transports.");
      }
    })();

    state.closing = runClose;
    return runClose;
  };

  const instance: StructuredLogger = {
    get level(): LogLevel {
      return thresholdFor();
    },

    get closed(): boolean {
      return state.closed;
    },

    debug: gatedDebug,
    info: gatedInfo,
    warn: gatedWarn,
    error: gatedError,

    child(context: LogContext): StructuredLogger {
      const nextStatic: Record<string, unknown> = {};
      const nextCleanKeys = new Set<string>(staticCleanKeys);
      copyContextInto(nextStatic, staticContext);
      copyAndPreSanitizeInto(nextStatic, context, state, nextCleanKeys);
      let nextChild: Record<string, unknown>;
      if (state.hasBase) {
        nextChild = {};
        copyContextInto(nextChild, childContext);
        copyContextInto(nextChild, context);
      } else {
        nextChild = nextStatic;
      }
      return buildLoggerInstance(state, nextStatic, nextChild, nextCleanKeys);
    },

    template: compileTemplate as StructuredLogger["template"],

    setLevel(level: LogLevel): void {
      state.level = assertLogLevel(level, "level");
      state.version++;
      rebindAll(state);
    },

    setPackageLevel(packageName: string, level: LogLevel | undefined): void {
      if (!isString(packageName) || packageName.trim().length === 0) {
        throw new LoggerConfigurationError("packageName must be a non-empty string.");
      }
      if (level === undefined) {
        state.packageLevels.delete(packageName);
      } else {
        state.packageLevels.set(packageName, assertLogLevel(level, `packageLevels.${packageName}`));
      }
      state.version++;
      rebindAll(state);
    },

    isLevelEnabled(level: ActiveLogLevel, packageName?: string): boolean {
      if (state.closed) return false;
      if (state.transports.length === 0 || LOG_LEVEL_WEIGHTS[level] < state.minTransportWeight) {
        return false;
      }
      return isLevelEnabled(level, thresholdFor(packageName));
    },

    readProviderContext(): LogContext | undefined {
      return evaluateProviders(state);
    },

    async flush(): Promise<void> {
      const errors: unknown[] = [];
      for (let i = 0; i < state.transports.length; i++) {
        const transport = state.transports[i]!;
        if (!isFunc(transport.flush)) continue;
        try {
          await transport.flush();
        } catch (cause) {
          const wrapped =
            cause instanceof LoggerTransportError
              ? cause
              : new LoggerTransportError(`Failed to flush transport "${transport.name ?? i}".`, {
                  transport: transport.name ?? String(i),
                  cause,
                });
          reportInternalError(state, wrapped, `transport.${transport.name ?? i}.flush`);
          errors.push(wrapped);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "Errors while flushing logger transports.");
      }
    },

    close,

    dispose(): Promise<void> {
      return close();
    },

    [Symbol.asyncDispose](): Promise<void> {
      return close();
    },
  };

  const rebind = (): void => {
    syncLevelCache();
    const canFastDirect =
      directRawTransport !== undefined &&
      state.contextProviders.length === 0 &&
      !levels.hasPackageLevels;

    const mutable = instance as {
      debug: StructuredLogger["debug"];
      info: StructuredLogger["info"];
      warn: StructuredLogger["warn"];
      error: StructuredLogger["error"];
    };

    mutable.debug =
      state.closed || (10 < levels.minWeight && !levels.hasPackageLevels)
        ? noop
        : canFastDirect && 10 >= directTransportMinWeight
          ? fastDirectDebug
          : gatedDebug;
    mutable.info =
      state.closed || (20 < levels.minWeight && !levels.hasPackageLevels)
        ? noop
        : canFastDirect && 20 >= directTransportMinWeight
          ? fastDirectInfo
          : gatedInfo;
    mutable.warn =
      state.closed || (30 < levels.minWeight && !levels.hasPackageLevels)
        ? noop
        : canFastDirect && 30 >= directTransportMinWeight
          ? fastDirectWarn
          : gatedWarn;
    mutable.error =
      state.closed || (40 < levels.minWeight && !levels.hasPackageLevels)
        ? noop
        : canFastDirect && 40 >= directTransportMinWeight
          ? fastDirectError
          : gatedError;
  };

  Object.defineProperty(instance, STRUCTURED_LOGGER_BRAND, {
    value: true,
    enumerable: false,
  });
  Object.defineProperty(instance, HAS_CONTEXT_PROVIDERS_BRAND, {
    value: state.contextProviders.length > 0,
    enumerable: false,
  });
  Object.defineProperty(instance, REBIND_METHODS, {
    value: rebind,
    enumerable: false,
  });

  registerRebindable(state, instance as unknown as Rebindable);
  rebind();

  return instance;
}
