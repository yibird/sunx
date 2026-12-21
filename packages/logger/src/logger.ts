import type { LogContext, LogLevel } from "@sunxjs/core";
import { getLogContext } from "./context.ts";
import { LoggerConfigurationError, LoggerTransportError } from "./errors.ts";
import { jsonFormat } from "./formats.ts";
import { EMPTY_CONTEXT, hasOwnKeys, setProp } from "./internal.ts";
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
/** @internal 标记当前 `StructuredLogger` 是否配置了至少一个动态 `contextProvider`，使 `httpLogging` 在零 provider 时跳过调用开销。 */
export const HAS_CONTEXT_PROVIDERS_BRAND = Symbol.for("sunx.logger.hasContextProviders");

interface RootLoggerState {
  level: LogLevel;
  version: number;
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

interface FastMergeBox {
  context: Record<string, unknown> | undefined;
  collisions: Record<string, unknown> | undefined;
  keyCount: number;
  overflowed: boolean;
  hasTimestamp: boolean;
  rawTimestamp: unknown;
  hasLevel: boolean;
  rawLevel: unknown;
  hasMessage: boolean;
  rawMessage: unknown;
  hasError: boolean;
  ctxError: unknown;
  hasEvent: boolean;
  rawEvent: unknown;
  hasPkg: boolean;
  rawPkg: unknown;
  hasTraceId: boolean;
  rawTraceId: unknown;
  hasSpanId: boolean;
  rawSpanId: unknown;
  hasRequestId: boolean;
  rawRequestId: unknown;
}

function absorbDynamicSanitized(
  box: FastMergeBox,
  source: LogContext | undefined,
  sanitizer: CompiledSanitizer,
  maxKeys: number,
  skipRecord?: Readonly<Record<string, unknown>>,
): void {
  if (!source) return;
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const value = source[key];
    if (value === undefined) continue;
    if (skipRecord !== undefined && Object.hasOwn(skipRecord, key)) continue;
    switch (key) {
      case "timestamp":
        box.hasTimestamp = true;
        box.rawTimestamp = value;
        break;
      case "level":
        box.hasLevel = true;
        box.rawLevel = value;
        break;
      case "message":
        box.hasMessage = true;
        box.rawMessage = value;
        break;
      case "error":
        box.hasError = true;
        box.ctxError = value;
        break;
      case "event":
        box.hasEvent = true;
        box.rawEvent = value;
        break;
      case "package":
        box.hasPkg = true;
        box.rawPkg = value;
        break;
      case "traceId":
        box.hasTraceId = true;
        box.rawTraceId = value;
        break;
      case "spanId":
        box.hasSpanId = true;
        box.rawSpanId = value;
        break;
      case "requestId":
        box.hasRequestId = true;
        box.rawRequestId = value;
        break;
      default: {
        const target = (box.context ??= {});
        if (!Object.hasOwn(target, key)) {
          if (box.keyCount >= maxKeys) {
            box.keyCount++;
            box.overflowed = true;
            continue;
          }
          box.keyCount++;
        }
        setProp(target, key, sanitizer.sanitizeField(key, value));
        break;
      }
    }
  }
}

function recordFastCollision(
  box: FastMergeBox,
  sanitizer: CompiledSanitizer,
  key: string,
  value: unknown,
): void {
  const sanitized = sanitizer.sanitizeField(key, value);
  if (sanitized === undefined) return;
  if (box.collisions === undefined) box.collisions = {};
  setProp(box.collisions, key, sanitized);
}

function resolveFastCorrelationField(
  box: FastMergeBox,
  sanitizer: CompiledSanitizer,
  key: "traceId" | "spanId" | "requestId",
  authoritative: string | undefined,
  hadMerged: boolean,
  mergedVal: unknown,
  callContext: LogContext | undefined,
  hasStatic: boolean,
  staticContext: Readonly<Record<string, unknown>>,
): string | undefined {
  if (authoritative !== undefined) {
    const hasCall =
      callContext !== undefined &&
      Object.hasOwn(callContext, key) &&
      callContext[key] !== undefined;
    if (hasCall) {
      const callVal = callContext[key];
      if (callVal !== authoritative) recordFastCollision(box, sanitizer, key, callVal);
    } else if (hasStatic && Object.hasOwn(staticContext, key)) {
      const staticVal = staticContext[key];
      if (staticVal !== authoritative) recordFastCollision(box, sanitizer, key, staticVal);
    }
    return authoritative;
  }
  if (!hadMerged) return undefined;
  const valid = nonEmptyString(mergedVal);
  if (valid !== undefined) return valid;
  recordFastCollision(box, sanitizer, key, mergedVal);
  return undefined;
}

function emitSlowPipeline(
  state: RootLoggerState,
  staticContext: Readonly<Record<string, unknown>>,
  childContext: Readonly<Record<string, unknown>> | undefined,
  staticCleanKeys: ReadonlySet<string>,
  hasStatic: boolean,
  hasChild: boolean,
  candidate: ActiveLogLevel,
  message: string,
  errArg: unknown,
  callContext: LogContext | undefined,
  alsContext: LogContext | undefined,
  providerContext: Record<string, unknown> | undefined,
  dispatchToTransports: (entry: LogEntry) => void,
): void {
  const authTraceId =
    nonEmptyString(providerContext?.traceId) ?? nonEmptyString(alsContext?.traceId);
  const authSpanId = nonEmptyString(providerContext?.spanId) ?? nonEmptyString(alsContext?.spanId);
  const authRequestId =
    nonEmptyString(providerContext?.requestId) ?? nonEmptyString(alsContext?.requestId);

  const context: Record<string, unknown> = {};
  let hasTimestamp = false,
    rawTimestamp: unknown,
    hasLevel = false,
    rawLevel: unknown,
    hasMessage = false,
    rawMessage: unknown,
    hasError = false,
    ctxError: unknown,
    hasEvent = false,
    rawEvent: unknown,
    hasPkg = false,
    rawPkg: unknown,
    hasTraceId = false,
    rawTraceId: unknown,
    hasSpanId = false,
    rawSpanId: unknown,
    hasRequestId = false,
    rawRequestId: unknown;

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

  let collisions: Record<string, unknown> | undefined;
  const recordCollision = (key: string, value: unknown): void => {
    if (collisions === undefined) collisions = {};
    collisions[key] = value;
  };

  if (hasTimestamp) recordCollision("timestamp", rawTimestamp);
  if (hasLevel) recordCollision("level", rawLevel);
  if (hasMessage) recordCollision("message", rawMessage);

  let rawError: unknown = errArg;
  if (hasError) {
    if (rawError !== undefined) recordCollision("error", ctxError);
    else rawError = ctxError;
  }

  let event: string | undefined;
  if (hasEvent) {
    const candidateEvent = nonEmptyString(rawEvent);
    if (candidateEvent !== undefined) event = candidateEvent;
    else recordCollision("event", rawEvent);
  }

  let pkg: string | undefined;
  if (hasPkg) {
    const candidatePkg = nonEmptyString(rawPkg);
    if (candidatePkg !== undefined) pkg = candidatePkg;
    else recordCollision("package", rawPkg);
  }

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
    const sanitizedContext =
      staticCleanKeys.size > 0 && hasStatic
        ? state.sanitizer.sanitizeRecord(context, staticContext, staticCleanKeys)
        : state.sanitizer.sanitizeRecord(context);
    const sanitizedCollisions =
      collisions !== undefined ? state.sanitizer.sanitizeRecord(collisions) : undefined;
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

    const sanitizedContext = state.sanitizer.sanitizeRecord(entry.context);
    const sanitizedCollisions =
      entry.collisions !== undefined ? state.sanitizer.sanitizeRecord(entry.collisions) : undefined;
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

  dispatchToTransports(finalEntry);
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
    version: 0,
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
  const canFastSanitize = state.filters.length === 0 && state.serializers.size === 0;

  // 创建期一次性拆解静态保留字段与已脱敏静态业务键值，彻底消除每次 emit 对 staticContext 的 Object.keys 与重复清洗。
  const staticBusinessKeys: string[] = [];
  const staticBusinessVals: unknown[] = [];
  let sHasTimestamp = false,
    sRawTimestamp: unknown,
    sHasLevel = false,
    sRawLevel: unknown,
    sHasMessage = false,
    sRawMessage: unknown,
    sHasError = false,
    sCtxError: unknown,
    sHasEvent = false,
    sRawEvent: unknown,
    sHasPkg = false,
    sRawPkg: unknown,
    sHasTraceId = false,
    sRawTraceId: unknown,
    sHasSpanId = false,
    sRawSpanId: unknown,
    sHasRequestId = false,
    sRawRequestId: unknown;

  if (hasStatic) {
    for (const key of Object.keys(staticContext)) {
      const value = staticContext[key];
      if (value === undefined) continue;
      switch (key) {
        case "timestamp":
          sHasTimestamp = true;
          sRawTimestamp = value;
          break;
        case "level":
          sHasLevel = true;
          sRawLevel = value;
          break;
        case "message":
          sHasMessage = true;
          sRawMessage = value;
          break;
        case "error":
          sHasError = true;
          sCtxError = value;
          break;
        case "event":
          sHasEvent = true;
          sRawEvent = value;
          break;
        case "package":
          sHasPkg = true;
          sRawPkg = value;
          break;
        case "traceId":
          sHasTraceId = true;
          sRawTraceId = value;
          break;
        case "spanId":
          sHasSpanId = true;
          sRawSpanId = value;
          break;
        case "requestId":
          sHasRequestId = true;
          sRawRequestId = value;
          break;
        default:
          staticBusinessKeys.push(key);
          staticBusinessVals.push(
            staticCleanKeys.has(key) ? value : state.sanitizer.sanitizeField(key, value),
          );
          break;
      }
    }
  }

  let preSanitizedStaticRecord: Readonly<Record<string, unknown>> = EMPTY_CONTEXT;
  if (canFastSanitize && staticBusinessKeys.length > 0) {
    const maxKeys = state.sanitizer.maxKeys;
    const limit = Math.min(staticBusinessKeys.length, maxKeys);
    const rec: Record<string, unknown> = {};
    for (let i = 0; i < limit; i++) {
      setProp(rec, staticBusinessKeys[i]!, staticBusinessVals[i]);
    }
    if (staticBusinessKeys.length > maxKeys) {
      rec["...truncatedKeys"] = staticBusinessKeys.length - maxKeys;
    }
    preSanitizedStaticRecord = rec;
  }

  const preEvent = sHasEvent ? nonEmptyString(sRawEvent) : undefined;
  const prePkg = sHasPkg ? nonEmptyString(sRawPkg) : undefined;
  const preTraceId = sHasTraceId ? nonEmptyString(sRawTraceId) : undefined;
  const preSpanId = sHasSpanId ? nonEmptyString(sRawSpanId) : undefined;
  const preRequestId = sHasRequestId ? nonEmptyString(sRawRequestId) : undefined;
  const sHasStaticCollision =
    sHasTimestamp ||
    sHasLevel ||
    sHasMessage ||
    (sHasEvent && preEvent === undefined) ||
    (sHasPkg && prePkg === undefined) ||
    (sHasTraceId && preTraceId === undefined) ||
    (sHasSpanId && preSpanId === undefined) ||
    (sHasRequestId && preRequestId === undefined);
  const canZeroDynamicFast = canFastSanitize && !sHasStaticCollision && !sHasError;

  const thresholdFor = (packageName?: string): LogLevel => {
    const targetPkg = packageName ?? staticPackage;
    if (targetPkg !== undefined) {
      const override = state.packageLevels.get(targetPkg);
      if (override !== undefined) return override;
    }
    return state.level;
  };

  const computeEffectiveMinWeight = (): number => {
    if (state.transports.length === 0) return 1000;
    const tw = LOG_LEVEL_WEIGHTS[thresholdFor()];
    return tw > state.minTransportWeight ? tw : state.minTransportWeight;
  };

  let cachedStateVersion = state.version;
  let cachedMinWeight = computeEffectiveMinWeight();

  const serializeAndCleanError = (rawError: unknown): unknown => {
    if (rawError === undefined) return undefined;
    let errorIsBuiltinClean = false;
    let serializedError: unknown = rawError;
    const errorWasInstance = serializedError instanceof Error;
    try {
      serializedError = state.errorSerializer(serializedError);
      errorIsBuiltinClean = state.errorSerializer === serializeError && errorWasInstance;
    } catch (error) {
      reportInternalError(state, error, "serializer.error");
    }
    if (serializedError === undefined) return undefined;
    return errorIsBuiltinClean && state.sanitizer.isCleanSerializedError(serializedError)
      ? serializedError
      : state.sanitizer.sanitizeValue(serializedError, "error");
  };

  const dispatchToTransports = (finalEntry: LogEntry): void => {
    const transports = state.transports;
    const len = transports.length;
    if (len === 1) {
      const t0 = transports[0]!;
      if (t0.level !== undefined && !isLevelEnabled(finalEntry.level, t0.level)) return;
      const formatter = t0.format ?? state.defaultFormat;
      let formatted: string;
      try {
        formatted = formatter(finalEntry);
      } catch (error) {
        reportInternalError(state, error, `format(${t0.name ?? 0})`);
        return;
      }
      try {
        const result = t0.write(formatted, finalEntry);
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          void Promise.resolve(result).catch((error) => {
            reportInternalError(state, error, `transport.${t0.name ?? 0}.write`);
          });
        }
      } catch (error) {
        reportInternalError(state, error, `transport.${t0.name ?? 0}.write`);
      }
      return;
    }

    let formatCache: Map<LogFormat, string> | undefined;
    for (let i = 0; i < len; i++) {
      const transport = transports[i]!;
      if (transport.level !== undefined && !isLevelEnabled(finalEntry.level, transport.level)) {
        continue;
      }
      const formatter = transport.format ?? state.defaultFormat;
      let formatted: string;
      try {
        if (!formatCache) formatCache = new Map();
        const cached = formatCache.get(formatter);
        if (cached !== undefined) {
          formatted = cached;
        } else {
          formatted = formatter(finalEntry);
          formatCache.set(formatter, formatted);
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

  const applyStaticToBox = (box: FastMergeBox, maxKeys: number): void => {
    if (sHasTimestamp) {
      box.hasTimestamp = true;
      box.rawTimestamp = sRawTimestamp;
    }
    if (sHasLevel) {
      box.hasLevel = true;
      box.rawLevel = sRawLevel;
    }
    if (sHasMessage) {
      box.hasMessage = true;
      box.rawMessage = sRawMessage;
    }
    if (sHasError) {
      box.hasError = true;
      box.ctxError = sCtxError;
    }
    if (sHasEvent) {
      box.hasEvent = true;
      box.rawEvent = sRawEvent;
    }
    if (sHasPkg) {
      box.hasPkg = true;
      box.rawPkg = sRawPkg;
    }
    if (sHasTraceId) {
      box.hasTraceId = true;
      box.rawTraceId = sRawTraceId;
    }
    if (sHasSpanId) {
      box.hasSpanId = true;
      box.rawSpanId = sRawSpanId;
    }
    if (sHasRequestId) {
      box.hasRequestId = true;
      box.rawRequestId = sRawRequestId;
    }
    const sLen = staticBusinessKeys.length;
    if (sLen === 0) return;
    const target = (box.context ??= {});
    for (let i = 0; i < sLen; i++) {
      const k = staticBusinessKeys[i]!;
      if (!Object.hasOwn(target, k)) {
        if (box.keyCount >= maxKeys) {
          box.keyCount++;
          box.overflowed = true;
          continue;
        }
        box.keyCount++;
      }
      setProp(target, k, staticBusinessVals[i]);
    }
  };

  const emit = (
    candidate: ActiveLogLevel,
    candidateWeight: number,
    message: string,
    errArg: unknown,
    callContext?: LogContext,
  ): void => {
    if (callContext !== undefined && callContext.package !== undefined) {
      if (state.transports.length === 0 || candidateWeight < state.minTransportWeight) return;
      const effectivePkg = nonEmptyString(callContext.package) ?? staticPackage;
      if (candidateWeight < LOG_LEVEL_WEIGHTS[thresholdFor(effectivePkg)]) return;
    }

    const alsContext = state.useAsyncContext ? getLogContext() : undefined;
    const providerContext =
      state.contextProviders.length > 0 ? evaluateProviders(state) : undefined;

    if (
      canZeroDynamicFast &&
      alsContext === undefined &&
      providerContext === undefined &&
      callContext === undefined
    ) {
      let timestamp: string;
      try {
        timestamp = state.timestamp();
      } catch (error) {
        reportInternalError(state, error, "timestamp");
        timestamp = defaultTimestamp();
      }
      const normalizedMessage = typeof message === "string" ? message : String(message);
      const sanitizedError = errArg !== undefined ? serializeAndCleanError(errArg) : undefined;
      dispatchToTransports(
        buildLogEntry(
          timestamp,
          candidate,
          normalizedMessage,
          preEvent,
          prePkg,
          preTraceId,
          preSpanId,
          preRequestId,
          sanitizedError,
          preSanitizedStaticRecord,
          undefined,
        ),
      );
      return;
    }

    if (!canFastSanitize) {
      emitSlowPipeline(
        state,
        staticContext,
        childContext,
        staticCleanKeys,
        hasStatic,
        hasChild,
        candidate,
        message,
        errArg,
        callContext,
        alsContext,
        providerContext,
        dispatchToTransports,
      );
      return;
    }

    const sanitizer = state.sanitizer;
    const maxKeys = sanitizer.maxKeys;
    const box: FastMergeBox = {
      context: undefined,
      collisions: undefined,
      keyCount: 0,
      overflowed: false,
      hasTimestamp: false,
      rawTimestamp: undefined,
      hasLevel: false,
      rawLevel: undefined,
      hasMessage: false,
      rawMessage: undefined,
      hasError: false,
      ctxError: undefined,
      hasEvent: false,
      rawEvent: undefined,
      hasPkg: false,
      rawPkg: undefined,
      hasTraceId: false,
      rawTraceId: undefined,
      hasSpanId: false,
      rawSpanId: undefined,
      hasRequestId: false,
      rawRequestId: undefined,
    };

    if (alsContext === undefined && providerContext === undefined) {
      if (hasStatic) applyStaticToBox(box, maxKeys);
      if (callContext !== undefined) absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
    } else if (!state.hasBase) {
      absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys);
      absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys);
      if (hasStatic) applyStaticToBox(box, maxKeys);
      if (callContext !== undefined) absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
    } else if (!hasChild) {
      if (hasStatic) applyStaticToBox(box, maxKeys);
      absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys);
      absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys);
      if (callContext !== undefined) absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
    } else {
      applyStaticToBox(box, maxKeys);
      absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys, childContext);
      absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys, childContext);
      if (callContext !== undefined) absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
    }

    if (box.overflowed && box.context !== undefined) {
      box.context["...truncatedKeys"] = box.keyCount - maxKeys;
    }

    if (box.hasTimestamp) recordFastCollision(box, sanitizer, "timestamp", box.rawTimestamp);
    if (box.hasLevel) recordFastCollision(box, sanitizer, "level", box.rawLevel);
    if (box.hasMessage) recordFastCollision(box, sanitizer, "message", box.rawMessage);

    let rawError: unknown = errArg;
    if (box.hasError) {
      if (rawError !== undefined) recordFastCollision(box, sanitizer, "error", box.ctxError);
      else rawError = box.ctxError;
    }

    let event: string | undefined;
    if (box.hasEvent) {
      const candidateEvent = nonEmptyString(box.rawEvent);
      if (candidateEvent !== undefined) event = candidateEvent;
      else recordFastCollision(box, sanitizer, "event", box.rawEvent);
    }

    let pkg: string | undefined;
    if (box.hasPkg) {
      const candidatePkg = nonEmptyString(box.rawPkg);
      if (candidatePkg !== undefined) pkg = candidatePkg;
      else recordFastCollision(box, sanitizer, "package", box.rawPkg);
    }

    const authTraceId =
      nonEmptyString(providerContext?.traceId) ?? nonEmptyString(alsContext?.traceId);
    const authSpanId =
      nonEmptyString(providerContext?.spanId) ?? nonEmptyString(alsContext?.spanId);
    const authRequestId =
      nonEmptyString(providerContext?.requestId) ?? nonEmptyString(alsContext?.requestId);

    const traceId = resolveFastCorrelationField(
      box,
      sanitizer,
      "traceId",
      authTraceId,
      box.hasTraceId,
      box.rawTraceId,
      callContext,
      hasStatic,
      staticContext,
    );
    const spanId = resolveFastCorrelationField(
      box,
      sanitizer,
      "spanId",
      authSpanId,
      box.hasSpanId,
      box.rawSpanId,
      callContext,
      hasStatic,
      staticContext,
    );
    const requestId = resolveFastCorrelationField(
      box,
      sanitizer,
      "requestId",
      authRequestId,
      box.hasRequestId,
      box.rawRequestId,
      callContext,
      hasStatic,
      staticContext,
    );

    let timestamp: string;
    try {
      timestamp = state.timestamp();
    } catch (error) {
      reportInternalError(state, error, "timestamp");
      timestamp = defaultTimestamp();
    }
    const normalizedMessage = typeof message === "string" ? message : String(message);
    const sanitizedError = rawError !== undefined ? serializeAndCleanError(rawError) : undefined;

    dispatchToTransports(
      buildLogEntry(
        timestamp,
        candidate,
        normalizedMessage,
        event,
        pkg,
        traceId,
        spanId,
        requestId,
        sanitizedError,
        box.context ?? EMPTY_CONTEXT,
        box.collisions,
      ),
    );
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
      if (state.closed) return;
      if (context === undefined || context.package === undefined) {
        if (cachedStateVersion !== state.version) {
          cachedMinWeight = computeEffectiveMinWeight();
          cachedStateVersion = state.version;
        }
        if (10 < cachedMinWeight) return;
      }
      emit("debug", 10, message, undefined, context);
    },

    info(message: string, context?: LogContext): void {
      if (state.closed) return;
      if (context === undefined || context.package === undefined) {
        if (cachedStateVersion !== state.version) {
          cachedMinWeight = computeEffectiveMinWeight();
          cachedStateVersion = state.version;
        }
        if (20 < cachedMinWeight) return;
      }
      emit("info", 20, message, undefined, context);
    },

    warn(message: string, context?: LogContext): void {
      if (state.closed) return;
      if (context === undefined || context.package === undefined) {
        if (cachedStateVersion !== state.version) {
          cachedMinWeight = computeEffectiveMinWeight();
          cachedStateVersion = state.version;
        }
        if (30 < cachedMinWeight) return;
      }
      emit("warn", 30, message, undefined, context);
    },

    error(message: string, error?: unknown, context?: LogContext): void {
      if (state.closed) return;
      if (context === undefined || context.package === undefined) {
        if (cachedStateVersion !== state.version) {
          cachedMinWeight = computeEffectiveMinWeight();
          cachedStateVersion = state.version;
        }
        if (40 < cachedMinWeight) return;
      }
      emit("error", 40, message, error, context);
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
      state.version++;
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
      state.version++;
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
  Object.defineProperty(instance, HAS_CONTEXT_PROVIDERS_BRAND, {
    value: state.contextProviders.length > 0,
    enumerable: false,
  });

  return instance;
}
