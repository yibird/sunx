import { EMPTY_CONTEXT } from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import type { CollisionStrategy, LogEntry, LogFormat } from "../types.ts";
import { RESERVED_SET, resolveCollisionOptions, buildFlatRecord } from "./record.ts";
import { safeJsonStringify } from "./json.ts";
import { isArray, isBoolean, isNonEmptyString, isNumber, isString } from "@sunxjs/core/internal";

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
  if (isString(value)) {
    return isBarePrettyToken(value) ? value : safeJsonStringify(value);
  }
  if (isNumber(value) || isBoolean(value) || value === null) {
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
  const name = isString(record.name) ? record.name : "Error";
  const message = isString(record.message) ? record.message : "";
  const code = isString(record.code) ? ` [${record.code}]` : "";
  const lines: string[] = [];

  if (isNonEmptyString(record.stack)) {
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

  if (isArray(record.errors) && record.errors.length > 0) {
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
