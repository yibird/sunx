import {
  DEFAULT_JSON_FORMAT_BRAND,
  EMPTY_CONTEXT,
  getDefaultJsonPrefixIfMatch,
  PRE_SERIALIZED_JSON_FIELDS,
} from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import type { CollisionStrategy, LogEntry, LogFormat } from "../types.ts";
import { RESERVED_SET, resolveCollisionOptions, buildFlatRecord } from "./record.ts";

/** 扁平 JSON 格式化器选项。 */
export interface JsonFormatOptions {
  /**
   * 当业务上下文键名与保留顶层字段（`timestamp`/`level`/`message`/`event`/`package`/`traceId`/`spanId`/`requestId`/`error`）冲突时的策略：
   * - `"prefix"`（默认）：保留框架顶层字段，并将冲突业务字段以 `collisionPrefix`（默认 `"ctx_"`）重命名展开；
   * - `"drop"`：保留框架顶层字段，直接丢弃冲突业务字段。
   */
  readonly collisionStrategy?: CollisionStrategy;
  /** `collisionStrategy: "prefix"` 时使用的冲突字段前缀，默认 `"ctx_"`。 */
  readonly collisionPrefix?: string;
}

/** 带兜底保护的 `JSON.stringify`：处理自定义 Filter 后期注入的 `BigInt` 或循环引用，绝不抛错。 */
export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (_key, current: unknown) => {
      if (typeof current === "bigint") return current.toString();
      if (typeof current === "object" && current !== null) {
        if (seen.has(current)) return "[Circular]";
        seen.add(current);
      }
      return current;
    });
  }
}

/**
 * @internal 判断字符串是否无需 JSON 转义（放行合法 BMP Unicode，如中文/拉丁扩展）；
 * 仅当包含控制字符、`"`、`\` 或 UTF-16 代理项（可能为孤立代理项）时返回 `false`。
 */
export function isCleanJsonString(str: string): boolean {
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return false;
    }
  }
  return true;
}

/**
 * @internal 零逃逸可打印字符串快速 JSON 引号包装；
 * 仅当包含控制字符、`"`、`\` 或 UTF-16 代理项时回退 C++ `JSON.stringify`。
 */
export function fastJsonString(str: string): string {
  return isCleanJsonString(str) ? `"${str}"` : JSON.stringify(str);
}

/** 有界属性名 JSON 前缀缓存（`key` -> `,"key":`），消除重复扫描固定业务键名与多余绳索拼接节点。 */
const SAFE_JSON_KEY_PREFIX = new Map<string, string>();

/** @internal 获取带缓存的 JSON 字段键前缀（`,"key":`）。 */
export function fastJsonKeyPrefix(key: string): string {
  const hit = SAFE_JSON_KEY_PREFIX.get(key);
  if (hit !== undefined) return hit;
  const prefix = `,${fastJsonString(key)}:`;
  if (SAFE_JSON_KEY_PREFIX.size < 4096) {
    SAFE_JSON_KEY_PREFIX.set(key, prefix);
  }
  return prefix;
}

/** @internal 快速 JSON 值序列化（不含 `undefined`/`function`/`symbol`）。 */
export function fastJsonValue(value: unknown): string | undefined {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "string") return fastJsonString(value as string);
  if (t === "number") return Number.isFinite(value as number) ? String(value as number) : "null";
  if (t === "boolean") return (value as boolean) ? "true" : "false";
  if (t === "undefined" || t === "function" || t === "symbol") return undefined;
  if (t === "bigint") return `"${(value as bigint).toString()}"`;
  return safeJsonStringify(value);
}

/**
 * 生产级单行扁平 NDJSON 格式化器。
 * 保留字段始终位于固定顺序且受冲突保护，最利于 Loki / Elasticsearch / ClickHouse / Datadog 直接索引。
 */
export function jsonFormat(options: JsonFormatOptions = {}): LogFormat {
  const { strategy, prefix } = resolveCollisionOptions(
    options.collisionStrategy,
    options.collisionPrefix,
  );

  // 单条目自定义时间戳前缀缓存（defaultTimestamp 走全局共享毫秒缓存）。
  let lastCustomTs = "";
  let customDebugPrefix = "";
  let customInfoPrefix = "";
  let customWarnPrefix = "";
  let customErrorPrefix = "";

  const getHeaderPrefix = (timestamp: string, level: ActiveLogLevel): string => {
    const shared = getDefaultJsonPrefixIfMatch(timestamp, level);
    if (shared !== undefined) return shared;
    if (timestamp !== lastCustomTs) {
      lastCustomTs = timestamp;
      const base = `{"timestamp":${fastJsonString(timestamp)},"level":"`;
      customDebugPrefix = `${base}debug","message":`;
      customInfoPrefix = `${base}info","message":`;
      customWarnPrefix = `${base}warn","message":`;
      customErrorPrefix = `${base}error","message":`;
    }
    if (level === "info") return customInfoPrefix;
    if (level === "warn") return customWarnPrefix;
    if (level === "error") return customErrorPrefix;
    return customDebugPrefix;
  };

  const formatter: LogFormat = (entry: LogEntry): string => {
    if (entry.collisions !== undefined) {
      return safeJsonStringify(buildFlatRecord(entry, strategy, prefix));
    }
    let out = `${getHeaderPrefix(entry.timestamp, entry.level)}${isCleanJsonString(entry.message) ? `"${entry.message}"` : JSON.stringify(entry.message)}`;
    if (entry.event !== undefined) {
      out += isCleanJsonString(entry.event)
        ? `,"event":"${entry.event}"`
        : `,"event":${JSON.stringify(entry.event)}`;
    }
    if (entry.package !== undefined) {
      out += isCleanJsonString(entry.package)
        ? `,"package":"${entry.package}"`
        : `,"package":${JSON.stringify(entry.package)}`;
    }
    if (entry.traceId !== undefined) {
      out += isCleanJsonString(entry.traceId)
        ? `,"traceId":"${entry.traceId}"`
        : `,"traceId":${JSON.stringify(entry.traceId)}`;
    }
    if (entry.spanId !== undefined) {
      out += isCleanJsonString(entry.spanId)
        ? `,"spanId":"${entry.spanId}"`
        : `,"spanId":${JSON.stringify(entry.spanId)}`;
    }
    if (entry.requestId !== undefined) {
      out += isCleanJsonString(entry.requestId)
        ? `,"requestId":"${entry.requestId}"`
        : `,"requestId":${JSON.stringify(entry.requestId)}`;
    }

    const ctx = entry.context;
    if (ctx !== EMPTY_CONTEXT) {
      const preSerialized = (ctx as Record<symbol, string | undefined>)[PRE_SERIALIZED_JSON_FIELDS];
      if (preSerialized !== undefined) {
        out += preSerialized;
      } else {
        for (const key in ctx) {
          if (!Object.hasOwn(ctx, key)) continue;
          const val = ctx[key];
          if (val === undefined) continue;
          if (key.length >= 5 && key.length <= 9 && RESERVED_SET.has(key)) {
            return safeJsonStringify(buildFlatRecord(entry, strategy, prefix));
          }
          if (typeof val === "string") {
            const kp = fastJsonKeyPrefix(key);
            out += isCleanJsonString(val) ? `${kp}"${val}"` : `${kp}${JSON.stringify(val)}`;
          } else {
            const serialized = fastJsonValue(val);
            if (serialized !== undefined) {
              out += fastJsonKeyPrefix(key) + serialized;
            }
          }
        }
      }
    }

    if (entry.error !== undefined) {
      const serializedErr = fastJsonValue(entry.error);
      if (serializedErr !== undefined) {
        out += `,"error":${serializedErr}`;
      }
    }

    return `${out}}`;
  };

  Object.defineProperty(formatter, DEFAULT_JSON_FORMAT_BRAND, {
    value: { strategy, prefix },
    enumerable: false,
  });

  return formatter;
}
