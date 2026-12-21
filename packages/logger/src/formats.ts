import { LoggerConfigurationError } from "./errors.ts";
import {
  DEFAULT_JSON_FORMAT_BRAND,
  EMPTY_CONTEXT,
  getDefaultJsonPrefixIfMatch,
  PRE_SERIALIZED_JSON_FIELDS,
  setProp,
} from "./internal.ts";
import type { ActiveLogLevel } from "./levels.ts";
import {
  RESERVED_LOG_FIELDS,
  type CollisionStrategy,
  type LogEntry,
  type LogFormat,
} from "./types.ts";

const RESERVED_SET: ReadonlySet<string> = new Set<string>(RESERVED_LOG_FIELDS);
const DEFAULT_COLLISION_PREFIX = "ctx_";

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

/** 面向开发终端的彩色 Pretty 格式化器选项。 */
export interface PrettyFormatOptions {
  /** 是否输出 ANSI 颜色；缺省时依据 `process.stdout?.isTTY` 与 `NO_COLOR` 环境变量自动检测。 */
  readonly colors?: boolean;
  /** 时间展示格式：`"time"`（`HH:MM:SS.mmm`，默认）、`"iso"` 或 `"none"`。 */
  readonly timestampFormat?: "time" | "iso" | "none";
  /** 是否显示完整 32 位 `traceId`；默认 `false` 仅展示前 8 位便于本地阅读。 */
  readonly fullTraceId?: boolean;
  /** 冲突业务字段的展示策略，与 `jsonFormat` 保持一致。 */
  readonly collisionStrategy?: CollisionStrategy;
  /** 冲突业务字段前缀，默认 `"ctx_"`。 */
  readonly collisionPrefix?: string;
}

/** 校验冲突策略与前缀选项。 */
function resolveCollisionOptions(
  strategy?: CollisionStrategy,
  prefix?: string,
): { readonly strategy: CollisionStrategy; readonly prefix: string } {
  const resolvedStrategy: CollisionStrategy = strategy ?? "prefix";
  if (resolvedStrategy !== "prefix" && resolvedStrategy !== "drop") {
    throw new LoggerConfigurationError(
      `Invalid collisionStrategy "${String(resolvedStrategy)}"; expected "prefix" or "drop".`,
    );
  }
  const resolvedPrefix = prefix ?? DEFAULT_COLLISION_PREFIX;
  if (typeof resolvedPrefix !== "string" || resolvedPrefix.length === 0) {
    throw new LoggerConfigurationError("collisionPrefix must be a non-empty string.");
  }
  return { strategy: resolvedStrategy, prefix: resolvedPrefix };
}

/** 生成不与已有键或保留字段冲突的唯一重命名键。 */
function allocateCollisionKey(
  target: Record<string, unknown>,
  originalKey: string,
  prefix: string,
): string {
  const candidate = `${prefix}${originalKey}`;
  if (!RESERVED_SET.has(candidate) && !Object.hasOwn(target, candidate)) {
    return candidate;
  }
  let suffix = 1;
  while (
    RESERVED_SET.has(`${candidate}_${suffix}`) ||
    Object.hasOwn(target, `${candidate}_${suffix}`)
  ) {
    suffix++;
  }
  return `${candidate}_${suffix}`;
}

/**
 * 将 `LogEntry` 组装为确定键序、受保留字段保护的扁平对象：
 * `timestamp`, `level`, `message`, `event`, `package`, `traceId`, `spanId`, `requestId`, ...context, ...collisions, `error`。
 */
export function buildFlatRecord(
  entry: LogEntry,
  strategy: CollisionStrategy = "prefix",
  prefix: string = DEFAULT_COLLISION_PREFIX,
): Record<string, unknown> {
  const flat: Record<string, unknown> = {
    timestamp: entry.timestamp,
    level: entry.level,
    message: entry.message,
  };
  if (entry.event !== undefined) flat.event = entry.event;
  if (entry.package !== undefined) flat.package = entry.package;
  if (entry.traceId !== undefined) flat.traceId = entry.traceId;
  if (entry.spanId !== undefined) flat.spanId = entry.spanId;
  if (entry.requestId !== undefined) flat.requestId = entry.requestId;

  let lateCollisions: Array<readonly [string, unknown]> | undefined;

  for (const key of Object.keys(entry.context)) {
    const value = entry.context[key];
    if (value === undefined) continue;
    // 防御式拦截：即使自定义 Filter 在后期往 context 注入了保留字段，也绝不允许覆盖框架顶层字段。
    if (key.length >= 5 && key.length <= 9 && RESERVED_SET.has(key)) {
      if (lateCollisions === undefined) lateCollisions = [];
      lateCollisions.push([key, value]);
      continue;
    }
    setProp(flat, key, value);
  }

  if (strategy === "prefix") {
    if (entry.collisions) {
      for (const key of Object.keys(entry.collisions)) {
        const value = entry.collisions[key];
        if (value === undefined) continue;
        const safeKey = allocateCollisionKey(flat, key, prefix);
        setProp(flat, safeKey, value);
      }
    }
    if (lateCollisions !== undefined) {
      for (const [key, value] of lateCollisions) {
        const safeKey = allocateCollisionKey(flat, key, prefix);
        setProp(flat, safeKey, value);
      }
    }
  }

  if (entry.error !== undefined) {
    flat.error = entry.error;
  }

  return flat;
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

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
} as const;

const LEVEL_LABELS: Readonly<Record<ActiveLogLevel, string>> = {
  debug: "DEBUG",
  info: "INFO ",
  warn: "WARN ",
  error: "ERROR",
};

const LEVEL_COLORS: Readonly<Record<ActiveLogLevel, string>> = {
  debug: ANSI.cyan,
  info: ANSI.green,
  warn: ANSI.yellow,
  error: ANSI.red,
};

/** 检测终端是否默认启用 ANSI 颜色（尊重 `NO_COLOR` 规范）。 */
function detectColorSupport(): boolean {
  if (typeof process === "undefined") return false;
  if (process.env?.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  return Boolean(process.stdout?.isTTY);
}

/** 从 ISO 时间戳截取本地可读的 `HH:MM:SS.mmm` 片段。 */
function formatShortTime(timestamp: string): string {
  const tIndex = timestamp.indexOf("T");
  if (tIndex !== -1 && timestamp.length >= tIndex + 13) {
    return timestamp.slice(tIndex + 1, tIndex + 13);
  }
  return timestamp;
}

function isBarePrettyToken(value: string): boolean {
  const len = value.length;
  if (len === 0 || len > 80) return false;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c <= 32 || c === 61 || c === 34 || c === 39) return false;
    if (c > 127) return /^[^\s="']+$/.test(value);
  }
  return true;
}

/** 将单个上下文字段渲染为紧凑可读的字面量。 */
function formatInlineValue(value: unknown): string {
  if (typeof value === "string") {
    return isBarePrettyToken(value) ? value : safeJsonStringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  return safeJsonStringify(value);
}

/** 渲染已序列化的错误对象（多行缩进堆栈与 `cause` 链）。 */
function formatErrorBlock(
  error: unknown,
  colorize: (code: string, text: string) => string,
  indent = "  ",
): string {
  if (typeof error !== "object" || error === null) {
    return `${indent}${colorize(ANSI.red, `error: ${formatInlineValue(error)}`)}`;
  }
  const record = error as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "Error";
  const message = typeof record.message === "string" ? record.message : "";
  const code = typeof record.code === "string" ? ` [${record.code}]` : "";
  const lines: string[] = [];

  if (typeof record.stack === "string" && record.stack.length > 0) {
    const stackLines = record.stack.split("\n");
    lines.push(`${indent}${colorize(ANSI.red, `${name}${code}: ${message}`)}`);
    for (let i = 1; i < stackLines.length; i++) {
      lines.push(`${indent}${colorize(ANSI.dim, stackLines[i]!)}`);
    }
  } else {
    lines.push(`${indent}${colorize(ANSI.red, `${name}${code}: ${message}`)}`);
  }

  if (record.cause !== undefined) {
    lines.push(`${indent}${colorize(ANSI.dim, "Caused by:")}`);
    lines.push(formatErrorBlock(record.cause, colorize, `${indent}  `));
  }

  if (Array.isArray(record.errors) && record.errors.length > 0) {
    lines.push(`${indent}${colorize(ANSI.dim, `Errors (${record.errors.length}):`)}`);
    for (const item of record.errors) {
      lines.push(formatErrorBlock(item, colorize, `${indent}  `));
    }
  }

  return lines.join("\n");
}

/**
 * 面向本地开发环境的 ANSI 彩色 Pretty 格式化器。
 * 展示时间、级别徽章、`[package]`、短/完整 `traceId`、消息、关键上下文字段与缩进错误堆栈。
 */
export function prettyFormat(options: PrettyFormatOptions = {}): LogFormat {
  const useColors = options.colors ?? detectColorSupport();
  const timestampFormat = options.timestampFormat ?? "time";
  const fullTraceId = options.fullTraceId ?? false;
  const { strategy, prefix } = resolveCollisionOptions(
    options.collisionStrategy,
    options.collisionPrefix,
  );

  const colorize = useColors
    ? (code: string, text: string) => `${code}${text}${ANSI.reset}`
    : (_code: string, text: string) => text;

  const levelBadges: Readonly<Record<ActiveLogLevel, string>> = {
    debug: colorize(`${ANSI.bold}${LEVEL_COLORS.debug}`, LEVEL_LABELS.debug),
    info: colorize(`${ANSI.bold}${LEVEL_COLORS.info}`, LEVEL_LABELS.info),
    warn: colorize(`${ANSI.bold}${LEVEL_COLORS.warn}`, LEVEL_LABELS.warn),
    error: colorize(`${ANSI.bold}${LEVEL_COLORS.error}`, LEVEL_LABELS.error),
  };

  const keyPrefixCache = new Map<string, string>();
  const getKeyPrefix = (key: string): string => {
    const hit = keyPrefixCache.get(key);
    if (hit !== undefined) return hit;
    const formatted = ` ${colorize(ANSI.cyan, key)}=`;
    if (keyPrefixCache.size < 4096) {
      keyPrefixCache.set(key, formatted);
    }
    return formatted;
  };

  let lastTs = "";
  let lastTsFormatted = "";

  return (entry: LogEntry): string => {
    let header = "";

    if (timestampFormat === "time") {
      if (entry.timestamp !== lastTs) {
        lastTs = entry.timestamp;
        lastTsFormatted = `${colorize(ANSI.gray, formatShortTime(entry.timestamp))} `;
      }
      header = lastTsFormatted;
    } else if (timestampFormat === "iso") {
      if (entry.timestamp !== lastTs) {
        lastTs = entry.timestamp;
        lastTsFormatted = `${colorize(ANSI.gray, entry.timestamp)} `;
      }
      header = lastTsFormatted;
    }

    header += levelBadges[entry.level];

    if (entry.package) {
      header += ` ${colorize(ANSI.magenta, `[${entry.package}]`)}`;
    }

    if (entry.traceId) {
      const displayTrace = fullTraceId ? entry.traceId : entry.traceId.slice(0, 8);
      header += ` ${colorize(ANSI.dim, `[trace:${displayTrace}]`)}`;
    } else if (entry.requestId) {
      const displayReq =
        entry.requestId.length > 12 ? entry.requestId.slice(0, 12) : entry.requestId;
      header += ` ${colorize(ANSI.dim, `[req:${displayReq}]`)}`;
    }

    header += ` ${entry.message}`;

    // 展开 event 与剩余业务字段（受同样的保留键冲突保护；单字符串拼接避免 parts[]/kvPairs[] 分配）。
    let kvOut = "";
    let usedFallback = false;
    if (entry.collisions === undefined) {
      if (entry.event !== undefined) {
        kvOut += `${getKeyPrefix("event")}${formatInlineValue(entry.event)}`;
      }
      if (entry.requestId !== undefined && entry.traceId) {
        kvOut += `${getKeyPrefix("requestId")}${formatInlineValue(entry.requestId)}`;
      }
      const ctx = entry.context;
      if (ctx !== EMPTY_CONTEXT) {
        for (const key in ctx) {
          if (!Object.hasOwn(ctx, key)) continue;
          const val = ctx[key];
          if (val === undefined) continue;
          if (key.length >= 5 && key.length <= 9 && RESERVED_SET.has(key)) {
            kvOut = "";
            usedFallback = true;
            break;
          }
          kvOut += `${getKeyPrefix(key)}${formatInlineValue(val)}`;
        }
      }
    } else {
      usedFallback = true;
    }

    if (usedFallback) {
      const flat = buildFlatRecord(entry, strategy, prefix);
      for (const key in flat) {
        if (!Object.hasOwn(flat, key)) continue;
        if (
          key === "timestamp" ||
          key === "level" ||
          key === "message" ||
          key === "package" ||
          key === "traceId" ||
          key === "spanId" ||
          key === "error"
        ) {
          continue;
        }
        if (key === "requestId" && !entry.traceId) {
          continue;
        }
        kvOut += `${getKeyPrefix(key)}${formatInlineValue(flat[key])}`;
      }
    }

    if (kvOut.length > 0) {
      header += kvOut;
    }

    if (entry.error === undefined) {
      return header;
    }

    return `${header}\n${formatErrorBlock(entry.error, colorize)}`;
  };
}
