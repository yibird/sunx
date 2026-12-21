import type { LogContext, LogLevel } from "@sunxjs/core";
import { getLogContext } from "./context.ts";
import { LoggerConfigurationError, LoggerTransportError } from "./errors.ts";
import {
  fastJsonKeyPrefix,
  fastJsonString,
  fastJsonValue,
  isCleanJsonString,
  jsonFormat,
} from "./formats.ts";
import {
  DEFAULT_JSON_FORMAT_BRAND,
  defaultTimestamp,
  EMPTY_CONTEXT,
  getCachedTimestampJsonPrefix,
  getCachedTimestampJsonPrefixQ,
  hasOwnKeys,
  INTERNAL_DIRECT_WRITE,
  INTERNAL_DIRECT_WRITE_RAW,
  INTERNAL_SYNC_RAW_WRITER,
  INTERNAL_TRANSPORT_EOL,
  PRE_SERIALIZED_JSON_FIELDS,
  setProp,
} from "./internal.ts";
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
  LogTemplateFieldSpec,
  LogTemplateFieldType,
  LogTransport,
  StructuredLogger,
  StructuredLoggerOptions,
} from "./types.ts";

/** 识别由本包创建的 `StructuredLogger` 的内部符号，供 `@sunxjs/logger/http` 无耦合读取 `readProviderContext()`。 */
export const STRUCTURED_LOGGER_BRAND = Symbol.for("sunx.logger.structured");
/** @internal 标记当前 `StructuredLogger` 是否配置了至少一个动态 `contextProvider`，使 `httpLogging` 在零 provider 时跳过调用开销。 */
export const HAS_CONTEXT_PROVIDERS_BRAND = Symbol.for("sunx.logger.hasContextProviders");

const REBIND_METHODS = Symbol("sunx.logger.rebindMethods");

function noop(): void {}

type DirectWriteTransport = LogTransport & {
  [INTERNAL_DIRECT_WRITE](formatted: string, level: ActiveLogLevel): void | Promise<void>;
};

type DirectWriteRawTransport = DirectWriteTransport & {
  [INTERNAL_DIRECT_WRITE_RAW](lineWithEol: string, level: ActiveLogLevel): void | Promise<void>;
  [INTERNAL_TRANSPORT_EOL]: string;
};

interface Rebindable {
  [REBIND_METHODS]: () => void;
}

interface RootLoggerState {
  level: LogLevel;
  version: number;
  readonly instances: Set<WeakRef<Rebindable>>;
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

function rebindAll(state: RootLoggerState): void {
  for (const ref of state.instances) {
    const inst = ref.deref();
    if (inst === undefined) {
      state.instances.delete(ref);
      continue;
    }
    inst[REBIND_METHODS]();
  }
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

/** 直接将常见单层 `Error`（含可选原始类型 `code`）序列化为 JSON 片段，零中间对象与零祖先栈分配。 */
function tryDirectSerializeErrorToJson(
  errArg: unknown,
  sanitizer: CompiledSanitizer,
): string | undefined {
  if (sanitizer.hasNonDefaultErrorMask || !(errArg instanceof Error)) return undefined;
  if (errArg instanceof AggregateError) return undefined;

  const maxStr = sanitizer.maxStringLength;
  let name: string;
  let message: string;
  let code: unknown;
  let stack: unknown;
  try {
    if (errArg.cause !== undefined) return undefined;
    for (const k in errArg) {
      if (!Object.hasOwn(errArg, k)) continue;
      if (
        k !== "name" &&
        k !== "message" &&
        k !== "stack" &&
        k !== "code" &&
        k !== "cause" &&
        k !== "errors"
      ) {
        return undefined;
      }
    }
    const rawName = errArg.name;
    name = typeof rawName === "string" && rawName.length > 0 ? rawName : "Error";
    if (name.length > maxStr) return undefined;
    const rawMsg = errArg.message;
    message = typeof rawMsg === "string" ? rawMsg : String(rawMsg ?? "");
    if (message.length > maxStr) return undefined;
    code = (errArg as { code?: unknown }).code;
    stack = errArg.stack;
  } catch {
    return undefined;
  }

  let out = `,"error":{"name":${isCleanJsonString(name) ? `"${name}"` : JSON.stringify(name)},"message":${isCleanJsonString(message) ? `"${message}"` : JSON.stringify(message)}`;

  if (code !== undefined) {
    if (typeof code === "string") {
      if (code.length > maxStr) return undefined;
      out += isCleanJsonString(code) ? `,"code":"${code}"` : `,"code":${JSON.stringify(code)}`;
    } else if (typeof code === "number") {
      if (!Number.isFinite(code)) return undefined;
      out += `,"code":${code}`;
    } else if (typeof code === "boolean") {
      out += code ? `,"code":true` : `,"code":false`;
    } else if (code === null) {
      out += `,"code":null`;
    } else {
      return undefined;
    }
  }

  if (typeof stack === "string" && stack.length > 0) {
    if (stack.length > maxStr) return undefined;
    out += `,"stack":${JSON.stringify(stack)}`;
  }

  return `${out}}`;
}

/** 单趟内联序列化浅层普通嵌套对象（融合 `keyJsonCache`，零拷贝、零二次遍历）。 */
function tryInlineSerializePlainObject(
  obj: Record<string, unknown>,
  sanitizer: CompiledSanitizer,
  depth: number,
  parent0: object,
  parent1: object | undefined,
): string | undefined {
  if (depth >= 2 || depth >= sanitizer.maxDepth) return undefined;
  const maxKeys = sanitizer.maxKeys;
  const maxStringLength = sanitizer.maxStringLength;
  const hasMaskRules = sanitizer.hasMaskRules;
  const keyCache = sanitizer.keyJsonCache;

  let out = "{";
  let count = 0;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    if (key === "__proto__") return undefined;
    let val: unknown;
    try {
      val = obj[key];
    } catch {
      return undefined;
    }
    if (val === undefined) continue;
    count++;
    if (count > maxKeys) return undefined;

    if (keyCache !== undefined) {
      let kEntry = keyCache.get(key);
      if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
      if (kEntry.length === 0) {
        // 嵌套对象内的顶层保留键名（如 meta.message / meta.level）按普通属性序列化并独立检查脱敏。
        const kp = count === 1 ? fastJsonKeyPrefix(key).slice(1) : fastJsonKeyPrefix(key);
        if (hasMaskRules && sanitizer.isFieldMasked(key)) {
          out += kp + sanitizer.replacementJson;
          continue;
        }
        if (val === null) {
          out += `${kp}null`;
          continue;
        }
        const vt = typeof val;
        if (vt === "string") {
          const s = val as string;
          const str =
            s.length <= maxStringLength ? s : `${s.slice(0, maxStringLength)}...[truncated]`;
          out += isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
        } else if (vt === "number") {
          const n = val as number;
          out += Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
        } else if (vt === "boolean") {
          out += (val as boolean) ? `${kp}true` : `${kp}false`;
        } else if (vt === "object") {
          const nestedObj = val as object;
          if (nestedObj === parent0 || nestedObj === parent1 || nestedObj === obj) return undefined;
          const proto = Object.getPrototypeOf(nestedObj);
          if (proto !== Object.prototype && proto !== null) return undefined;
          const nestedJson = tryInlineSerializePlainObject(
            nestedObj as Record<string, unknown>,
            sanitizer,
            depth + 1,
            parent0,
            obj,
          );
          if (nestedJson === undefined) return undefined;
          out += kp + nestedJson;
        } else {
          return undefined;
        }
        continue;
      }

      if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
        out += count === 1 ? kEntry.slice(1) : kEntry;
        continue;
      }
      const kp = count === 1 ? kEntry.slice(1) : kEntry;
      if (val === null) {
        out += `${kp}null`;
        continue;
      }
      const vt = typeof val;
      if (vt === "string") {
        const s = val as string;
        const str =
          s.length <= maxStringLength ? s : `${s.slice(0, maxStringLength)}...[truncated]`;
        out += isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
      } else if (vt === "number") {
        const n = val as number;
        out += Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
      } else if (vt === "boolean") {
        out += (val as boolean) ? `${kp}true` : `${kp}false`;
      } else if (vt === "object") {
        const nestedObj = val as object;
        if (nestedObj === parent0 || nestedObj === parent1 || nestedObj === obj) return undefined;
        const proto = Object.getPrototypeOf(nestedObj);
        if (proto !== Object.prototype && proto !== null) return undefined;
        const nestedJson = tryInlineSerializePlainObject(
          nestedObj as Record<string, unknown>,
          sanitizer,
          depth + 1,
          parent0,
          obj,
        );
        if (nestedJson === undefined) return undefined;
        out += kp + nestedJson;
      } else {
        return undefined;
      }
      continue;
    }

    const kp = count === 1 ? fastJsonKeyPrefix(key).slice(1) : fastJsonKeyPrefix(key);
    if (hasMaskRules && sanitizer.isFieldMasked(key)) {
      out += kp + sanitizer.replacementJson;
      continue;
    }
    if (val === null) {
      out += `${kp}null`;
      continue;
    }
    const t = typeof val;
    if (t === "string") {
      const s = val as string;
      const str = s.length <= maxStringLength ? s : `${s.slice(0, maxStringLength)}...[truncated]`;
      out += isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
    } else if (t === "number") {
      const n = val as number;
      out += Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
    } else if (t === "boolean") {
      out += (val as boolean) ? `${kp}true` : `${kp}false`;
    } else if (t === "object") {
      const nestedObj = val as object;
      if (nestedObj === parent0 || nestedObj === parent1 || nestedObj === obj) return undefined;
      const proto = Object.getPrototypeOf(nestedObj);
      if (proto !== Object.prototype && proto !== null) return undefined;
      const nestedJson = tryInlineSerializePlainObject(
        nestedObj as Record<string, unknown>,
        sanitizer,
        depth + 1,
        parent0,
        obj,
      );
      if (nestedJson === undefined) return undefined;
      out += kp + nestedJson;
    } else {
      return undefined;
    }
  }
  return `${out}}`;
}

/** 序列化单个已确认非保留、且已知 `keyPrefix`（以 `:` 结尾）的业务字段值。 */
function serializeFieldValueWithPrefix(
  sanitizer: CompiledSanitizer,
  key: string,
  keyPrefix: string,
  val: unknown,
): string | undefined {
  if (val === null) {
    return `${keyPrefix}null`;
  }
  const t = typeof val;
  if (t === "string") {
    const s = val as string;
    const str =
      s.length <= sanitizer.maxStringLength
        ? s
        : `${s.slice(0, sanitizer.maxStringLength)}...[truncated]`;
    return isCleanJsonString(str) ? `${keyPrefix}"${str}"` : `${keyPrefix}${JSON.stringify(str)}`;
  }
  if (t === "number") {
    const n = val as number;
    return Number.isFinite(n) ? `${keyPrefix}${n}` : `${keyPrefix}"${n}"`;
  }
  if (t === "boolean") {
    return (val as boolean) ? `${keyPrefix}true` : `${keyPrefix}false`;
  }
  if (t === "object" && sanitizer.maxDepth >= 2) {
    const obj = val as object;
    const proto = Object.getPrototypeOf(obj);
    if (proto === Object.prototype || proto === null) {
      const nestedJson = tryInlineSerializePlainObject(
        obj as Record<string, unknown>,
        sanitizer,
        1,
        obj,
        undefined,
      );
      if (nestedJson !== undefined) {
        return keyPrefix + nestedJson;
      }
    }
  }
  const sanitized = sanitizer.sanitizeField(key, val);
  const serialized = fastJsonValue(sanitized);
  return serialized !== undefined ? keyPrefix + serialized : undefined;
}

function isValidTemplateFieldType(value: unknown): value is LogTemplateFieldType {
  return value === "string" || value === "number" || value === "boolean" || value === "unknown";
}

function noopSlotFormatter(): string {
  return "";
}

/** 创建单态模板槽位格式化器：按可选类型提示跳过多态 `typeof` 分派，同时在运行时类型不匹配时安全回退。 */
function makeSlotFormatter(
  sanitizer: CompiledSanitizer,
  key: string,
  kp: string,
  typeHint: LogTemplateFieldType,
  isMasked: boolean,
  maskedFrag: string,
): (val: unknown) => string {
  if (isMasked) {
    return (val: unknown): string => (val === undefined ? "" : maskedFrag);
  }
  if (typeHint === "boolean") {
    const kpTrue = `${kp}true`;
    const kpFalse = `${kp}false`;
    return (val: unknown): string => {
      if (typeof val === "boolean") return val ? kpTrue : kpFalse;
      return val === undefined ? "" : serializeTemplateValue(sanitizer, key, kp, val);
    };
  }
  if (typeHint === "number") {
    return (val: unknown): string => {
      if (typeof val === "number" && Number.isFinite(val)) return `${kp}${val}`;
      return val === undefined ? "" : serializeTemplateValue(sanitizer, key, kp, val);
    };
  }
  if (typeHint === "string") {
    const kpQuote = `${kp}"`;
    const maxStr = sanitizer.maxStringLength;
    return (val: unknown): string => {
      if (typeof val === "string") {
        if (val.length <= maxStr) {
          return isCleanJsonString(val) ? `${kpQuote}${val}"` : `${kp}${JSON.stringify(val)}`;
        }
        const truncated = `${val.slice(0, maxStr)}...[truncated]`;
        return isCleanJsonString(truncated)
          ? `${kpQuote}${truncated}"`
          : `${kp}${JSON.stringify(truncated)}`;
      }
      return val === undefined ? "" : serializeTemplateValue(sanitizer, key, kp, val);
    };
  }
  return (val: unknown): string =>
    val === undefined ? "" : serializeTemplateValue(sanitizer, key, kp, val);
}

/** 序列化单个已确认非保留、非重叠的模板槽位值（`kp` 为预计算 `,"key":`）。 */
function serializeTemplateValue(
  sanitizer: CompiledSanitizer,
  key: string,
  kp: string,
  val: unknown,
): string {
  const t = typeof val;
  if (t === "string") {
    const s = val as string;
    const str =
      s.length <= sanitizer.maxStringLength
        ? s
        : `${s.slice(0, sanitizer.maxStringLength)}...[truncated]`;
    return isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
  }
  if (t === "number") {
    const n = val as number;
    return Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
  }
  if (t === "boolean") {
    return (val as boolean) ? `${kp}true` : `${kp}false`;
  }
  if (val === null) {
    return `${kp}null`;
  }
  const part = serializeFieldValueWithPrefix(sanitizer, key, kp, val);
  return part ?? "";
}

/** 写入单个模板槽位到 `entry.context` 并返回同步序列化后的 JSON 片段（用于 `MemoryTransport` 等非直写单端快路径）。 */
function writeTemplateSlotForEntry(
  sanitizer: CompiledSanitizer,
  ctxObj: Record<string, unknown>,
  key: string,
  kp: string,
  isMasked: boolean,
  maskedFrag: string,
  val: unknown,
): string {
  if (isMasked) {
    setProp(ctxObj, key, sanitizer.replacement);
    return maskedFrag;
  }
  const t = typeof val;
  if (t === "string") {
    const s = val as string;
    const str =
      s.length <= sanitizer.maxStringLength
        ? s
        : `${s.slice(0, sanitizer.maxStringLength)}...[truncated]`;
    setProp(ctxObj, key, str);
    return isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
  }
  if (t === "number") {
    const n = val as number;
    if (Number.isFinite(n)) {
      setProp(ctxObj, key, n);
      return `${kp}${n}`;
    }
    const ns = String(n);
    setProp(ctxObj, key, ns);
    return `${kp}"${ns}"`;
  }
  if (t === "boolean") {
    setProp(ctxObj, key, val);
    return (val as boolean) ? `${kp}true` : `${kp}false`;
  }
  if (val === null) {
    setProp(ctxObj, key, null);
    return `${kp}null`;
  }
  const sanitized = sanitizer.sanitizeField(key, val);
  if (sanitized === undefined) return "";
  setProp(ctxObj, key, sanitized);
  const serialized = fastJsonValue(sanitized);
  return serialized !== undefined ? kp + serialized : "";
}

/** 单趟内联清洗并序列化单个业务字段（用于非 `keyJsonCache` 回退路径）。 */
function inlineSanitizeAndSerializeField(
  sanitizer: CompiledSanitizer,
  key: string,
  val: unknown,
): string | undefined {
  if (sanitizer.isSimpleMask) {
    if (sanitizer.hasMaskRules && sanitizer.isFieldMasked(key)) {
      return fastJsonKeyPrefix(key) + sanitizer.replacementJson;
    }
    return serializeFieldValueWithPrefix(sanitizer, key, fastJsonKeyPrefix(key), val);
  }
  const sanitized = sanitizer.sanitizeField(key, val);
  const serialized = fastJsonValue(sanitized);
  return serialized !== undefined ? fastJsonKeyPrefix(key) + serialized : undefined;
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

function createFastMergeBox(): FastMergeBox {
  return {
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
}

function resetFastMergeBox(box: FastMergeBox): void {
  box.context = undefined;
  box.collisions = undefined;
  box.keyCount = 0;
  box.overflowed = false;
  box.hasTimestamp = false;
  box.rawTimestamp = undefined;
  box.hasLevel = false;
  box.rawLevel = undefined;
  box.hasMessage = false;
  box.rawMessage = undefined;
  box.hasError = false;
  box.ctxError = undefined;
  box.hasEvent = false;
  box.rawEvent = undefined;
  box.hasPkg = false;
  box.rawPkg = undefined;
  box.hasTraceId = false;
  box.rawTraceId = undefined;
  box.hasSpanId = false;
  box.rawSpanId = undefined;
  box.hasRequestId = false;
  box.rawRequestId = undefined;
}

/** 可重入复用的合并暂存盒：取用前摘除、分发前归还，确保重入日志绝不相互覆盖。 */
let SCRATCH_MERGE_BOX: FastMergeBox | undefined = createFastMergeBox();

function acquireMergeBox(): FastMergeBox {
  const box = SCRATCH_MERGE_BOX;
  if (box !== undefined) {
    SCRATCH_MERGE_BOX = undefined;
    return box;
  }
  return createFastMergeBox();
}

function releaseMergeBox(box: FastMergeBox): void {
  resetFastMergeBox(box);
  SCRATCH_MERGE_BOX = box;
}

function absorbDynamicSanitized(
  box: FastMergeBox,
  source: LogContext | undefined,
  sanitizer: CompiledSanitizer,
  maxKeys: number,
  skipRecord?: Readonly<Record<string, unknown>>,
): void {
  if (!source) return;
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value === undefined) continue;
    if (skipRecord !== undefined && Object.hasOwn(skipRecord, key)) continue;
    if (key.length >= 5 && key.length <= 9) {
      switch (key) {
        case "timestamp":
          box.hasTimestamp = true;
          box.rawTimestamp = value;
          continue;
        case "level":
          box.hasLevel = true;
          box.rawLevel = value;
          continue;
        case "message":
          box.hasMessage = true;
          box.rawMessage = value;
          continue;
        case "error":
          box.hasError = true;
          box.ctxError = value;
          continue;
        case "event":
          box.hasEvent = true;
          box.rawEvent = value;
          continue;
        case "package":
          box.hasPkg = true;
          box.rawPkg = value;
          continue;
        case "traceId":
          box.hasTraceId = true;
          box.rawTraceId = value;
          continue;
        case "spanId":
          box.hasSpanId = true;
          box.rawSpanId = value;
          continue;
        case "requestId":
          box.hasRequestId = true;
          box.rawRequestId = value;
          continue;
      }
    }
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
    instances: new Set(),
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
  const isDefaultTimestamp = state.timestamp === defaultTimestamp;
  const useBuiltinErrorSerializer = state.errorSerializer === serializeError;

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

  const preEvent = sHasEvent ? nonEmptyString(sRawEvent) : undefined;
  const prePkg = sHasPkg ? nonEmptyString(sRawPkg) : undefined;
  const preTraceId = sHasTraceId ? nonEmptyString(sRawTraceId) : undefined;
  const preSpanId = sHasSpanId ? nonEmptyString(sRawSpanId) : undefined;
  const preRequestId = sHasRequestId ? nonEmptyString(sRawRequestId) : undefined;

  let staticHeaderJson = "";
  if (preEvent !== undefined) staticHeaderJson += `,"event":${fastJsonString(preEvent)}`;
  if (prePkg !== undefined) staticHeaderJson += `,"package":${fastJsonString(prePkg)}`;
  if (preTraceId !== undefined) staticHeaderJson += `,"traceId":${fastJsonString(preTraceId)}`;
  if (preSpanId !== undefined) staticHeaderJson += `,"spanId":${fastJsonString(preSpanId)}`;
  if (preRequestId !== undefined) {
    staticHeaderJson += `,"requestId":${fastJsonString(preRequestId)}`;
  }

  let staticBusinessJson = "";
  let staticBusinessKeySet: Set<string> | undefined;
  let preSanitizedStaticRecord: Readonly<Record<string, unknown>> = EMPTY_CONTEXT;
  if (canFastSanitize && staticBusinessKeys.length > 0) {
    const maxKeys = state.sanitizer.maxKeys;
    const limit = Math.min(staticBusinessKeys.length, maxKeys);
    const rec: Record<string, unknown> = {};
    const keySet = new Set<string>();
    for (let i = 0; i < limit; i++) {
      const k = staticBusinessKeys[i]!;
      const v = staticBusinessVals[i];
      setProp(rec, k, v);
      keySet.add(k);
      const serialized = fastJsonValue(v);
      if (serialized !== undefined) {
        staticBusinessJson += fastJsonKeyPrefix(k) + serialized;
      }
    }
    if (staticBusinessKeys.length > maxKeys) {
      const overflow = staticBusinessKeys.length - maxKeys;
      rec["...truncatedKeys"] = overflow;
      staticBusinessJson += `,"...truncatedKeys":${overflow}`;
    }
    if (staticBusinessJson.length > 0 || limit === staticBusinessKeys.length) {
      Object.defineProperty(rec, PRE_SERIALIZED_JSON_FIELDS, {
        value: staticBusinessJson,
        enumerable: false,
      });
    }
    preSanitizedStaticRecord = rec;
    staticBusinessKeySet = keySet;
  }

  const staticFullJson = staticHeaderJson + staticBusinessJson;
  const staticBusinessKeyCount = staticBusinessKeySet !== undefined ? staticBusinessKeySet.size : 0;

  // 展开前 4 个静态业务键，常见 child({ service, env }) 无需走 Set.has() 哈希查找。
  const sbkLen = staticBusinessKeyCount;
  const sbk0 = sbkLen > 0 ? staticBusinessKeys[0]! : "";
  const sbk1 = sbkLen > 1 ? staticBusinessKeys[1]! : "";
  const sbk2 = sbkLen > 2 ? staticBusinessKeys[2]! : "";
  const sbk3 = sbkLen > 3 ? staticBusinessKeys[3]! : "";
  const hasStaticKeyOverlap = (key: string): boolean => {
    if (sbkLen === 0) return false;
    if (sbkLen <= 4) {
      return (
        key === sbk0 ||
        (sbkLen > 1 && key === sbk1) ||
        (sbkLen > 2 && key === sbk2) ||
        (sbkLen > 3 && key === sbk3)
      );
    }
    return staticBusinessKeySet!.has(key);
  };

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

  // 单传输器 + 内置 jsonFormat + 支持直写钩子 -> 启用零 LogEntry / 零 MergeBox 的单趟融合直写快速路径。
  const singleTransport = state.transports.length === 1 ? state.transports[0]! : undefined;
  const singleFormatter =
    singleTransport !== undefined ? (singleTransport.format ?? state.defaultFormat) : undefined;
  const hasDefaultJsonFormat =
    singleFormatter !== undefined &&
    (singleFormatter as unknown as Record<symbol, unknown>)[DEFAULT_JSON_FORMAT_BRAND] !==
      undefined;
  const hasDirectWrite =
    singleTransport !== undefined &&
    typeof (singleTransport as unknown as Record<symbol, unknown>)[INTERNAL_DIRECT_WRITE] ===
      "function";
  const directTransport: DirectWriteTransport | undefined =
    canZeroDynamicFast && hasDefaultJsonFormat && hasDirectWrite
      ? (singleTransport as DirectWriteTransport)
      : undefined;
  const hasDirectWriteRaw =
    directTransport !== undefined &&
    typeof (directTransport as unknown as Record<symbol, unknown>)[INTERNAL_DIRECT_WRITE_RAW] ===
      "function";
  const directRawTransport: DirectWriteRawTransport | undefined = hasDirectWriteRaw
    ? (directTransport as DirectWriteRawTransport)
    : undefined;
  const directEol =
    directRawTransport !== undefined ? directRawTransport[INTERNAL_TRANSPORT_EOL] : "";
  const directCloseEol = `}${directEol}`;
  const staticFullCloseEol = `${staticFullJson}${directCloseEol}`;
  const quoteStaticFullCloseEol = `"${staticFullCloseEol}`;
  const directTransportMinWeight =
    directTransport !== undefined && directTransport.level !== undefined
      ? LOG_LEVEL_WEIGHTS[directTransport.level]
      : 0;

  const thresholdFor = (packageName?: string): LogLevel => {
    const targetPkg = packageName ?? staticPackage;
    if (targetPkg !== undefined) {
      const override = state.packageLevels.get(targetPkg);
      if (override !== undefined) return override;
    }
    return state.level;
  };

  const computeEffectiveMinWeight = (): number => {
    if (state.closed || state.transports.length === 0) return 1000;
    const tw = LOG_LEVEL_WEIGHTS[thresholdFor()];
    return tw > state.minTransportWeight ? tw : state.minTransportWeight;
  };

  let cachedStateVersion = state.version;
  let cachedMinWeight = computeEffectiveMinWeight();
  let cachedHasPackageLevels = state.packageLevels.size > 0;

  const syncLevelCache = (): void => {
    cachedMinWeight = computeEffectiveMinWeight();
    cachedHasPackageLevels = state.packageLevels.size > 0;
    cachedStateVersion = state.version;
  };

  const readTimestamp = (): string => {
    if (isDefaultTimestamp) return defaultTimestamp();
    try {
      return state.timestamp();
    } catch (error) {
      reportInternalError(state, error, "timestamp");
      return defaultTimestamp();
    }
  };

  const readJsonTimestampPrefix = (level: ActiveLogLevel): string => {
    if (isDefaultTimestamp) return getCachedTimestampJsonPrefix(level);
    let ts: string;
    try {
      ts = state.timestamp();
    } catch (error) {
      reportInternalError(state, error, "timestamp");
      ts = defaultTimestamp();
    }
    return `{"timestamp":${fastJsonString(ts)},"level":"${level}","message":`;
  };

  const serializeAndCleanError = (rawError: unknown): unknown => {
    if (rawError === undefined) return undefined;
    let errorIsBuiltinClean = false;
    let serializedError: unknown = rawError;
    const errorWasInstance = serializedError instanceof Error;
    try {
      serializedError = state.errorSerializer(serializedError);
      errorIsBuiltinClean = useBuiltinErrorSerializer && errorWasInstance;
    } catch (error) {
      reportInternalError(state, error, "serializer.error");
    }
    if (serializedError === undefined) return undefined;
    return errorIsBuiltinClean && state.sanitizer.isCleanSerializedError(serializedError)
      ? serializedError
      : state.sanitizer.sanitizeValue(serializedError, "error");
  };

  const dispatchDirect = (
    transport: DirectWriteTransport,
    formatted: string,
    level: ActiveLogLevel,
  ): void => {
    try {
      const result = transport[INTERNAL_DIRECT_WRITE](formatted, level);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void Promise.resolve(result).catch((error) => {
          reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
        });
      }
    } catch (error) {
      reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
    }
  };

  const syncRawWriter: ((lineWithEol: string, level: ActiveLogLevel) => void) | undefined =
    directRawTransport !== undefined
      ? ((directRawTransport as unknown as Record<symbol, unknown>)[INTERNAL_SYNC_RAW_WRITER] as
          ((lineWithEol: string, level: ActiveLogLevel) => void) | undefined)
      : undefined;

  const dispatchDirectRaw =
    syncRawWriter !== undefined
      ? (_transport: DirectWriteRawTransport, lineWithEol: string, level: ActiveLogLevel): void => {
          try {
            syncRawWriter(lineWithEol, level);
          } catch (error) {
            reportInternalError(state, error, `transport.${directRawTransport!.name ?? 0}.write`);
          }
        }
      : (transport: DirectWriteRawTransport, lineWithEol: string, level: ActiveLogLevel): void => {
          try {
            const result = transport[INTERNAL_DIRECT_WRITE_RAW](lineWithEol, level);
            if (result && typeof (result as PromiseLike<void>).then === "function") {
              void Promise.resolve(result).catch((error) => {
                reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
              });
            }
          } catch (error) {
            reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
          }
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

  const emitDirectLine = (
    transport: DirectWriteTransport,
    candidate: ActiveLogLevel,
    lineNoEol: string,
  ): void => {
    if (directRawTransport !== undefined) {
      dispatchDirectRaw(directRawTransport, `${lineNoEol}${directEol}`, candidate);
    } else {
      dispatchDirect(transport, lineNoEol, candidate);
    }
  };

  const tryFusedJsonEmit = (
    transport: DirectWriteTransport,
    candidate: ActiveLogLevel,
    message: string,
    errArg: unknown,
    callContext: LogContext | undefined,
    alsContext: LogContext | undefined,
  ): boolean => {
    const sanitizer = state.sanitizer;
    const maxKeys = sanitizer.maxKeys;
    const keyCache = sanitizer.keyJsonCache;

    let errJson = "";
    if (errArg !== undefined) {
      if (useBuiltinErrorSerializer) {
        const directErr = tryDirectSerializeErrorToJson(errArg, sanitizer);
        if (directErr !== undefined) {
          errJson = directErr;
        } else {
          const cleanedErr = serializeAndCleanError(errArg);
          if (cleanedErr !== undefined) {
            const s = fastJsonValue(cleanedErr);
            if (s !== undefined) errJson = `,"error":${s}`;
          }
        }
      } else {
        const cleanedErr = serializeAndCleanError(errArg);
        if (cleanedErr !== undefined) {
          const s = fastJsonValue(cleanedErr);
          if (s !== undefined) errJson = `,"error":${s}`;
        }
      }
    }

    // Sub-path A: 无动态上下文、无 ALS
    if (callContext === undefined && alsContext === undefined) {
      if (directRawTransport !== undefined && isDefaultTimestamp && errJson.length === 0) {
        const msgStr = typeof message === "string" ? message : String(message);
        const line = isCleanJsonString(msgStr)
          ? `${getCachedTimestampJsonPrefixQ(candidate)}${msgStr}${quoteStaticFullCloseEol}`
          : `${getCachedTimestampJsonPrefix(candidate)}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
        dispatchDirectRaw(directRawTransport, line, candidate);
        return true;
      }
      const msgStr = typeof message === "string" ? message : String(message);
      const line = `${readJsonTimestampPrefix(candidate)}${isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr)}${staticFullJson}${errJson}}`;
      emitDirectLine(transport, candidate, line);
      return true;
    }

    // Sub-path B: 仅 callContext、无 ALS
    if (alsContext === undefined && callContext !== undefined) {
      let dynEvent = preEvent;
      let dynPkg = prePkg;
      let dynTraceId = preTraceId;
      let dynSpanId = preSpanId;
      let dynRequestId = preRequestId;
      let hasDynHeader = false;
      let dynOut = "";
      let keyCount = staticBusinessKeyCount;
      // 静态上下文已截断时回退标准合并路径以保持 ...truncatedKeys 计数精确。
      if (staticBusinessKeys.length > maxKeys) return false;

      for (const key in callContext) {
        if (!Object.hasOwn(callContext, key)) continue;
        const val = callContext[key];
        if (val === undefined) continue;

        if (keyCache !== undefined) {
          let kEntry = keyCache.get(key);
          if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
          if (kEntry.length === 0) {
            switch (key) {
              case "timestamp":
              case "level":
              case "message":
              case "error":
                return false;
              case "event":
                if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key)) return false;
          keyCount++;
          if (keyCount > maxKeys) return false;
          if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
            dynOut += kEntry;
            continue;
          }
          const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
          if (part !== undefined) dynOut += part;
          continue;
        }

        if (key.length >= 5 && key.length <= 9) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return false;
            case "event":
              if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key)) return false;
        keyCount++;
        if (keyCount > maxKeys) return false;
        const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
        if (part !== undefined) dynOut += part;
      }

      let hdr = staticHeaderJson;
      if (hasDynHeader) {
        hdr = "";
        if (dynEvent !== undefined) hdr += `,"event":${fastJsonString(dynEvent)}`;
        if (dynPkg !== undefined) hdr += `,"package":${fastJsonString(dynPkg)}`;
        if (dynTraceId !== undefined) hdr += `,"traceId":${fastJsonString(dynTraceId)}`;
        if (dynSpanId !== undefined) hdr += `,"spanId":${fastJsonString(dynSpanId)}`;
        if (dynRequestId !== undefined) hdr += `,"requestId":${fastJsonString(dynRequestId)}`;
      }
      const msgStr = typeof message === "string" ? message : String(message);
      const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
      if (directRawTransport !== undefined) {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}${directCloseEol}`;
        dispatchDirectRaw(directRawTransport, line, candidate);
      } else {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}}`;
        dispatchDirect(transport, line, candidate);
      }
      return true;
    }

    // Sub-path C: 存在 ALS 上下文（无 providerContext）；仅在无键冲突/无覆盖时单趟融合，否则回退标准路径。
    if (alsContext !== undefined) {
      if (staticBusinessKeys.length > maxKeys) return false;
      let dynEvent = preEvent;
      let dynPkg = prePkg;
      let dynTraceId = preTraceId;
      let dynSpanId = preSpanId;
      let dynRequestId = preRequestId;
      let hasDynHeader = false;
      let dynOut = "";
      let keyCount = staticBusinessKeyCount;

      for (const key in alsContext) {
        if (!Object.hasOwn(alsContext, key)) continue;
        const val = alsContext[key];
        if (val === undefined) continue;
        if (keyCache !== undefined) {
          let kEntry = keyCache.get(key);
          if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
          if (kEntry.length === 0) {
            switch (key) {
              case "timestamp":
              case "level":
              case "message":
              case "error":
                return false;
              case "event":
                if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key)) return false;
          if (callContext !== undefined && Object.hasOwn(callContext, key)) return false;
          keyCount++;
          if (keyCount > maxKeys) return false;
          if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
            dynOut += kEntry;
            continue;
          }
          const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
          if (part !== undefined) dynOut += part;
          continue;
        }
        if (key.length >= 5 && key.length <= 9) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return false;
            case "event":
              if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key)) return false;
        if (callContext !== undefined && Object.hasOwn(callContext, key)) return false;
        keyCount++;
        if (keyCount > maxKeys) return false;
        const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
        if (part !== undefined) dynOut += part;
      }

      if (callContext !== undefined) {
        for (const key in callContext) {
          if (!Object.hasOwn(callContext, key)) continue;
          const val = callContext[key];
          if (val === undefined) continue;
          if (keyCache !== undefined) {
            let kEntry = keyCache.get(key);
            if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
            if (kEntry.length === 0) {
              switch (key) {
                case "timestamp":
                case "level":
                case "message":
                case "error":
                  return false;
                case "event":
                  if (dynEvent !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynEvent = val;
                  hasDynHeader = true;
                  continue;
                case "package":
                  if (dynPkg !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynPkg = val;
                  hasDynHeader = true;
                  continue;
                case "traceId":
                  if (dynTraceId !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynTraceId = val;
                  hasDynHeader = true;
                  continue;
                case "spanId":
                  if (dynSpanId !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynSpanId = val;
                  hasDynHeader = true;
                  continue;
                case "requestId":
                  if (dynRequestId !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynRequestId = val;
                  hasDynHeader = true;
                  continue;
              }
            }
            if (hasStaticKeyOverlap(key)) return false;
            keyCount++;
            if (keyCount > maxKeys) return false;
            if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
              dynOut += kEntry;
              continue;
            }
            const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
            if (part !== undefined) dynOut += part;
            continue;
          }
          if (key.length >= 5 && key.length <= 9) {
            switch (key) {
              case "timestamp":
              case "level":
              case "message":
              case "error":
                return false;
              case "event":
                if (dynEvent !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (dynPkg !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (dynTraceId !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (dynSpanId !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (dynRequestId !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key)) return false;
          keyCount++;
          if (keyCount > maxKeys) return false;
          const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
          if (part !== undefined) dynOut += part;
        }
      }

      let hdr = staticHeaderJson;
      if (hasDynHeader) {
        hdr = "";
        if (dynEvent !== undefined) hdr += `,"event":${fastJsonString(dynEvent)}`;
        if (dynPkg !== undefined) hdr += `,"package":${fastJsonString(dynPkg)}`;
        if (dynTraceId !== undefined) hdr += `,"traceId":${fastJsonString(dynTraceId)}`;
        if (dynSpanId !== undefined) hdr += `,"spanId":${fastJsonString(dynSpanId)}`;
        if (dynRequestId !== undefined) hdr += `,"requestId":${fastJsonString(dynRequestId)}`;
      }
      const msgStr = typeof message === "string" ? message : String(message);
      const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
      if (directRawTransport !== undefined) {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}${directCloseEol}`;
        dispatchDirectRaw(directRawTransport, line, candidate);
      } else {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}}`;
        dispatchDirect(transport, line, candidate);
      }
      return true;
    }

    return false;
  };

  const emit = (
    candidate: ActiveLogLevel,
    candidateWeight: number,
    message: string,
    errArg: unknown,
    callContext?: LogContext,
  ): void => {
    if (cachedHasPackageLevels && callContext !== undefined && callContext.package !== undefined) {
      if (state.transports.length === 0 || candidateWeight < state.minTransportWeight) return;
      const effectivePkg = nonEmptyString(callContext.package) ?? staticPackage;
      if (candidateWeight < LOG_LEVEL_WEIGHTS[thresholdFor(effectivePkg)]) return;
    }

    const alsContext = state.useAsyncContext ? getLogContext() : undefined;
    const providerContext =
      state.contextProviders.length > 0 ? evaluateProviders(state) : undefined;

    if (directTransport !== undefined && providerContext === undefined) {
      if (candidateWeight < directTransportMinWeight) return;
      if (tryFusedJsonEmit(directTransport, candidate, message, errArg, callContext, alsContext)) {
        return;
      }
    }

    if (
      canZeroDynamicFast &&
      alsContext === undefined &&
      providerContext === undefined &&
      callContext === undefined
    ) {
      const timestamp = readTimestamp();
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
    const box = acquireMergeBox();
    let finalEntry: LogEntry;

    try {
      if (alsContext === undefined && providerContext === undefined) {
        if (hasStatic) applyStaticToBox(box, maxKeys);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      } else if (!state.hasBase) {
        absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys);
        absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys);
        if (hasStatic) applyStaticToBox(box, maxKeys);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      } else if (!hasChild) {
        if (hasStatic) applyStaticToBox(box, maxKeys);
        absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys);
        absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      } else {
        applyStaticToBox(box, maxKeys);
        absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys, childContext);
        absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys, childContext);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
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

      const timestamp = readTimestamp();
      const normalizedMessage = typeof message === "string" ? message : String(message);
      const sanitizedError = rawError !== undefined ? serializeAndCleanError(rawError) : undefined;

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
        box.context ?? EMPTY_CONTEXT,
        box.collisions,
      );
    } finally {
      releaseMergeBox(box);
    }

    dispatchToTransports(finalEntry);
  };

  // 通用门控方法（用于多端/Filter/Serializer/packageLevels/custom format 场景）
  const gatedDebug = (message: string, context?: LogContext): void => {
    if (cachedStateVersion !== state.version) syncLevelCache();
    if (
      10 < cachedMinWeight &&
      (!cachedHasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("debug", 10, message, undefined, context);
  };

  const gatedInfo = (message: string, context?: LogContext): void => {
    if (cachedStateVersion !== state.version) syncLevelCache();
    if (
      20 < cachedMinWeight &&
      (!cachedHasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("info", 20, message, undefined, context);
  };

  const gatedWarn = (message: string, context?: LogContext): void => {
    if (cachedStateVersion !== state.version) syncLevelCache();
    if (
      30 < cachedMinWeight &&
      (!cachedHasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("warn", 30, message, undefined, context);
  };

  const gatedError = (message: string, error?: unknown, context?: LogContext): void => {
    if (cachedStateVersion !== state.version) syncLevelCache();
    if (
      40 < cachedMinWeight &&
      (!cachedHasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("error", 40, message, error, context);
  };

  // 专化零门控直写方法：绑定期间已知未关闭、无 provider、无 packageLevels 且级别启用。
  const makeFastDirect = (level: ActiveLogLevel, weight: number) => {
    const rawT = directRawTransport!;
    if (level === "error") {
      return (message: string, error?: unknown, context?: LogContext): void => {
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (
          context === undefined &&
          als === undefined &&
          error === undefined &&
          isDefaultTimestamp
        ) {
          const msgStr = typeof message === "string" ? message : String(message);
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ("error")}${msgStr}${quoteStaticFullCloseEol}`
            : `${getCachedTimestampJsonPrefix("error")}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
          dispatchDirectRaw(rawT, line, "error");
          return;
        }
        if (tryFusedJsonEmit(rawT, "error", message, error, context, als)) return;
        emit("error", weight, message, error, context);
      };
    }
    return (message: string, context?: LogContext): void => {
      const als = state.useAsyncContext ? getLogContext() : undefined;
      if (context === undefined && als === undefined && isDefaultTimestamp) {
        const msgStr = typeof message === "string" ? message : String(message);
        const line = isCleanJsonString(msgStr)
          ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFullCloseEol}`
          : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
        dispatchDirectRaw(rawT, line, level);
        return;
      }
      if (tryFusedJsonEmit(rawT, level, message, undefined, context, als)) return;
      emit(level, weight, message, undefined, context);
    };
  };

  const fastDirectDebug =
    directRawTransport !== undefined ? makeFastDirect("debug", 10) : gatedDebug;
  const fastDirectInfo = directRawTransport !== undefined ? makeFastDirect("info", 20) : gatedInfo;
  const fastDirectWarn = directRawTransport !== undefined ? makeFastDirect("warn", 30) : gatedWarn;
  const fastDirectError =
    directRawTransport !== undefined ? makeFastDirect("error", 40) : gatedError;

  const serializeTemplateError = (errVal: unknown): string => {
    if (errVal === undefined) return "";
    if (useBuiltinErrorSerializer) {
      const directErr = tryDirectSerializeErrorToJson(errVal, state.sanitizer);
      if (directErr !== undefined) return directErr;
    }
    const cleanedErr = serializeAndCleanError(errVal);
    if (cleanedErr === undefined) return "";
    const s = fastJsonValue(cleanedErr);
    return s !== undefined ? `,"error":${s}` : "";
  };

  const singleTransportMinWeight =
    singleTransport !== undefined && singleTransport.level !== undefined
      ? LOG_LEVEL_WEIGHTS[singleTransport.level]
      : 0;

  const compileTemplate = (
    level: ActiveLogLevel,
    messageOrFields: string | readonly LogTemplateFieldSpec[],
    maybeFields?: readonly LogTemplateFieldSpec[] | LogContext,
    maybeStaticFields?: LogContext,
  ): ((...args: unknown[]) => void) => {
    if (level !== "debug" && level !== "info" && level !== "warn" && level !== "error") {
      throw new LoggerConfigurationError(
        `Invalid template level "${String(level)}"; expected debug, info, warn or error.`,
      );
    }

    const hasFixedMessage = typeof messageOrFields === "string";
    const fixedMessage = hasFixedMessage ? messageOrFields : "";
    const rawFields = hasFixedMessage ? maybeFields : messageOrFields;
    const staticFields = (hasFixedMessage ? maybeStaticFields : maybeFields) as
      LogContext | undefined;

    if (!Array.isArray(rawFields)) {
      throw new LoggerConfigurationError("Template fields must be an array of field specs.");
    }
    const fieldKeys: string[] = new Array(rawFields.length);
    const fieldTypes: LogTemplateFieldType[] = new Array(rawFields.length);
    const normalizedSpecs: LogTemplateFieldSpec[] = new Array(rawFields.length);
    for (let i = 0; i < rawFields.length; i++) {
      const spec = rawFields[i];
      if (typeof spec === "string") {
        fieldKeys[i] = spec;
        fieldTypes[i] = "unknown";
        normalizedSpecs[i] = spec;
      } else if (
        Array.isArray(spec) &&
        spec.length === 2 &&
        typeof spec[0] === "string" &&
        isValidTemplateFieldType(spec[1])
      ) {
        fieldKeys[i] = spec[0];
        fieldTypes[i] = spec[1];
        normalizedSpecs[i] = [spec[0], spec[1]];
      } else {
        throw new LoggerConfigurationError(
          `Template field at index ${i} must be a string or [key, type] tuple.`,
        );
      }
    }

    if (
      staticFields !== undefined &&
      staticFields !== null &&
      typeof staticFields === "object" &&
      hasOwnKeys(staticFields)
    ) {
      const child = instance.child(staticFields);
      if (hasFixedMessage) {
        return child.template(level, fixedMessage, normalizedSpecs);
      }
      return child.template(level, normalizedSpecs) as (...args: unknown[]) => void;
    }

    const sanitizer = state.sanitizer;
    const maxKeys = sanitizer.maxKeys;
    const keyCache = sanitizer.keyJsonCache;
    const len = fieldKeys.length;
    const keyPrefixes: string[] = new Array(len);
    const maskedFlags: boolean[] = new Array(len);
    const maskedFragments: string[] = new Array(len);
    const slotFormatters: Array<(val: unknown) => string> = new Array(len);
    const seenKeys = new Set<string>();
    let errorSlotIndex = -1;
    let eventSlotIndex = -1;
    let traceIdSlotIndex = -1;
    let spanIdSlotIndex = -1;
    let requestIdSlotIndex = -1;
    let businessFieldCount = 0;
    let hasDynamicPackageField = false;
    let canFastTemplate = canZeroDynamicFast && sanitizer.isSimpleMask;

    for (let i = 0; i < len; i++) {
      const k = fieldKeys[i]!;
      const typeHint = fieldTypes[i]!;
      if (k === "package") hasDynamicPackageField = true;
      if (seenKeys.has(k) || k === "__proto__") canFastTemplate = false;
      seenKeys.add(k);
      if (k === "error") {
        if (errorSlotIndex !== -1 || sHasError) {
          canFastTemplate = false;
        } else {
          errorSlotIndex = i;
        }
        keyPrefixes[i] = "";
        maskedFlags[i] = false;
        maskedFragments[i] = "";
        slotFormatters[i] = noopSlotFormatter;
        continue;
      }
      if (k === "event") {
        if (eventSlotIndex !== -1 || sHasEvent) {
          canFastTemplate = false;
        } else {
          eventSlotIndex = i;
        }
        keyPrefixes[i] = "";
        maskedFlags[i] = false;
        maskedFragments[i] = "";
        slotFormatters[i] = noopSlotFormatter;
        continue;
      }
      if (k === "traceId") {
        if (traceIdSlotIndex !== -1 || sHasTraceId) {
          canFastTemplate = false;
        } else {
          traceIdSlotIndex = i;
        }
        keyPrefixes[i] = "";
        maskedFlags[i] = false;
        maskedFragments[i] = "";
        slotFormatters[i] = noopSlotFormatter;
        continue;
      }
      if (k === "spanId") {
        if (spanIdSlotIndex !== -1 || sHasSpanId) {
          canFastTemplate = false;
        } else {
          spanIdSlotIndex = i;
        }
        keyPrefixes[i] = "";
        maskedFlags[i] = false;
        maskedFragments[i] = "";
        slotFormatters[i] = noopSlotFormatter;
        continue;
      }
      if (k === "requestId") {
        if (requestIdSlotIndex !== -1 || sHasRequestId) {
          canFastTemplate = false;
        } else {
          requestIdSlotIndex = i;
        }
        keyPrefixes[i] = "";
        maskedFlags[i] = false;
        maskedFragments[i] = "";
        slotFormatters[i] = noopSlotFormatter;
        continue;
      }
      if (RESERVED_KEYS.has(k) || hasStaticKeyOverlap(k)) {
        canFastTemplate = false;
      }
      businessFieldCount++;
      const kp = fastJsonKeyPrefix(k);
      keyPrefixes[i] = kp;
      const masked = sanitizer.hasMaskRules && sanitizer.isFieldMasked(k);
      maskedFlags[i] = masked;
      const mf = masked ? kp + sanitizer.replacementJson : "";
      maskedFragments[i] = mf;
      slotFormatters[i] = makeSlotFormatter(sanitizer, k, kp, typeHint, masked, mf);
    }

    const hasHeaderSlot =
      eventSlotIndex !== -1 ||
      traceIdSlotIndex !== -1 ||
      spanIdSlotIndex !== -1 ||
      requestIdSlotIndex !== -1;
    const isSingleRequestIdHeader =
      staticHeaderJson.length === 0 &&
      requestIdSlotIndex !== -1 &&
      eventSlotIndex === -1 &&
      traceIdSlotIndex === -1 &&
      spanIdSlotIndex === -1;
    const isSingleEventHeader =
      staticHeaderJson.length === 0 &&
      eventSlotIndex !== -1 &&
      requestIdSlotIndex === -1 &&
      traceIdSlotIndex === -1 &&
      spanIdSlotIndex === -1;
    if (staticBusinessKeys.length + businessFieldCount > maxKeys) {
      canFastTemplate = false;
    }

    const fixedMsgPart = hasFixedMessage
      ? isCleanJsonString(fixedMessage)
        ? `"${fixedMessage}"`
        : JSON.stringify(fixedMessage)
      : "";
    const preFixedMsgAndStatic = `${fixedMsgPart}${staticFullJson}`;
    const preFixedMsgStaticCloseEol = `${fixedMsgPart}${staticFullCloseEol}`;
    const quoteStaticFull = `"${staticFullJson}`;
    const levelWeight = LOG_LEVEL_WEIGHTS[level];
    const rawT = directRawTransport!;
    const dt = directTransport!;

    // mode: 0 = disabled, 1 = directRaw + defaultTs, 2 = directWrite, 3 = singleTransport default jsonFormat, 4 = general fallback
    let mode = 0;
    const rebindTemplate = (): void => {
      if (cachedStateVersion !== state.version) syncLevelCache();
      if (
        state.closed ||
        (levelWeight < cachedMinWeight && (!cachedHasPackageLevels || !hasDynamicPackageField))
      ) {
        mode = 0;
        return;
      }
      if (
        directRawTransport !== undefined &&
        isDefaultTimestamp &&
        canFastTemplate &&
        state.contextProviders.length === 0 &&
        levelWeight >= directTransportMinWeight
      ) {
        mode = 1;
        return;
      }
      if (
        directTransport !== undefined &&
        canFastTemplate &&
        state.contextProviders.length === 0 &&
        levelWeight >= directTransportMinWeight
      ) {
        mode = 2;
        return;
      }
      if (
        singleTransport !== undefined &&
        hasDefaultJsonFormat &&
        canFastTemplate &&
        state.contextProviders.length === 0 &&
        levelWeight >= singleTransportMinWeight
      ) {
        mode = 3;
        return;
      }
      mode = 4;
    };

    const tryBuildAlsForDirect = (
      alsContext: LogContext,
    ):
      | {
          hdr: string;
          alsOut: string;
          event: string | undefined;
          pkg: string | undefined;
          traceId: string | undefined;
          spanId: string | undefined;
          requestId: string | undefined;
        }
      | undefined => {
      let dynEvent = preEvent;
      let dynPkg = prePkg;
      let dynTraceId = preTraceId;
      let dynSpanId = preSpanId;
      let dynRequestId = preRequestId;
      let hasDynHeader = false;
      let alsOut = "";
      let keyCount = staticBusinessKeyCount + businessFieldCount;

      for (const key in alsContext) {
        if (!Object.hasOwn(alsContext, key)) continue;
        const val = alsContext[key];
        if (val === undefined) continue;
        if (keyCache !== undefined) {
          let kEntry = keyCache.get(key);
          if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
          if (kEntry.length === 0) {
            switch (key) {
              case "timestamp":
              case "level":
              case "message":
              case "error":
                return undefined;
              case "event":
                if (
                  sHasEvent ||
                  eventSlotIndex !== -1 ||
                  typeof val !== "string" ||
                  val.length === 0
                ) {
                  return undefined;
                }
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (sHasPkg || typeof val !== "string" || val.length === 0) return undefined;
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (
                  sHasTraceId ||
                  traceIdSlotIndex !== -1 ||
                  typeof val !== "string" ||
                  val.length === 0
                ) {
                  return undefined;
                }
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (
                  sHasSpanId ||
                  spanIdSlotIndex !== -1 ||
                  typeof val !== "string" ||
                  val.length === 0
                ) {
                  return undefined;
                }
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (
                  sHasRequestId ||
                  requestIdSlotIndex !== -1 ||
                  typeof val !== "string" ||
                  val.length === 0
                ) {
                  return undefined;
                }
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key) || seenKeys.has(key)) return undefined;
          keyCount++;
          if (keyCount > maxKeys) return undefined;
          if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
            alsOut += kEntry;
            continue;
          }
          const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
          if (part !== undefined) alsOut += part;
          continue;
        }
        if (key.length >= 5 && key.length <= 9) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return undefined;
            case "event":
              if (
                sHasEvent ||
                eventSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return undefined;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (
                sHasTraceId ||
                traceIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (
                sHasSpanId ||
                spanIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (
                sHasRequestId ||
                requestIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key) || seenKeys.has(key)) return undefined;
        keyCount++;
        if (keyCount > maxKeys) return undefined;
        const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
        if (part !== undefined) alsOut += part;
      }

      let hdr = staticHeaderJson;
      if (hasDynHeader) {
        hdr = "";
        if (dynEvent !== undefined) hdr += `,"event":${fastJsonString(dynEvent)}`;
        if (dynPkg !== undefined) hdr += `,"package":${fastJsonString(dynPkg)}`;
        if (dynTraceId !== undefined) hdr += `,"traceId":${fastJsonString(dynTraceId)}`;
        if (dynSpanId !== undefined) hdr += `,"spanId":${fastJsonString(dynSpanId)}`;
        if (dynRequestId !== undefined) hdr += `,"requestId":${fastJsonString(dynRequestId)}`;
      }
      return {
        hdr,
        alsOut,
        event: dynEvent,
        pkg: dynPkg,
        traceId: dynTraceId,
        spanId: dynSpanId,
        requestId: dynRequestId,
      };
    };

    const readSlotArg = (
      idx: number,
      v0: unknown,
      v1: unknown,
      v2: unknown,
      v3: unknown,
      v4: unknown,
      rest: readonly unknown[] | undefined,
    ): unknown => {
      if (rest !== undefined) return rest[idx];
      if (idx === 0) return v0;
      if (idx === 1) return v1;
      if (idx === 2) return v2;
      if (idx === 3) return v3;
      return v4;
    };

    const tryBuildHeaderJsonDirect = (
      v0: unknown,
      v1: unknown,
      v2: unknown,
      v3: unknown,
      v4: unknown,
      rest: readonly unknown[] | undefined,
    ): string | undefined => {
      if (isSingleRequestIdHeader) {
        const val = readSlotArg(requestIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val === undefined) return "";
        if (typeof val !== "string" || val.length === 0) return undefined;
        return isCleanJsonString(val)
          ? `,"requestId":"${val}"`
          : `,"requestId":${JSON.stringify(val)}`;
      }
      if (isSingleEventHeader) {
        const val = readSlotArg(eventSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val === undefined) return "";
        if (typeof val !== "string" || val.length === 0) return undefined;
        return isCleanJsonString(val) ? `,"event":"${val}"` : `,"event":${JSON.stringify(val)}`;
      }
      let ev = preEvent;
      const pk = prePkg;
      let tr = preTraceId;
      let sp = preSpanId;
      let rq = preRequestId;
      if (eventSlotIndex !== -1) {
        const val = readSlotArg(eventSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          ev = val;
        }
      }
      if (traceIdSlotIndex !== -1) {
        const val = readSlotArg(traceIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          tr = val;
        }
      }
      if (spanIdSlotIndex !== -1) {
        const val = readSlotArg(spanIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          sp = val;
        }
      }
      if (requestIdSlotIndex !== -1) {
        const val = readSlotArg(requestIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          rq = val;
        }
      }
      let hdr = "";
      if (ev !== undefined) hdr += `,"event":${fastJsonString(ev)}`;
      if (pk !== undefined) hdr += `,"package":${fastJsonString(pk)}`;
      if (tr !== undefined) hdr += `,"traceId":${fastJsonString(tr)}`;
      if (sp !== undefined) hdr += `,"spanId":${fastJsonString(sp)}`;
      if (rq !== undefined) hdr += `,"requestId":${fastJsonString(rq)}`;
      return hdr;
    };

    const resolveHeaderFields = (
      baseEv: string | undefined,
      basePk: string | undefined,
      baseTr: string | undefined,
      baseSp: string | undefined,
      baseRq: string | undefined,
      v0: unknown,
      v1: unknown,
      v2: unknown,
      v3: unknown,
      v4: unknown,
      rest: readonly unknown[] | undefined,
    ):
      | {
          event: string | undefined;
          pkg: string | undefined;
          traceId: string | undefined;
          spanId: string | undefined;
          requestId: string | undefined;
          hdr: string;
        }
      | undefined => {
      let ev = baseEv;
      let tr = baseTr;
      let sp = baseSp;
      let rq = baseRq;
      if (eventSlotIndex !== -1) {
        const val = readSlotArg(eventSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          ev = val;
        }
      }
      if (traceIdSlotIndex !== -1) {
        const val = readSlotArg(traceIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          tr = val;
        }
      }
      if (spanIdSlotIndex !== -1) {
        const val = readSlotArg(spanIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          sp = val;
        }
      }
      if (requestIdSlotIndex !== -1) {
        const val = readSlotArg(requestIdSlotIndex, v0, v1, v2, v3, v4, rest);
        if (val !== undefined) {
          if (typeof val !== "string" || val.length === 0) return undefined;
          rq = val;
        }
      }
      let hdr = "";
      if (ev !== undefined) hdr += `,"event":${fastJsonString(ev)}`;
      if (basePk !== undefined) hdr += `,"package":${fastJsonString(basePk)}`;
      if (tr !== undefined) hdr += `,"traceId":${fastJsonString(tr)}`;
      if (sp !== undefined) hdr += `,"spanId":${fastJsonString(sp)}`;
      if (rq !== undefined) hdr += `,"requestId":${fastJsonString(rq)}`;
      return { event: ev, pkg: basePk, traceId: tr, spanId: sp, requestId: rq, hdr };
    };

    const dispatchSingleTransport = (formatted: string, finalEntry: LogEntry): void => {
      const t0 = singleTransport!;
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
    };

    const prepareEntryWithAls = (
      alsContext: LogContext,
    ):
      | {
          event: string | undefined;
          pkg: string | undefined;
          traceId: string | undefined;
          spanId: string | undefined;
          requestId: string | undefined;
          hdr: string;
          alsJson: string;
          ctxObj: Record<string, unknown>;
        }
      | undefined => {
      let dynEvent = preEvent;
      let dynPkg = prePkg;
      let dynTraceId = preTraceId;
      let dynSpanId = preSpanId;
      let dynRequestId = preRequestId;
      let hasDynHeader = false;
      let alsJson = "";
      let keyCount = staticBusinessKeyCount + businessFieldCount;
      const ctxObj: Record<string, unknown> = {};
      if (state.hasBase && staticBusinessKeys.length > 0) {
        for (let i = 0; i < staticBusinessKeys.length; i++) {
          setProp(ctxObj, staticBusinessKeys[i]!, staticBusinessVals[i]);
        }
      }

      for (const key in alsContext) {
        if (!Object.hasOwn(alsContext, key)) continue;
        const val = alsContext[key];
        if (val === undefined) continue;
        if (key.length >= 5 && key.length <= 9) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return undefined;
            case "event":
              if (
                sHasEvent ||
                eventSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return undefined;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (
                sHasTraceId ||
                traceIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (
                sHasSpanId ||
                spanIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (
                sHasRequestId ||
                requestIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key) || seenKeys.has(key)) return undefined;
        keyCount++;
        if (keyCount > maxKeys) return undefined;
        const kp = fastJsonKeyPrefix(key);
        const masked = sanitizer.hasMaskRules && sanitizer.isFieldMasked(key);
        alsJson += writeTemplateSlotForEntry(
          sanitizer,
          ctxObj,
          key,
          kp,
          masked,
          masked ? kp + sanitizer.replacementJson : "",
          val,
        );
      }

      if (!state.hasBase && staticBusinessKeys.length > 0) {
        for (let i = 0; i < staticBusinessKeys.length; i++) {
          setProp(ctxObj, staticBusinessKeys[i]!, staticBusinessVals[i]);
        }
      }

      let hdr = staticHeaderJson;
      if (hasDynHeader) {
        hdr = "";
        if (dynEvent !== undefined) hdr += `,"event":${fastJsonString(dynEvent)}`;
        if (dynPkg !== undefined) hdr += `,"package":${fastJsonString(dynPkg)}`;
        if (dynTraceId !== undefined) hdr += `,"traceId":${fastJsonString(dynTraceId)}`;
        if (dynSpanId !== undefined) hdr += `,"spanId":${fastJsonString(dynSpanId)}`;
        if (dynRequestId !== undefined) hdr += `,"requestId":${fastJsonString(dynRequestId)}`;
      }
      return {
        event: dynEvent,
        pkg: dynPkg,
        traceId: dynTraceId,
        spanId: dynSpanId,
        requestId: dynRequestId,
        hdr,
        alsJson,
        ctxObj,
      };
    };

    const emitFallback = (
      msg: string,
      v0?: unknown,
      v1?: unknown,
      v2?: unknown,
      v3?: unknown,
      v4?: unknown,
      rest?: readonly unknown[],
    ): void => {
      if (cachedStateVersion !== state.version) syncLevelCache();
      if (state.closed) return;
      if (levelWeight < cachedMinWeight && (!cachedHasPackageLevels || !hasDynamicPackageField)) {
        return;
      }
      let errArg: unknown;
      let hoistErr = false;
      if (errorSlotIndex !== -1 && !sHasError) {
        const alsCheck = state.useAsyncContext ? getLogContext() : undefined;
        if (
          alsCheck === undefined ||
          !Object.hasOwn(alsCheck, "error") ||
          alsCheck.error === undefined
        ) {
          hoistErr = true;
          errArg = readSlotArg(errorSlotIndex, v0, v1, v2, v3, v4, rest);
        }
      }
      let callContext: Record<string, unknown> | undefined;
      if (rest !== undefined) {
        for (let i = 0; i < len; i++) {
          if (hoistErr && i === errorSlotIndex) continue;
          const val = rest[i];
          if (val !== undefined) {
            if (callContext === undefined) callContext = {};
            setProp(callContext, fieldKeys[i]!, val);
          }
        }
      } else {
        if (len > 0 && v0 !== undefined && !(hoistErr && errorSlotIndex === 0)) {
          callContext = {};
          setProp(callContext, fieldKeys[0]!, v0);
        }
        if (len > 1 && v1 !== undefined && !(hoistErr && errorSlotIndex === 1)) {
          if (callContext === undefined) callContext = {};
          setProp(callContext, fieldKeys[1]!, v1);
        }
        if (len > 2 && v2 !== undefined && !(hoistErr && errorSlotIndex === 2)) {
          if (callContext === undefined) callContext = {};
          setProp(callContext, fieldKeys[2]!, v2);
        }
        if (len > 3 && v3 !== undefined && !(hoistErr && errorSlotIndex === 3)) {
          if (callContext === undefined) callContext = {};
          setProp(callContext, fieldKeys[3]!, v3);
        }
        if (len > 4 && v4 !== undefined && !(hoistErr && errorSlotIndex === 4)) {
          if (callContext === undefined) callContext = {};
          setProp(callContext, fieldKeys[4]!, v4);
        }
      }
      emit(level, levelWeight, msg, errArg, callContext);
    };

    const emitEntryFast = (
      msg: string,
      alsContext: LogContext | undefined,
      v0?: unknown,
      v1?: unknown,
      v2?: unknown,
      v3?: unknown,
      v4?: unknown,
      rest?: readonly unknown[],
    ): void => {
      let ev = preEvent;
      let pk = prePkg;
      let tr = preTraceId;
      let sp = preSpanId;
      let rq = preRequestId;
      let hdr = staticHeaderJson;
      let alsJson = "";
      let ctxObj: Record<string, unknown> | undefined;

      if (alsContext !== undefined) {
        const prepared = prepareEntryWithAls(alsContext);
        if (prepared === undefined) {
          emitFallback(msg, v0, v1, v2, v3, v4, rest);
          return;
        }
        ev = prepared.event;
        pk = prepared.pkg;
        tr = prepared.traceId;
        sp = prepared.spanId;
        rq = prepared.requestId;
        hdr = prepared.hdr;
        alsJson = prepared.alsJson;
        ctxObj = prepared.ctxObj;
      }

      if (hasHeaderSlot) {
        const resolved = resolveHeaderFields(ev, pk, tr, sp, rq, v0, v1, v2, v3, v4, rest);
        if (resolved === undefined) {
          emitFallback(msg, v0, v1, v2, v3, v4, rest);
          return;
        }
        ev = resolved.event;
        pk = resolved.pkg;
        tr = resolved.traceId;
        sp = resolved.spanId;
        rq = resolved.requestId;
        hdr = resolved.hdr;
      }

      let dynOut = "";
      let errVal: unknown;
      if (rest !== undefined) {
        for (let i = 0; i < len; i++) {
          const val = rest[i];
          if (val === undefined) continue;
          if (i === errorSlotIndex) {
            errVal = val;
            continue;
          }
          if (
            i === eventSlotIndex ||
            i === traceIdSlotIndex ||
            i === spanIdSlotIndex ||
            i === requestIdSlotIndex
          ) {
            continue;
          }
          if (ctxObj === undefined) {
            ctxObj = {};
            for (let j = 0; j < staticBusinessKeys.length; j++) {
              setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
            }
          }
          dynOut += writeTemplateSlotForEntry(
            sanitizer,
            ctxObj,
            fieldKeys[i]!,
            keyPrefixes[i]!,
            maskedFlags[i]!,
            maskedFragments[i]!,
            val,
          );
        }
      } else {
        if (len > 0 && v0 !== undefined) {
          if (errorSlotIndex === 0) {
            errVal = v0;
          } else if (
            0 !== eventSlotIndex &&
            0 !== traceIdSlotIndex &&
            0 !== spanIdSlotIndex &&
            0 !== requestIdSlotIndex
          ) {
            if (ctxObj === undefined) {
              ctxObj = {};
              for (let j = 0; j < staticBusinessKeys.length; j++) {
                setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
              }
            }
            dynOut += writeTemplateSlotForEntry(
              sanitizer,
              ctxObj,
              fieldKeys[0]!,
              keyPrefixes[0]!,
              maskedFlags[0]!,
              maskedFragments[0]!,
              v0,
            );
          }
        }
        if (len > 1 && v1 !== undefined) {
          if (errorSlotIndex === 1) {
            errVal = v1;
          } else if (
            1 !== eventSlotIndex &&
            1 !== traceIdSlotIndex &&
            1 !== spanIdSlotIndex &&
            1 !== requestIdSlotIndex
          ) {
            if (ctxObj === undefined) {
              ctxObj = {};
              for (let j = 0; j < staticBusinessKeys.length; j++) {
                setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
              }
            }
            dynOut += writeTemplateSlotForEntry(
              sanitizer,
              ctxObj,
              fieldKeys[1]!,
              keyPrefixes[1]!,
              maskedFlags[1]!,
              maskedFragments[1]!,
              v1,
            );
          }
        }
        if (len > 2 && v2 !== undefined) {
          if (errorSlotIndex === 2) {
            errVal = v2;
          } else if (
            2 !== eventSlotIndex &&
            2 !== traceIdSlotIndex &&
            2 !== spanIdSlotIndex &&
            2 !== requestIdSlotIndex
          ) {
            if (ctxObj === undefined) {
              ctxObj = {};
              for (let j = 0; j < staticBusinessKeys.length; j++) {
                setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
              }
            }
            dynOut += writeTemplateSlotForEntry(
              sanitizer,
              ctxObj,
              fieldKeys[2]!,
              keyPrefixes[2]!,
              maskedFlags[2]!,
              maskedFragments[2]!,
              v2,
            );
          }
        }
        if (len > 3 && v3 !== undefined) {
          if (errorSlotIndex === 3) {
            errVal = v3;
          } else if (
            3 !== eventSlotIndex &&
            3 !== traceIdSlotIndex &&
            3 !== spanIdSlotIndex &&
            3 !== requestIdSlotIndex
          ) {
            if (ctxObj === undefined) {
              ctxObj = {};
              for (let j = 0; j < staticBusinessKeys.length; j++) {
                setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
              }
            }
            dynOut += writeTemplateSlotForEntry(
              sanitizer,
              ctxObj,
              fieldKeys[3]!,
              keyPrefixes[3]!,
              maskedFlags[3]!,
              maskedFragments[3]!,
              v3,
            );
          }
        }
        if (len > 4 && v4 !== undefined) {
          if (errorSlotIndex === 4) {
            errVal = v4;
          } else if (
            4 !== eventSlotIndex &&
            4 !== traceIdSlotIndex &&
            4 !== spanIdSlotIndex &&
            4 !== requestIdSlotIndex
          ) {
            if (ctxObj === undefined) {
              ctxObj = {};
              for (let j = 0; j < staticBusinessKeys.length; j++) {
                setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
              }
            }
            dynOut += writeTemplateSlotForEntry(
              sanitizer,
              ctxObj,
              fieldKeys[4]!,
              keyPrefixes[4]!,
              maskedFlags[4]!,
              maskedFragments[4]!,
              v4,
            );
          }
        }
      }

      const finalCtx = ctxObj ?? preSanitizedStaticRecord;
      const sanitizedError = errVal !== undefined ? serializeAndCleanError(errVal) : undefined;
      let errJson = "";
      if (sanitizedError !== undefined) {
        const s = fastJsonValue(sanitizedError);
        if (s !== undefined) errJson = `,"error":${s}`;
      }
      const ts = readTimestamp();
      const tsPrefix = isDefaultTimestamp
        ? getCachedTimestampJsonPrefix(level)
        : `{"timestamp":${fastJsonString(ts)},"level":"${level}","message":`;
      const normMsg = hasFixedMessage ? fixedMessage : typeof msg === "string" ? msg : String(msg);
      const msgPart = hasFixedMessage
        ? fixedMsgPart
        : isCleanJsonString(normMsg)
          ? `"${normMsg}"`
          : JSON.stringify(normMsg);
      const bodyFields = state.hasBase
        ? `${staticBusinessJson}${alsJson}${dynOut}`
        : `${alsJson}${staticBusinessJson}${dynOut}`;
      const formatted = `${tsPrefix}${msgPart}${hdr}${bodyFields}${errJson}}`;
      const entry = buildLogEntry(
        ts,
        level,
        normMsg,
        ev,
        pk,
        tr,
        sp,
        rq,
        sanitizedError,
        finalCtx,
        undefined,
      );
      dispatchSingleTransport(formatted, entry);
    };

    let emitter: (...args: unknown[]) => void;

    if (len <= 5) {
      const f0 = len > 0 ? slotFormatters[0]! : noopSlotFormatter;
      const f1 = len > 1 ? slotFormatters[1]! : noopSlotFormatter;
      const f2 = len > 2 ? slotFormatters[2]! : noopSlotFormatter;
      const f3 = len > 3 ? slotFormatters[3]! : noopSlotFormatter;
      const f4 = len > 4 ? slotFormatters[4]! : noopSlotFormatter;
      const hasErrSlot = errorSlotIndex !== -1;

      const emitExactDirect = (
        msgStr: string,
        dyn: string,
        errJson: string,
        als: LogContext | undefined,
        v0: unknown,
        v1: unknown,
        v2: unknown,
        v3: unknown,
        v4: unknown,
      ): void => {
        if (mode === 1) {
          if (als === undefined) {
            if (hasFixedMessage) {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${dyn}${errJson}${directCloseEol}`,
                level,
              );
            } else if (isCleanJsonString(msgStr)) {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${dyn}${errJson}${directCloseEol}`,
                level,
              );
            } else {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${dyn}${errJson}${directCloseEol}`,
                level,
              );
            }
            return;
          }
          const built = tryBuildAlsForDirect(als);
          if (built !== undefined) {
            const body = state.hasBase
              ? `${staticBusinessJson}${built.alsOut}${dyn}`
              : `${built.alsOut}${staticBusinessJson}${dyn}`;
            const msgPart = hasFixedMessage
              ? fixedMsgPart
              : isCleanJsonString(msgStr)
                ? `"${msgStr}"`
                : JSON.stringify(msgStr);
            dispatchDirectRaw(
              rawT,
              `${getCachedTimestampJsonPrefix(level)}${msgPart}${built.hdr}${body}${errJson}${directCloseEol}`,
              level,
            );
            return;
          }
          emitFallback(msgStr, v0, v1, v2, v3, v4);
          return;
        }
        const msgPart = hasFixedMessage
          ? fixedMsgPart
          : isCleanJsonString(msgStr)
            ? `"${msgStr}"`
            : JSON.stringify(msgStr);
        if (als === undefined) {
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${msgPart}${staticFullJson}${dyn}${errJson}}`,
          );
          return;
        }
        const built = tryBuildAlsForDirect(als);
        if (built !== undefined) {
          const body = state.hasBase
            ? `${staticBusinessJson}${built.alsOut}${dyn}`
            : `${built.alsOut}${staticBusinessJson}${dyn}`;
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${msgPart}${built.hdr}${body}${errJson}}`,
          );
          return;
        }
        emitFallback(msgStr, v0, v1, v2, v3, v4);
      };

      const readErrSlot = (
        v0: unknown,
        v1: unknown,
        v2: unknown,
        v3: unknown,
        v4: unknown,
      ): string => {
        const errVal =
          errorSlotIndex === 0
            ? v0
            : errorSlotIndex === 1
              ? v1
              : errorSlotIndex === 2
                ? v2
                : errorSlotIndex === 3
                  ? v3
                  : v4;
        return errVal !== undefined ? serializeTemplateError(errVal) : "";
      };

      if (hasFixedMessage && !hasErrSlot && !hasHeaderSlot) {
        switch (len) {
          case 0:
            emitter = () => {
              if (mode === 0) return;
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${preFixedMsgStaticCloseEol}`,
                  level,
                );
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  fixedMessage,
                  "",
                  "",
                  als,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(fixedMessage, als);
                return;
              }
              emitFallback(fixedMessage);
            };
            break;
          case 1:
            emitter = (v0?: unknown) => {
              if (mode === 0) return;
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${directCloseEol}`,
                  level,
                );
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  fixedMessage,
                  f0(v0),
                  "",
                  als,
                  v0,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(fixedMessage, als, v0);
                return;
              }
              emitFallback(fixedMessage, v0);
            };
            break;
          case 2:
            emitter = (v0?: unknown, v1?: unknown) => {
              if (mode === 0) return;
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${directCloseEol}`,
                  level,
                );
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  fixedMessage,
                  `${f0(v0)}${f1(v1)}`,
                  "",
                  als,
                  v0,
                  v1,
                  undefined,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(fixedMessage, als, v0, v1);
                return;
              }
              emitFallback(fixedMessage, v0, v1);
            };
            break;
          case 3:
            emitter = (v0?: unknown, v1?: unknown, v2?: unknown) => {
              if (mode === 0) return;
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${f2(v2)}${directCloseEol}`,
                  level,
                );
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  fixedMessage,
                  `${f0(v0)}${f1(v1)}${f2(v2)}`,
                  "",
                  als,
                  v0,
                  v1,
                  v2,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(fixedMessage, als, v0, v1, v2);
                return;
              }
              emitFallback(fixedMessage, v0, v1, v2);
            };
            break;
          case 4:
            emitter = (v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown) => {
              if (mode === 0) return;
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${directCloseEol}`,
                  level,
                );
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  fixedMessage,
                  `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`,
                  "",
                  als,
                  v0,
                  v1,
                  v2,
                  v3,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(fixedMessage, als, v0, v1, v2, v3);
                return;
              }
              emitFallback(fixedMessage, v0, v1, v2, v3);
            };
            break;
          default:
            emitter = (v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown, v4?: unknown) => {
              if (mode === 0) return;
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}${directCloseEol}`,
                  level,
                );
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  fixedMessage,
                  `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`,
                  "",
                  als,
                  v0,
                  v1,
                  v2,
                  v3,
                  v4,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(fixedMessage, als, v0, v1, v2, v3, v4);
                return;
              }
              emitFallback(fixedMessage, v0, v1, v2, v3, v4);
            };
            break;
        }
      } else if (!hasFixedMessage && !hasErrSlot && !hasHeaderSlot) {
        switch (len) {
          case 0:
            emitter = (msg: unknown) => {
              if (mode === 0) return;
              const msgStr = typeof msg === "string" ? msg : String(msg);
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                const line = isCleanJsonString(msgStr)
                  ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFullCloseEol}`
                  : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
                dispatchDirectRaw(rawT, line, level);
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  msgStr,
                  "",
                  "",
                  als,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(msgStr, als);
                return;
              }
              emitFallback(msgStr);
            };
            break;
          case 1:
            emitter = (msg: unknown, v0?: unknown) => {
              if (mode === 0) return;
              const msgStr = typeof msg === "string" ? msg : String(msg);
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                const line = isCleanJsonString(msgStr)
                  ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${directCloseEol}`
                  : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${directCloseEol}`;
                dispatchDirectRaw(rawT, line, level);
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  msgStr,
                  f0(v0),
                  "",
                  als,
                  v0,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(msgStr, als, v0);
                return;
              }
              emitFallback(msgStr, v0);
            };
            break;
          case 2:
            emitter = (msg: unknown, v0?: unknown, v1?: unknown) => {
              if (mode === 0) return;
              const msgStr = typeof msg === "string" ? msg : String(msg);
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                const line = isCleanJsonString(msgStr)
                  ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${directCloseEol}`
                  : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${directCloseEol}`;
                dispatchDirectRaw(rawT, line, level);
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  msgStr,
                  `${f0(v0)}${f1(v1)}`,
                  "",
                  als,
                  v0,
                  v1,
                  undefined,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(msgStr, als, v0, v1);
                return;
              }
              emitFallback(msgStr, v0, v1);
            };
            break;
          case 3:
            emitter = (msg: unknown, v0?: unknown, v1?: unknown, v2?: unknown) => {
              if (mode === 0) return;
              const msgStr = typeof msg === "string" ? msg : String(msg);
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                const line = isCleanJsonString(msgStr)
                  ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${f2(v2)}${directCloseEol}`
                  : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${f2(v2)}${directCloseEol}`;
                dispatchDirectRaw(rawT, line, level);
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  msgStr,
                  `${f0(v0)}${f1(v1)}${f2(v2)}`,
                  "",
                  als,
                  v0,
                  v1,
                  v2,
                  undefined,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(msgStr, als, v0, v1, v2);
                return;
              }
              emitFallback(msgStr, v0, v1, v2);
            };
            break;
          case 4:
            emitter = (msg: unknown, v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown) => {
              if (mode === 0) return;
              const msgStr = typeof msg === "string" ? msg : String(msg);
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                const line = isCleanJsonString(msgStr)
                  ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${directCloseEol}`
                  : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${directCloseEol}`;
                dispatchDirectRaw(rawT, line, level);
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  msgStr,
                  `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`,
                  "",
                  als,
                  v0,
                  v1,
                  v2,
                  v3,
                  undefined,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(msgStr, als, v0, v1, v2, v3);
                return;
              }
              emitFallback(msgStr, v0, v1, v2, v3);
            };
            break;
          default:
            emitter = (
              msg: unknown,
              v0?: unknown,
              v1?: unknown,
              v2?: unknown,
              v3?: unknown,
              v4?: unknown,
            ) => {
              if (mode === 0) return;
              const msgStr = typeof msg === "string" ? msg : String(msg);
              const als = state.useAsyncContext ? getLogContext() : undefined;
              if (mode === 1 && als === undefined) {
                const line = isCleanJsonString(msgStr)
                  ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}${directCloseEol}`
                  : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}${directCloseEol}`;
                dispatchDirectRaw(rawT, line, level);
                return;
              }
              if (mode <= 2) {
                emitExactDirect(
                  msgStr,
                  `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`,
                  "",
                  als,
                  v0,
                  v1,
                  v2,
                  v3,
                  v4,
                );
                return;
              }
              if (mode === 3) {
                emitEntryFast(msgStr, als, v0, v1, v2, v3, v4);
                return;
              }
              emitFallback(msgStr, v0, v1, v2, v3, v4);
            };
            break;
        }
      } else if (hasFixedMessage) {
        // 含 error 或 header 槽位（len <= 5）：无 rest 数组、无临时结果对象，并直接内联 mode === 1 && als === undefined
        emitter = (v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown, v4?: unknown) => {
          if (mode === 0) return;
          const als = state.useAsyncContext ? getLogContext() : undefined;
          if (mode === 1 && als === undefined) {
            const hdr = hasHeaderSlot
              ? tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined)
              : staticHeaderJson;
            if (hdr === undefined) {
              emitFallback(fixedMessage, v0, v1, v2, v3, v4);
              return;
            }
            const dyn =
              len === 1
                ? f0(v0)
                : len === 2
                  ? `${f0(v0)}${f1(v1)}`
                  : len === 3
                    ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                    : len === 4
                      ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                      : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
            const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
            dispatchDirectRaw(
              rawT,
              `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`,
              level,
            );
            return;
          }
          if (mode <= 2) {
            const dyn =
              len === 1
                ? f0(v0)
                : len === 2
                  ? `${f0(v0)}${f1(v1)}`
                  : len === 3
                    ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                    : len === 4
                      ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                      : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
            const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
            if (!hasHeaderSlot) {
              emitExactDirect(fixedMessage, dyn, errJson, als, v0, v1, v2, v3, v4);
              return;
            }
            if (als === undefined) {
              const hdr = tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined);
              if (hdr === undefined) {
                emitFallback(fixedMessage, v0, v1, v2, v3, v4);
                return;
              }
              emitDirectLine(
                dt,
                level,
                `${readJsonTimestampPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
              );
              return;
            }
            const built = tryBuildAlsForDirect(als);
            if (built === undefined) {
              emitFallback(fixedMessage, v0, v1, v2, v3, v4);
              return;
            }
            const resolved = resolveHeaderFields(
              built.event,
              built.pkg,
              built.traceId,
              built.spanId,
              built.requestId,
              v0,
              v1,
              v2,
              v3,
              v4,
              undefined,
            );
            if (resolved === undefined) {
              emitFallback(fixedMessage, v0, v1, v2, v3, v4);
              return;
            }
            const body = state.hasBase
              ? `${staticBusinessJson}${built.alsOut}${dyn}`
              : `${built.alsOut}${staticBusinessJson}${dyn}`;
            if (mode === 1) {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${resolved.hdr}${body}${errJson}${directCloseEol}`,
                level,
              );
            } else {
              emitDirectLine(
                dt,
                level,
                `${readJsonTimestampPrefix(level)}${fixedMsgPart}${resolved.hdr}${body}${errJson}}`,
              );
            }
            return;
          }
          if (mode === 3) {
            emitEntryFast(fixedMessage, als, v0, v1, v2, v3, v4);
            return;
          }
          emitFallback(fixedMessage, v0, v1, v2, v3, v4);
        };
      } else {
        emitter = (
          msg: unknown,
          v0?: unknown,
          v1?: unknown,
          v2?: unknown,
          v3?: unknown,
          v4?: unknown,
        ) => {
          if (mode === 0) return;
          const msgStr = typeof msg === "string" ? msg : String(msg);
          const als = state.useAsyncContext ? getLogContext() : undefined;
          if (mode === 1 && als === undefined) {
            const hdr = hasHeaderSlot
              ? tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined)
              : staticHeaderJson;
            if (hdr === undefined) {
              emitFallback(msgStr, v0, v1, v2, v3, v4);
              return;
            }
            const dyn =
              len === 1
                ? f0(v0)
                : len === 2
                  ? `${f0(v0)}${f1(v1)}`
                  : len === 3
                    ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                    : len === 4
                      ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                      : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
            const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
            const line = isCleanJsonString(msgStr)
              ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}"${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`
              : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`;
            dispatchDirectRaw(rawT, line, level);
            return;
          }
          if (mode <= 2) {
            const dyn =
              len === 1
                ? f0(v0)
                : len === 2
                  ? `${f0(v0)}${f1(v1)}`
                  : len === 3
                    ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                    : len === 4
                      ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                      : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
            const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
            if (!hasHeaderSlot) {
              emitExactDirect(msgStr, dyn, errJson, als, v0, v1, v2, v3, v4);
              return;
            }
            const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
            if (als === undefined) {
              const hdr = tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined);
              if (hdr === undefined) {
                emitFallback(msgStr, v0, v1, v2, v3, v4);
                return;
              }
              emitDirectLine(
                dt,
                level,
                `${readJsonTimestampPrefix(level)}${msgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
              );
              return;
            }
            const built = tryBuildAlsForDirect(als);
            if (built === undefined) {
              emitFallback(msgStr, v0, v1, v2, v3, v4);
              return;
            }
            const resolved = resolveHeaderFields(
              built.event,
              built.pkg,
              built.traceId,
              built.spanId,
              built.requestId,
              v0,
              v1,
              v2,
              v3,
              v4,
              undefined,
            );
            if (resolved === undefined) {
              emitFallback(msgStr, v0, v1, v2, v3, v4);
              return;
            }
            const body = state.hasBase
              ? `${staticBusinessJson}${built.alsOut}${dyn}`
              : `${built.alsOut}${staticBusinessJson}${dyn}`;
            if (mode === 1) {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefix(level)}${msgPart}${resolved.hdr}${body}${errJson}${directCloseEol}`,
                level,
              );
            } else {
              emitDirectLine(
                dt,
                level,
                `${readJsonTimestampPrefix(level)}${msgPart}${resolved.hdr}${body}${errJson}}`,
              );
            }
            return;
          }
          if (mode === 3) {
            emitEntryFast(msgStr, als, v0, v1, v2, v3, v4);
            return;
          }
          emitFallback(msgStr, v0, v1, v2, v3, v4);
        };
      }
    } else {
      const formatSlotsLoop = (vals: readonly unknown[]): { dyn: string; errJson: string } => {
        let dyn = "";
        let errJson = "";
        for (let i = 0; i < len; i++) {
          const val = vals[i];
          if (val === undefined) continue;
          if (i === errorSlotIndex) {
            errJson = serializeTemplateError(val);
            continue;
          }
          if (
            i === eventSlotIndex ||
            i === traceIdSlotIndex ||
            i === spanIdSlotIndex ||
            i === requestIdSlotIndex
          ) {
            continue;
          }
          dyn += slotFormatters[i]!(val);
        }
        return { dyn, errJson };
      };

      if (hasFixedMessage) {
        emitter = (...vals: unknown[]) => {
          if (mode === 0) return;
          const als = state.useAsyncContext ? getLogContext() : undefined;
          if (mode === 1 || mode === 2) {
            const { dyn, errJson } = formatSlotsLoop(vals);
            if (als === undefined) {
              const hdr = hasHeaderSlot
                ? tryBuildHeaderJsonDirect(
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    vals,
                  )
                : staticHeaderJson;
              if (hdr === undefined) {
                emitFallback(
                  fixedMessage,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  vals,
                );
                return;
              }
              if (mode === 1) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`,
                  level,
                );
              } else {
                emitDirectLine(
                  dt,
                  level,
                  `${readJsonTimestampPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
                );
              }
              return;
            }
            const built = tryBuildAlsForDirect(als);
            if (built === undefined) {
              emitFallback(
                fixedMessage,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                vals,
              );
              return;
            }
            let hdr = built.hdr;
            if (hasHeaderSlot) {
              const resolved = resolveHeaderFields(
                built.event,
                built.pkg,
                built.traceId,
                built.spanId,
                built.requestId,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                vals,
              );
              if (resolved === undefined) {
                emitFallback(
                  fixedMessage,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  vals,
                );
                return;
              }
              hdr = resolved.hdr;
            }
            const body = state.hasBase
              ? `${staticBusinessJson}${built.alsOut}${dyn}`
              : `${built.alsOut}${staticBusinessJson}${dyn}`;
            if (mode === 1) {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${hdr}${body}${errJson}${directCloseEol}`,
                level,
              );
            } else {
              emitDirectLine(
                dt,
                level,
                `${readJsonTimestampPrefix(level)}${fixedMsgPart}${hdr}${body}${errJson}}`,
              );
            }
            return;
          }
          if (mode === 3) {
            emitEntryFast(
              fixedMessage,
              als,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              vals,
            );
            return;
          }
          emitFallback(fixedMessage, undefined, undefined, undefined, undefined, undefined, vals);
        };
      } else {
        emitter = (msg: unknown, ...vals: unknown[]) => {
          if (mode === 0) return;
          const msgStr = typeof msg === "string" ? msg : String(msg);
          const als = state.useAsyncContext ? getLogContext() : undefined;
          if (mode === 1 || mode === 2) {
            const { dyn, errJson } = formatSlotsLoop(vals);
            const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
            if (als === undefined) {
              const hdr = hasHeaderSlot
                ? tryBuildHeaderJsonDirect(
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    vals,
                  )
                : staticHeaderJson;
              if (hdr === undefined) {
                emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
                return;
              }
              if (mode === 1) {
                dispatchDirectRaw(
                  rawT,
                  `${getCachedTimestampJsonPrefix(level)}${msgPart}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`,
                  level,
                );
              } else {
                emitDirectLine(
                  dt,
                  level,
                  `${readJsonTimestampPrefix(level)}${msgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
                );
              }
              return;
            }
            const built = tryBuildAlsForDirect(als);
            if (built === undefined) {
              emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
              return;
            }
            let hdr = built.hdr;
            if (hasHeaderSlot) {
              const resolved = resolveHeaderFields(
                built.event,
                built.pkg,
                built.traceId,
                built.spanId,
                built.requestId,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                vals,
              );
              if (resolved === undefined) {
                emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
                return;
              }
              hdr = resolved.hdr;
            }
            const body = state.hasBase
              ? `${staticBusinessJson}${built.alsOut}${dyn}`
              : `${built.alsOut}${staticBusinessJson}${dyn}`;
            if (mode === 1) {
              dispatchDirectRaw(
                rawT,
                `${getCachedTimestampJsonPrefix(level)}${msgPart}${hdr}${body}${errJson}${directCloseEol}`,
                level,
              );
            } else {
              emitDirectLine(
                dt,
                level,
                `${readJsonTimestampPrefix(level)}${msgPart}${hdr}${body}${errJson}}`,
              );
            }
            return;
          }
          if (mode === 3) {
            emitEntryFast(msgStr, als, undefined, undefined, undefined, undefined, undefined, vals);
            return;
          }
          emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
        };
      }
    }

    Object.defineProperty(emitter, REBIND_METHODS, {
      value: rebindTemplate,
      enumerable: false,
    });
    state.instances.add(new WeakRef(emitter as unknown as Rebindable));
    rebindTemplate();
    return emitter;
  };

  const close = async (): Promise<void> => {
    if (state.closing) return state.closing;
    state.closed = true;
    state.version++;
    rebindAll(state);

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
      if (typeof packageName !== "string" || packageName.trim().length === 0) {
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

  const rebind = (): void => {
    syncLevelCache();
    const canFastDirect =
      directRawTransport !== undefined &&
      state.contextProviders.length === 0 &&
      !cachedHasPackageLevels;

    const mutable = instance as {
      debug: StructuredLogger["debug"];
      info: StructuredLogger["info"];
      warn: StructuredLogger["warn"];
      error: StructuredLogger["error"];
    };

    mutable.debug =
      state.closed || (10 < cachedMinWeight && !cachedHasPackageLevels)
        ? noop
        : canFastDirect && 10 >= directTransportMinWeight
          ? fastDirectDebug
          : gatedDebug;
    mutable.info =
      state.closed || (20 < cachedMinWeight && !cachedHasPackageLevels)
        ? noop
        : canFastDirect && 20 >= directTransportMinWeight
          ? fastDirectInfo
          : gatedInfo;
    mutable.warn =
      state.closed || (30 < cachedMinWeight && !cachedHasPackageLevels)
        ? noop
        : canFastDirect && 30 >= directTransportMinWeight
          ? fastDirectWarn
          : gatedWarn;
    mutable.error =
      state.closed || (40 < cachedMinWeight && !cachedHasPackageLevels)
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

  state.instances.add(new WeakRef(instance as unknown as Rebindable));
  rebind();

  return instance;
}
