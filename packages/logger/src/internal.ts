import type { ActiveLogLevel } from "./levels.ts";

/**
 * 校验可信请求 ID：仅允许 1–128 位无控制字符、无空白的可打印 ASCII，
 * 防止 HTTP/邮件响应头拆分（CRLF 注入）与日志伪造。
 */
export const SAFE_REQUEST_ID_RE = /^[\x21-\x7E]{1,128}$/;

/** @internal 标记预序列化好的静态业务 JSON 片段（如 `,"service":"orders","env":"prod"`）。 */
export const PRE_SERIALIZED_JSON_FIELDS = Symbol("sunx.logger.preSerializedJsonFields");

/** @internal 标记由内置 `jsonFormat()` 返回的标准扁平 JSON 格式化器及其冲突配置。 */
export const DEFAULT_JSON_FORMAT_BRAND = Symbol("sunx.logger.defaultJsonFormat");

/** @internal 传输器零 `LogEntry` 分配直写钩子（不含 EOL）。 */
export const INTERNAL_DIRECT_WRITE = Symbol("sunx.logger.directWrite");

/** @internal 传输器零 `LogEntry`、零二次 EOL 拼接直写钩子（调用方已附带 EOL）。 */
export const INTERNAL_DIRECT_WRITE_RAW = Symbol("sunx.logger.directWriteRaw");

/** @internal 传输器当前配置的行尾 EOL 字符串，供融合快速路径预烘焙 `}\n`。 */
export const INTERNAL_TRANSPORT_EOL = Symbol("sunx.logger.transportEol");

/** @internal 传输器提供的同步零分支直写函数（已附带 EOL，保证同步返回且永不返回 Promise）。 */
export const INTERNAL_SYNC_RAW_WRITER = Symbol("sunx.logger.syncRawWriter");

let lastTimestampMs = -1;
let lastTimestampIso = "";
let cachedPrefixDebug = "";
let cachedPrefixInfo = "";
let cachedPrefixWarn = "";
let cachedPrefixError = "";
let cachedPrefixDebugQ = "";
let cachedPrefixInfoQ = "";
let cachedPrefixWarnQ = "";
let cachedPrefixErrorQ = "";

// 微任务失效的 Tick 级时钟缓存：同一同步突发内最多每 64 次调用才探测一次 Date.now()，
// 并在微任务队列排空时自动失效，保证任何 await/I/O/定时器回调均获取新鲜时间戳。
let clockFresh = false;
let tickReads = 0;

function invalidateClock(): void {
  clockFresh = false;
  tickReads = 0;
}

function refreshClock(): void {
  const now = Date.now();
  if (now !== lastTimestampMs) {
    lastTimestampMs = now;
    const iso = new Date(now).toISOString();
    lastTimestampIso = iso;
    const base = `{"timestamp":"${iso}","level":"`;
    cachedPrefixDebug = `${base}debug","message":`;
    cachedPrefixInfo = `${base}info","message":`;
    cachedPrefixWarn = `${base}warn","message":`;
    cachedPrefixError = `${base}error","message":`;
    cachedPrefixDebugQ = `${base}debug","message":"`;
    cachedPrefixInfoQ = `${base}info","message":"`;
    cachedPrefixWarnQ = `${base}warn","message":"`;
    cachedPrefixErrorQ = `${base}error","message":"`;
  }
  clockFresh = true;
  tickReads = 63;
  queueMicrotask(invalidateClock);
}

/** @internal 微任务失效 + 毫秒级缓存的默认 ISO 8601 UTC 时间戳。 */
export function defaultTimestamp(): string {
  if (!clockFresh) {
    refreshClock();
  } else if (--tickReads === 0) {
    clockFresh = false;
  }
  return lastTimestampIso;
}

/** @internal 读取缓存的 `{"timestamp":"...","level":"<level>","message":` JSON 前缀。 */
export function getCachedTimestampJsonPrefix(level: ActiveLogLevel): string {
  if (!clockFresh) {
    refreshClock();
  } else if (--tickReads === 0) {
    clockFresh = false;
  }
  if (level === "info") return cachedPrefixInfo;
  if (level === "warn") return cachedPrefixWarn;
  if (level === "error") return cachedPrefixError;
  return cachedPrefixDebug;
}

/** @internal 读取预带左引号的 `{"timestamp":"...","level":"<level>","message":"` JSON 前缀。 */
export function getCachedTimestampJsonPrefixQ(level: ActiveLogLevel): string {
  if (!clockFresh) {
    refreshClock();
  } else if (--tickReads === 0) {
    clockFresh = false;
  }
  if (level === "info") return cachedPrefixInfoQ;
  if (level === "warn") return cachedPrefixWarnQ;
  if (level === "error") return cachedPrefixErrorQ;
  return cachedPrefixDebugQ;
}

/** @internal 若传入时间戳命中最近毫秒默认 ISO 字符串，返回对应缓存 JSON 前缀，否则返回 `undefined`。 */
export function getDefaultJsonPrefixIfMatch(
  timestamp: string,
  level: ActiveLogLevel,
): string | undefined {
  if (timestamp !== lastTimestampIso) return undefined;
  if (level === "info") return cachedPrefixInfo;
  if (level === "warn") return cachedPrefixWarn;
  if (level === "error") return cachedPrefixError;
  return cachedPrefixDebug;
}

/**
 * 安全写入普通对象属性：
 * - 普通键直接赋值以保持 JSC/V8 fast-property 内联缓存（IC）；
 * - 仅对 `"__proto__"` 回退到 `Object.defineProperty`，防止原型污染。
 */
export function setProp<V = unknown>(target: Record<string, V>, key: string, value: V): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/** 大小写不敏感查找字符串头。 */
export function getHeaderIgnoreCase(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (Object.hasOwn(headers, name)) return headers[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return headers[key];
    }
  }
  return undefined;
}

/** 大小写不敏感判断字典中是否已存在指定头名。 */
export function hasHeaderIgnoreCase(
  headers: Readonly<Record<string, string>>,
  name: string,
): boolean {
  return getHeaderIgnoreCase(headers, name) !== undefined;
}

/** 共享冻结空上下文字典，供无业务字段日志零分配复用，并在格式化器中 `===` 常数时间短路。 */
export const EMPTY_CONTEXT: Readonly<Record<string, unknown>> = Object.freeze({});

/** 判断对象是否包含任意自有可枚举属性（避免分配 `Object.keys()` 数组）。 */
export function hasOwnKeys(record: Readonly<Record<string, unknown>>): boolean {
  if (record === EMPTY_CONTEXT) return false;
  for (const key in record) {
    if (Object.hasOwn(record, key)) return true;
  }
  return false;
}
