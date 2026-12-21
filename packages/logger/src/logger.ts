import type { LogContext, LogLevel } from "@sunxjs/core";
import { getLogContext } from "./context.ts";
import { LoggerConfigurationError, LoggerTransportError } from "./errors.ts";
import { jsonFormat } from "./formats.ts";
import { hasOwnKeys, setProp } from "./internal.ts";
import {
  assertLogLevel,
  isLevelEnabled,
  LOG_LEVEL_WEIGHTS,
  type ActiveLogLevel,
} from "./levels.ts";
import { createSanitizer, type CompiledSanitizer } from "./sanitize.ts";
import { serializeError } from "./serializers.ts";
import { ConsoleTransport } from "./transports/console.ts";
import type {
  LogContextProvider,
  LogEntry,
  LogFilter,
  LogFormat,
  LoggerErrorHandler,
  LogSerializer,
  LogTransport,
  StructuredLogger,
  StructuredLoggerOptions,
} from "./types.ts";

/** 识别由本包创建的 `StructuredLogger` 的内部符号，供 `@sunxjs/logger/http` 无耦合读取 `readProviderContext()`。 */
export const STRUCTURED_LOGGER_BRAND = Symbol.for("sunx.logger.structured");

interface RootLoggerState {
  level: LogLevel;
  readonly packageLevels: Map<string, LogLevel>;
  readonly base: Readonly<Record<string, unknown>>;
  readonly hasBase: boolean;
  readonly defaultFormat: LogFormat;
  readonly transports: readonly LogTransport[];
  readonly minTransportWeight: number;
  readonly contextProviders: readonly LogContextProvider[];
  readonly useAsyncContext: boolean;
  readonly serializers: ReadonlyMap<string, LogSerializer>;
  readonly errorSerializer: LogSerializer;
  readonly filters: readonly LogFilter[];
  readonly sanitizer: CompiledSanitizer;
  readonly timestamp: () => string;
  readonly onError: LoggerErrorHandler | undefined;
  closed: boolean;
  closing: Promise<void> | undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function reportInternalError(state: RootLoggerState, error: unknown, source: string): void {
  if (!state.onError) return;
  try {
    state.onError(error, source);
  } catch {
    // 内部错误处理器抛错必须彻底隔离，绝不影响业务主链路。
  }
}

let lastTimestampMs = -1;
let lastTimestampIso = "";

function defaultTimestamp(): string {
  const now = Date.now();
  if (now !== lastTimestampMs) {
    lastTimestampMs = now;
    lastTimestampIso = new Date(now).toISOString();
  }
  return lastTimestampIso;
}

const RESERVED_KEYS = new Set([
  "timestamp",
  "level",
  "message",
  "event",
  "package",
  "traceId",
  "spanId",
  "requestId",
  "error",
]);

function cloneSanitizedValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneSanitizedValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    setProp(out, key, cloneSanitizedValue((value as Record<string, unknown>)[key]));
  }
  return out;
}

/** 创建期预脱敏静态上下文非保留、非序列化键，并隔离外部对象变更。 */
function copyAndPreSanitizeInto(
  target: Record<string, unknown>,
  source: LogContext | undefined,
  state: Pick<RootLoggerState, "sanitizer" | "serializers">,
  cleanKeys: Set<string>,
): void {
  if (!source) return;
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined) continue;
    if (RESERVED_KEYS.has(key) || state.serializers.has(key)) {
      setProp(target, key, value);
      cleanKeys.delete(key);
    } else {
      const sanitized = state.sanitizer.sanitizeValue(value, key);
      setProp(target, key, cloneSanitizedValue(sanitized));
      cleanKeys.add(key);
    }
  }
}

/** 从上下文对象提取所有非 `undefined` 自有键并写入目标字典。 */
function copyContextInto(target: Record<string, unknown>, source: LogContext | undefined): void {
  if (!source) return;
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value !== undefined) {
      setProp(target, key, value);
    }
  }
}

/** 构造单条 `LogEntry`，避免多路条件对象展开的临时对象分配。 */
function buildLogEntry(
  timestamp: string,
  level: ActiveLogLevel,
  message: string,
  event: string | undefined,
  pkg: string | undefined,
  traceId: string | undefined,
  spanId: string | undefined,
  requestId: string | undefined,
  error: unknown,
  context: Readonly<Record<string, unknown>>,
  collisions: Readonly<Record<string, unknown>> | undefined,
): LogEntry {
  const entry: {
    timestamp: string;
    level: ActiveLogLevel;
    message: string;
    event?: string;
    package?: string;
    traceId?: string;
    spanId?: string;
    requestId?: string;
    error?: unknown;
    context: Readonly<Record<string, unknown>>;
    collisions?: Readonly<Record<string, unknown>>;
  } = {
    timestamp,
    level,
    message,
    context,
  };
  if (event !== undefined) entry.event = event;
  if (pkg !== undefined) entry.package = pkg;
  if (traceId !== undefined) entry.traceId = traceId;
  if (spanId !== undefined) entry.spanId = spanId;
  if (requestId !== undefined) entry.requestId = requestId;
  if (error !== undefined) entry.error = error;
  if (collisions !== undefined) entry.collisions = collisions;
  return entry;
}

/** 合并所有 `contextProviders` 的动态上下文快照（任意提供器异常均安全隔离）。 */
function evaluateProviders(state: RootLoggerState): Record<string, unknown> | undefined {
  if (state.contextProviders.length === 0) return undefined;
  let merged: Record<string, unknown> | undefined;
  for (let i = 0; i < state.contextProviders.length; i++) {
    const provider = state.contextProviders[i]!;
    try {
      const provided = provider();
      if (!provided || typeof provided !== "object") continue;
      if (!merged) merged = {};
      copyContextInto(merged, provided);
    } catch (error) {
      reportInternalError(state, error, `contextProvider[${i}]`);
    }
  }
  return merged;
}

/** 判断一个对象是否为本包创建的 `StructuredLogger`。 */
export function isStructuredLogger(value: unknown): value is StructuredLogger {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[STRUCTURED_LOGGER_BRAND] === true
  );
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
  // 静态上下文已在创建期预合并（base + childContext），热路径不再重复合并两份对象。
  const hasStatic = hasOwnKeys(staticContext);
  const hasChild = childContext !== undefined && hasOwnKeys(childContext);
  const staticPackage = nonEmptyString(staticContext.package);

  const thresholdFor = (packageName?: string): LogLevel => {
    const targetPkg = packageName ?? staticPackage;
    if (targetPkg !== undefined) {
      const override = state.packageLevels.get(targetPkg);
      if (override !== undefined) return override;
    }
    return state.level;
  };

  const emit = (
    candidate: ActiveLogLevel,
    message: string,
    errArg: unknown,
    callContext?: LogContext,
  ): void => {
    if (state.closed) return;

    // 阶段 1：零分配 Level Gate 快速短路（支持根级动态调级、按包覆盖与传输器最低级别预判）。
    if (state.transports.length === 0 || LOG_LEVEL_WEIGHTS[candidate] < state.minTransportWeight) {
      return;
    }
    const effectivePkg = nonEmptyString(callContext?.package) ?? staticPackage;
    if (!isLevelEnabled(candidate, thresholdFor(effectivePkg))) {
      return;
    }

    // 阶段 2：读取异步上下文与动态 provider，单趟分流保留字段与业务上下文字段（无 delete、无中间复制）。
    const alsContext = state.useAsyncContext ? getLogContext() : undefined;
    const providerContext = evaluateProviders(state);

    // 权威追踪上下文（OpenTelemetry 等 provider 优先于 AsyncLocalStorage）。
    const authTraceId =
      nonEmptyString(providerContext?.traceId) ?? nonEmptyString(alsContext?.traceId);
    const authSpanId =
      nonEmptyString(providerContext?.spanId) ?? nonEmptyString(alsContext?.spanId);
    const authRequestId =
      nonEmptyString(providerContext?.requestId) ?? nonEmptyString(alsContext?.requestId);

    const context: Record<string, unknown> = {};
    let hasTimestamp = false;
    let rawTimestamp: unknown;
    let hasLevel = false;
    let rawLevel: unknown;
    let hasMessage = false;
    let rawMessage: unknown;
    let hasError = false;
    let ctxError: unknown;
    let hasEvent = false;
    let rawEvent: unknown;
    let hasPkg = false;
    let rawPkg: unknown;
    let hasTraceId = false;
    let rawTraceId: unknown;
    let hasSpanId = false;
    let rawSpanId: unknown;
    let hasRequestId = false;
    let rawRequestId: unknown;

    const absorb = (
      source: LogContext | undefined,
      skipRecord?: Readonly<Record<string, unknown>>,
    ): void => {
      if (!source) return;
      for (const key of Object.keys(source)) {
        const value = source[key];
        if (value === undefined) continue;
        if (skipRecord !== undefined && Object.hasOwn(skipRecord, key)) continue;
        switch (key) {
          case "timestamp":
            hasTimestamp = true;
            rawTimestamp = value;
            break;
          case "level":
            hasLevel = true;
            rawLevel = value;
            break;
          case "message":
            hasMessage = true;
            rawMessage = value;
            break;
          case "error":
            hasError = true;
            ctxError = value;
            break;
          case "event":
            hasEvent = true;
            rawEvent = value;
            break;
          case "package":
            hasPkg = true;
            rawPkg = value;
            break;
          case "traceId":
            hasTraceId = true;
            rawTraceId = value;
            break;
          case "spanId":
            hasSpanId = true;
            rawSpanId = value;
            break;
          case "requestId":
            hasRequestId = true;
            rawRequestId = value;
            break;
          default:
            setProp(context, key, value);
            break;
        }
      }
    };

    // 严格维持优先级：base < ALS < provider < child < callContext，同时复用预合并 staticContext。
    if (alsContext === undefined && providerContext === undefined) {
      if (hasStatic) absorb(staticContext);
      if (callContext !== undefined) absorb(callContext);
    } else if (!state.hasBase) {
      absorb(alsContext);
      absorb(providerContext);
      if (hasStatic) absorb(staticContext);
      if (callContext !== undefined) absorb(callContext);
    } else if (!hasChild) {
      if (hasStatic) absorb(staticContext);
      absorb(alsContext);
      absorb(providerContext);
      if (callContext !== undefined) absorb(callContext);
    } else {
      absorb(staticContext);
      absorb(alsContext, childContext);
      absorb(providerContext, childContext);
      if (callContext !== undefined) absorb(callContext);
    }

    // 惰性分配 collisions：仅当实际发生保留字段键冲突时才创建对象。
    let collisions: Record<string, unknown> | undefined;
    const recordCollision = (key: string, value: unknown): void => {
      if (collisions === undefined) collisions = {};
      collisions[key] = value;
    };

    // 保护信封保留字段：timestamp / level / message 绝不允许被上下文覆盖。
    if (hasTimestamp) recordCollision("timestamp", rawTimestamp);
    if (hasLevel) recordCollision("level", rawLevel);
    if (hasMessage) recordCollision("message", rawMessage);

    // 保护 error 字段：logger.error(msg, err, ctx) 的第二参数始终优先；仅当未显式传入 errArg 时提升上下文中的 error。
    let rawError: unknown = errArg;
    if (hasError) {
      if (rawError !== undefined) {
        recordCollision("error", ctxError);
      } else {
        rawError = ctxError;
      }
    }

    // 提升并校验 event 与 package 字段。
    let event: string | undefined;
    if (hasEvent) {
      const candidateEvent = nonEmptyString(rawEvent);
      if (candidateEvent !== undefined) {
        event = candidateEvent;
      } else {
        recordCollision("event", rawEvent);
      }
    }

    let pkg: string | undefined;
    if (hasPkg) {
      const candidatePkg = nonEmptyString(rawPkg);
      if (candidatePkg !== undefined) {
        pkg = candidatePkg;
      } else {
        recordCollision("package", rawPkg);
      }
    }

    // 保护权威 traceId / spanId / requestId：直接检查 callContext / staticContext，零 businessValues 复制。
    const resolveCorrelation = (
      key: "traceId" | "spanId" | "requestId",
      authoritative: string | undefined,
      hadMerged: boolean,
      mergedVal: unknown,
    ): string | undefined => {
      if (authoritative !== undefined) {
        const hasCall =
          callContext !== undefined &&
          Object.hasOwn(callContext, key) &&
          callContext[key] !== undefined;
        if (hasCall) {
          const callVal = callContext[key];
          if (callVal !== authoritative) recordCollision(key, callVal);
        } else if (hasStatic && Object.hasOwn(staticContext, key)) {
          const staticVal = staticContext[key];
          if (staticVal !== authoritative) recordCollision(key, staticVal);
        }
        return authoritative;
      }
      if (!hadMerged) return undefined;
      const valid = nonEmptyString(mergedVal);
      if (valid !== undefined) return valid;
      recordCollision(key, mergedVal);
      return undefined;
    };

    const traceId = resolveCorrelation("traceId", authTraceId, hasTraceId, rawTraceId);
    const spanId = resolveCorrelation("spanId", authSpanId, hasSpanId, rawSpanId);
    const requestId = resolveCorrelation("requestId", authRequestId, hasRequestId, rawRequestId);

    // 阶段 3：字段级序列化（在 Filter 与脱敏前投影 Error / Request / Response 等复杂对象）。
    let errorIsBuiltinClean = false;
    let serializedError = rawError;
    if (serializedError !== undefined) {
      const errorWasInstance = serializedError instanceof Error;
      try {
        serializedError = state.errorSerializer(serializedError);
        errorIsBuiltinClean = state.errorSerializer === serializeError && errorWasInstance;
      } catch (error) {
        reportInternalError(state, error, "serializer.error");
      }
    }

    if (state.serializers.size > 0) {
      for (const key of Object.keys(context)) {
        const serializer = state.serializers.get(key);
        if (!serializer) continue;
        try {
          setProp(context, key, serializer(context[key]));
        } catch (error) {
          reportInternalError(state, error, `serializer.${key}`);
        }
      }
      if (collisions !== undefined) {
        for (const key of Object.keys(collisions)) {
          const serializer = state.serializers.get(key);
          if (!serializer) continue;
          try {
            collisions[key] = serializer(collisions[key]);
          } catch (error) {
            reportInternalError(state, error, `serializer.${key}`);
          }
        }
      }
    }

    let timestamp: string;
    try {
      timestamp = state.timestamp();
    } catch (error) {
      reportInternalError(state, error, "timestamp");
      timestamp = defaultTimestamp();
    }

    const normalizedMessage = typeof message === "string" ? message : String(message);
    let finalEntry: LogEntry;

    if (state.filters.length === 0) {
      // 无 Filter 快路径：静态预脱敏字段直接复用；仅对动态键运行写时复制清洗并一次性构造最终 LogEntry。
      const sanitizedContext =
        staticCleanKeys.size > 0 && hasStatic
          ? state.sanitizer.sanitizeRecord(context, staticContext, staticCleanKeys)
          : state.sanitizer.sanitizeRecord(context);
      const sanitizedCollisions =
        collisions !== undefined ? state.sanitizer.sanitizeRecord(collisions) : undefined;
      // 内置 serializeError 已完成循环/深度防护；若输出为干净扁平结构，直接跳过二次遍历清洗。
      const sanitizedError =
        serializedError !== undefined
          ? errorIsBuiltinClean && state.sanitizer.isCleanSerializedError(serializedError)
            ? serializedError
            : state.sanitizer.sanitizeValue(serializedError, "error")
          : undefined;

      finalEntry = buildLogEntry(
        timestamp,
        candidate,
        normalizedMessage,
        event,
        pkg,
        traceId,
        spanId,
        requestId,
        sanitizedError,
        sanitizedContext,
        sanitizedCollisions !== undefined && hasOwnKeys(sanitizedCollisions)
          ? sanitizedCollisions
          : undefined,
      );
    } else {
      let entry = buildLogEntry(
        timestamp,
        candidate,
        normalizedMessage,
        event,
        pkg,
        traceId,
        spanId,
        requestId,
        serializedError,
        context,
        collisions,
      );

      // 阶段 4：顺序执行 Filters（任一返回 undefined 即丢弃，跳过后续脱敏与 I/O）。
      for (let i = 0; i < state.filters.length; i++) {
        const filter = state.filters[i]!;
        try {
          const nextEntry = filter(entry);
          if (nextEntry === undefined) return;
          entry = nextEntry;
        } catch (error) {
          reportInternalError(state, error, `filter[${i}]`);
        }
      }

      // 阶段 5：单趟深遍历完成敏感字段脱敏、循环引用检测、深度/长度保护与类型清洗。
      const sanitizedContext = state.sanitizer.sanitizeRecord(entry.context);
      const sanitizedCollisions =
        entry.collisions !== undefined
          ? state.sanitizer.sanitizeRecord(entry.collisions)
          : undefined;
      const sanitizedError =
        entry.error !== undefined ? state.sanitizer.sanitizeValue(entry.error, "error") : undefined;

      finalEntry = buildLogEntry(
        entry.timestamp,
        entry.level,
        entry.message,
        entry.event,
        entry.package,
        entry.traceId,
        entry.spanId,
        entry.requestId,
        sanitizedError,
        sanitizedContext,
        sanitizedCollisions !== undefined && hasOwnKeys(sanitizedCollisions)
          ? sanitizedCollisions
          : undefined,
      );
    }

    // 阶段 6 & 7：按传输器级别过滤、同引用格式化结果复用与严格异常隔离。
    let formatCache: Map<LogFormat, string> | undefined;
    const multipleTransports = state.transports.length > 1;

    for (let i = 0; i < state.transports.length; i++) {
      const transport = state.transports[i]!;
      if (transport.level !== undefined && !isLevelEnabled(finalEntry.level, transport.level)) {
        continue;
      }

      const formatter = transport.format ?? state.defaultFormat;
      let formatted: string;
      try {
        if (multipleTransports) {
          if (!formatCache) formatCache = new Map();
          const cached = formatCache.get(formatter);
          if (cached !== undefined) {
            formatted = cached;
          } else {
            formatted = formatter(finalEntry);
            formatCache.set(formatter, formatted);
          }
        } else {
          formatted = formatter(finalEntry);
        }
      } catch (error) {
        reportInternalError(state, error, `format(${transport.name ?? i})`);
        continue;
      }

      try {
        const result = transport.write(formatted, finalEntry);
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          void Promise.resolve(result).catch((error) => {
            reportInternalError(state, error, `transport.${transport.name ?? i}.write`);
          });
        }
      } catch (error) {
        reportInternalError(state, error, `transport.${transport.name ?? i}.write`);
      }
    }
  };

  const close = async (): Promise<void> => {
    if (state.closing) return state.closing;
    state.closed = true;

    const runClose = (async () => {
      const errors: unknown[] = [];
      for (let i = 0; i < state.transports.length; i++) {
        const transport = state.transports[i]!;
        try {
          if (typeof transport.close === "function") {
            await transport.close();
          } else if (typeof transport.flush === "function") {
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

    debug(message: string, context?: LogContext): void {
      emit("debug", message, undefined, context);
    },

    info(message: string, context?: LogContext): void {
      emit("info", message, undefined, context);
    },

    warn(message: string, context?: LogContext): void {
      emit("warn", message, undefined, context);
    },

    error(message: string, error?: unknown, context?: LogContext): void {
      emit("error", message, error, context);
    },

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

    setLevel(level: LogLevel): void {
      state.level = assertLogLevel(level, "level");
    },

    setPackageLevel(packageName: string, level: LogLevel | undefined): void {
      if (typeof packageName !== "string" || packageName.trim().length === 0) {
        throw new LoggerConfigurationError("packageName must be a non-empty string.");
      }
      if (level === undefined) {
        state.packageLevels.delete(packageName);
      } else {
        state.packageLevels.set(packageName, assertLogLevel(level, `packageLevels.${packageName}`));
      }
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
        if (typeof transport.flush !== "function") continue;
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

  Object.defineProperty(instance, STRUCTURED_LOGGER_BRAND, {
    value: true,
    enumerable: false,
  });

  return instance;
}
