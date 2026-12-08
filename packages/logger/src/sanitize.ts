import { LoggerConfigurationError } from "./errors.ts";
import { setProp } from "./internal.ts";
import { serializeError } from "./serializers.ts";
import type { LogMaskCensor, LogMaskOptions, LogSanitizeOptions } from "./types.ts";

/**
 * 内置敏感字段集合（统一归一化为小写且去除 `-` 与 `_`）。
 * 覆盖常见凭据、认证头、Cookie、支付卡号与隐私标识，同时避免对 `tokenCount` 等安全统计字段误杀。
 */
export const DEFAULT_MASK_FIELDS: readonly string[] = Object.freeze([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "token",
  "accessToken",
  "refreshToken",
  "idToken",
  "apiKey",
  "privateKey",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "creditCard",
  "cardNumber",
  "cvv",
  "cvc",
  "ssn",
  "pin",
]);

const DEFAULT_REPLACEMENT = "[REDACTED]";
const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_STRING_LENGTH = 16_384;
const DEFAULT_MAX_ARRAY_LENGTH = 100;
const DEFAULT_MAX_KEYS = 100;

/** 归一化键名用于大小写与 `-`/`_` 无关的精确敏感字段匹配。 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

/** 零分配检查键名是否含大写 ASCII、`-`、`_` 或非 ASCII 字符，纯小写安全键可直接跳过正则归一化。 */
function needsNormalize(key: string): boolean {
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if ((code >= 65 && code <= 90) || code === 45 || code === 95 || code > 127) {
      return true;
    }
  }
  return false;
}

/** 校验正整数清洗上限。 */
function assertPositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new LoggerConfigurationError(
      `Invalid sanitize.${name} "${String(value)}"; expected a positive integer.`,
    );
  }
  return value;
}

/** 去除正则表达式的有状态 `g`/`y` 标志，防止重复 `.test()` 产生 `lastIndex` 漂移。 */
function compilePattern(pattern: RegExp): RegExp {
  const flags = pattern.flags.replace(/[gy]/g, "");
  return new RegExp(pattern.source, flags);
}

/**
 * 支持 `*`（单段通配）与 `**`（零或多段通配）的迭代式路径段匹配器（线性时间、无 ReDoS 风险）。
 */
function matchPathSegments(pattern: readonly string[], segments: readonly string[]): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;

  while (si < segments.length) {
    if (pi < pattern.length && pattern[pi] === "**") {
      starPi = pi;
      starSi = si;
      pi++;
      continue;
    }
    if (pi < pattern.length && (pattern[pi] === "*" || pattern[pi] === segments[si])) {
      pi++;
      si++;
      continue;
    }
    if (starPi !== -1) {
      pi = starPi + 1;
      starSi++;
      si = starSi;
      continue;
    }
    return false;
  }

  while (pi < pattern.length && pattern[pi] === "**") {
    pi++;
  }
  return pi === pattern.length;
}

/** 编译后的单趟脱敏与清洗器。 */
export interface CompiledSanitizer {
  sanitizeRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown>;
  sanitizeValue(value: unknown, key?: string): unknown;
}

/**
 * 编译脱敏与值清洗器。
 * 单次深度优先遍历同时完成敏感字段脱敏、祖先循环引用检测、深度/长度截断与非 JSON 类型转换，
 * 既避免多次深拷贝，又确保共享引用不会被误标为 `[Circular]`。
 */
export function createSanitizer(
  maskOption: boolean | LogMaskOptions | undefined,
  sanitizeOption?: LogSanitizeOptions,
): CompiledSanitizer {
  const maxDepth = assertPositiveInt(sanitizeOption?.maxDepth, DEFAULT_MAX_DEPTH, "maxDepth");
  const maxStringLength = assertPositiveInt(
    sanitizeOption?.maxStringLength,
    DEFAULT_MAX_STRING_LENGTH,
    "maxStringLength",
  );
  const maxArrayLength = assertPositiveInt(
    sanitizeOption?.maxArrayLength,
    DEFAULT_MAX_ARRAY_LENGTH,
    "maxArrayLength",
  );
  const maxKeys = assertPositiveInt(sanitizeOption?.maxKeys, DEFAULT_MAX_KEYS, "maxKeys");

  const maskEnabled = maskOption !== false;
  const maskConfig: LogMaskOptions =
    typeof maskOption === "object" && maskOption !== null ? maskOption : {};
  const includeDefaults = maskConfig.includeDefaults ?? true;
  const replacement = maskConfig.replacement ?? DEFAULT_REPLACEMENT;
  const censor: LogMaskCensor | undefined = maskConfig.censor;

  const fieldSet = new Set<string>();
  const addMaskField = (field: string): void => {
    fieldSet.add(field);
    fieldSet.add(field.toLowerCase());
    fieldSet.add(normalizeKey(field));
  };
  if (maskEnabled) {
    if (includeDefaults) {
      for (const field of DEFAULT_MASK_FIELDS) {
        addMaskField(field);
      }
    }
    if (maskConfig.fields) {
      for (const field of maskConfig.fields) {
        if (typeof field !== "string" || field.trim().length === 0) {
          throw new LoggerConfigurationError("mask.fields entries must be non-empty strings.");
        }
        addMaskField(field);
      }
    }
  }

  const compiledPaths: readonly (readonly string[])[] =
    maskEnabled && maskConfig.paths
      ? maskConfig.paths.map((raw) => {
          if (typeof raw !== "string" || raw.trim().length === 0) {
            throw new LoggerConfigurationError("mask.paths entries must be non-empty strings.");
          }
          return raw
            .trim()
            .toLowerCase()
            .split(".")
            .filter((seg) => seg.length > 0);
        })
      : [];

  const compiledPatterns: readonly RegExp[] =
    maskEnabled && maskConfig.patterns
      ? maskConfig.patterns.map((pattern) => compilePattern(pattern))
      : [];

  const hasMaskRules =
    maskEnabled && (fieldSet.size > 0 || compiledPaths.length > 0 || compiledPatterns.length > 0);
  const trackRawPath = censor !== undefined;
  const trackLowerPath = compiledPaths.length > 0;

  const shouldMask = (key: string, lowerPathSegments: readonly string[] | undefined): boolean => {
    if (!hasMaskRules) return false;
    if (fieldSet.size > 0) {
      // 快路径：O(1) 零分配命中常见小写/精确键名；仅含大写或 `-`/`_` 时回退归一化查询。
      if (fieldSet.has(key)) return true;
      if (needsNormalize(key) && fieldSet.has(normalizeKey(key))) return true;
    }
    for (const pattern of compiledPatterns) {
      if (pattern.test(key)) return true;
    }
    if (lowerPathSegments !== undefined && compiledPaths.length > 0) {
      for (const pathPattern of compiledPaths) {
        if (matchPathSegments(pathPattern, lowerPathSegments)) return true;
      }
    }
    return false;
  };

  const applyMask = (
    value: unknown,
    pathSegments: readonly string[] | undefined,
    key: string,
  ): unknown => {
    if (!censor) return replacement;
    try {
      return censor(value, pathSegments ? pathSegments.join(".") : key, key);
    } catch {
      return replacement;
    }
  };

  const truncateString = (value: string): string => {
    if (value.length <= maxStringLength) return value;
    return `${value.slice(0, maxStringLength)}...[truncated]`;
  };

  const walk = (
    value: unknown,
    depth: number,
    pathSegments: string[] | undefined,
    lowerPathSegments: string[] | undefined,
    ancestors: WeakSet<object> | undefined,
  ): unknown => {
    if (value === null || value === undefined) return value;

    const valueType = typeof value;
    if (valueType === "string") return truncateString(value as string);
    if (valueType === "number") {
      return Number.isFinite(value as number) ? value : String(value);
    }
    if (valueType === "boolean") return value;
    if (valueType === "bigint") return (value as bigint).toString();
    if (valueType === "symbol") return (value as symbol).toString();
    if (valueType === "function") {
      const fnName = (value as { name?: string }).name;
      return fnName ? `[Function: ${fnName}]` : "[Function]";
    }

    // 处理内置特殊叶子对象类型（无需分配 WeakSet）。
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    }
    if (value instanceof RegExp) {
      return value.toString();
    }
    if (value instanceof URL) {
      return truncateString(value.href);
    }
    if (value instanceof Uint8Array) {
      return `[Binary ${value.byteLength} bytes]`;
    }
    if (ArrayBuffer.isView(value)) {
      return `[Binary ${value.byteLength} bytes]`;
    }
    if (value instanceof ArrayBuffer) {
      return `[Binary ${value.byteLength} bytes]`;
    }
    if (value instanceof Error) {
      const serialized = serializeError(value);
      return walk(serialized, depth, pathSegments, lowerPathSegments, ancestors);
    }

    const obj = value as object;
    if (ancestors !== undefined && ancestors.has(obj)) {
      return "[Circular]";
    }
    if (depth >= maxDepth) {
      return "[MaxDepth]";
    }

    // 惰性初始化祖先集合：纯原始值/日期/URL/二进制日志零 WeakSet 分配。
    const activeAncestors = ancestors ?? new WeakSet<object>();
    activeAncestors.add(obj);
    try {
      if (Array.isArray(value)) {
        const limit = Math.min(value.length, maxArrayLength);
        const result: unknown[] = new Array(limit);
        for (let i = 0; i < limit; i++) {
          if (pathSegments !== undefined || lowerPathSegments !== undefined) {
            const seg = String(i);
            if (pathSegments !== undefined) pathSegments.push(seg);
            if (lowerPathSegments !== undefined) lowerPathSegments.push(seg);
            result[i] = walk(value[i], depth + 1, pathSegments, lowerPathSegments, activeAncestors);
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            result[i] = walk(value[i], depth + 1, undefined, undefined, activeAncestors);
          }
        }
        if (value.length > maxArrayLength) {
          result.push(`...(+${value.length - maxArrayLength} more)`);
        }
        return result;
      }

      if (value instanceof Set) {
        const result: unknown[] = [];
        let count = 0;
        for (const item of value) {
          if (count >= maxArrayLength) {
            result.push(`...(+${value.size - maxArrayLength} more)`);
            break;
          }
          if (pathSegments !== undefined || lowerPathSegments !== undefined) {
            const seg = String(count);
            if (pathSegments !== undefined) pathSegments.push(seg);
            if (lowerPathSegments !== undefined) lowerPathSegments.push(seg);
            result.push(walk(item, depth + 1, pathSegments, lowerPathSegments, activeAncestors));
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            result.push(walk(item, depth + 1, undefined, undefined, activeAncestors));
          }
          count++;
        }
        return result;
      }

      if (value instanceof Map) {
        const out: Record<string, unknown> = {};
        let count = 0;
        for (const [mapKey, mapValue] of value.entries()) {
          if (count >= maxKeys) {
            out["...truncatedKeys"] = value.size - maxKeys;
            break;
          }
          const keyStr = String(mapKey);
          if (pathSegments !== undefined) pathSegments.push(keyStr);
          if (lowerPathSegments !== undefined) lowerPathSegments.push(keyStr.toLowerCase());
          const sanitized = shouldMask(keyStr, lowerPathSegments)
            ? applyMask(mapValue, pathSegments, keyStr)
            : walk(mapValue, depth + 1, pathSegments, lowerPathSegments, activeAncestors);
          if (pathSegments !== undefined) pathSegments.pop();
          if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          setProp(out, keyStr, sanitized);
          count++;
        }
        return out;
      }

      // 普通对象或类实例：安全读取可枚举自有属性，并防止 `__proto__` 污染原型链。
      const keys = Object.keys(obj);
      const out: Record<string, unknown> = {};
      const limit = Math.min(keys.length, maxKeys);
      for (let i = 0; i < limit; i++) {
        const key = keys[i]!;
        let rawVal: unknown;
        try {
          rawVal = (obj as Record<string, unknown>)[key];
        } catch (error) {
          rawVal = `[Unreadable: ${error instanceof Error ? error.message : String(error)}]`;
        }
        if (rawVal === undefined) continue;
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        const sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, depth + 1, pathSegments, lowerPathSegments, activeAncestors);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        setProp(out, key, sanitized);
      }
      if (keys.length > maxKeys) {
        out["...truncatedKeys"] = keys.length - maxKeys;
      }
      return out;
    } finally {
      activeAncestors.delete(obj);
    }
  };

  return {
    sanitizeRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
      const keys = Object.keys(record);
      if (keys.length === 0) return {};
      const out: Record<string, unknown> = {};
      const pathSegments: string[] | undefined = trackRawPath ? [] : undefined;
      const lowerPathSegments: string[] | undefined = trackLowerPath ? [] : undefined;
      const limit = Math.min(keys.length, maxKeys);

      for (let i = 0; i < limit; i++) {
        const key = keys[i]!;
        const rawVal = record[key];
        if (rawVal === undefined) continue;
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        const sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, 0, pathSegments, lowerPathSegments, undefined);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        setProp(out, key, sanitized);
      }
      if (keys.length > maxKeys) {
        out["...truncatedKeys"] = keys.length - maxKeys;
      }
      return out;
    },

    sanitizeValue(value: unknown, key?: string): unknown {
      const pathSegments = trackRawPath ? (key ? [key] : []) : undefined;
      const lowerPathSegments = trackLowerPath ? (key ? [key.toLowerCase()] : []) : undefined;
      if (key && shouldMask(key, lowerPathSegments)) {
        return applyMask(value, pathSegments, key);
      }
      return walk(value, 0, pathSegments, lowerPathSegments, undefined);
    },
  };
}
