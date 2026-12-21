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
  readonly maxKeys: number;
  sanitizeField(key: string, value: unknown): unknown;
  sanitizeRecord(
    record: Readonly<Record<string, unknown>>,
    preSanitized?: Readonly<Record<string, unknown>>,
    preSanitizedKeys?: ReadonlySet<string>,
  ): Record<string, unknown>;
  sanitizeValue(value: unknown, key?: string): unknown;
  /** 判断由内置 `serializeError()` 生成的扁平错误对象是否无需二次遍历清洗。 */
  isCleanSerializedError(value: unknown): boolean;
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
  // 有界安全键名正负缓存：消除每次日志对 camelCase 业务键名（如 durationMs / orderId / userId）重复执行 toLowerCase + 正则归一化。
  const knownSafeKeys = new Set<string>();

  const shouldMask = (key: string, lowerPathSegments: readonly string[] | undefined): boolean => {
    if (!hasMaskRules) return false;
    if (lowerPathSegments === undefined) {
      if (knownSafeKeys.has(key)) return false;
      if (fieldSet.has(key)) return true;
      if (fieldSet.size > 0 && needsNormalize(key) && fieldSet.has(normalizeKey(key))) {
        if (fieldSet.size < 4096) fieldSet.add(key);
        return true;
      }
      for (let i = 0; i < compiledPatterns.length; i++) {
        if (compiledPatterns[i]!.test(key)) {
          if (fieldSet.size < 4096) fieldSet.add(key);
          return true;
        }
      }
      if (knownSafeKeys.size < 4096) knownSafeKeys.add(key);
      return false;
    }
    if (fieldSet.size > 0) {
      if (fieldSet.has(key)) return true;
      if (needsNormalize(key) && fieldSet.has(normalizeKey(key))) return true;
    }
    for (const pattern of compiledPatterns) {
      if (pattern.test(key)) return true;
    }
    if (compiledPaths.length > 0) {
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
        const overflows = value.length > maxArrayLength;
        let out: unknown[] | undefined = overflows ? new Array<unknown>(limit) : undefined;
        for (let i = 0; i < limit; i++) {
          const item = value[i];
          let sanitized: unknown;
          if (pathSegments !== undefined || lowerPathSegments !== undefined) {
            const seg = String(i);
            if (pathSegments !== undefined) pathSegments.push(seg);
            if (lowerPathSegments !== undefined) lowerPathSegments.push(seg);
            sanitized = walk(item, depth + 1, pathSegments, lowerPathSegments, activeAncestors);
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            sanitized = walk(item, depth + 1, undefined, undefined, activeAncestors);
          }
          if (out === undefined && !Object.is(sanitized, item)) {
            out = new Array<unknown>(limit);
            for (let j = 0; j < i; j++) out[j] = value[j];
          }
          if (out !== undefined) out[i] = sanitized;
        }
        if (out === undefined) return value;
        if (overflows) {
          out.push(`...(+${value.length - maxArrayLength} more)`);
        }
        return out;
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

      // 普通对象或类实例：安全读取可枚举自有属性，并防止 `__proto__` 污染原型链；对干净普通对象启用写时复制避免无谓克隆。
      const proto = Object.getPrototypeOf(obj);
      const isPlain = proto === Object.prototype || proto === null;
      const keys = Object.keys(obj);
      const limit = Math.min(keys.length, maxKeys);
      const overflows = keys.length > maxKeys;
      let out: Record<string, unknown> | undefined = isPlain && !overflows ? undefined : {};
      for (let i = 0; i < limit; i++) {
        const key = keys[i]!;
        let rawVal: unknown;
        try {
          rawVal = (obj as Record<string, unknown>)[key];
        } catch (error) {
          rawVal = `[Unreadable: ${error instanceof Error ? error.message : String(error)}]`;
          if (out === undefined) {
            out = {};
            for (let j = 0; j < i; j++) {
              const prevKey = keys[j]!;
              setProp(out, prevKey, (obj as Record<string, unknown>)[prevKey]);
            }
          }
        }
        if (rawVal === undefined) {
          if (out === undefined) {
            out = {};
            for (let j = 0; j < i; j++) {
              const prevKey = keys[j]!;
              setProp(out, prevKey, (obj as Record<string, unknown>)[prevKey]);
            }
          }
          continue;
        }
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        const sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, depth + 1, pathSegments, lowerPathSegments, activeAncestors);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        if (out === undefined && (!Object.is(sanitized, rawVal) || key === "__proto__")) {
          out = {};
          for (let j = 0; j < i; j++) {
            const prevKey = keys[j]!;
            setProp(out, prevKey, (obj as Record<string, unknown>)[prevKey]);
          }
        }
        if (out !== undefined) {
          setProp(out, key, sanitized);
        }
      }
      if (out === undefined) return obj;
      if (overflows) {
        out["...truncatedKeys"] = keys.length - maxKeys;
      }
      return out;
    } finally {
      activeAncestors.delete(obj);
    }
  };

  const hasNonDefaultErrorMask =
    maskEnabled &&
    ((maskConfig.fields !== undefined && maskConfig.fields.length > 0) ||
      compiledPaths.length > 0 ||
      compiledPatterns.length > 0 ||
      censor !== undefined ||
      shouldMask("error", trackLowerPath ? ["error"] : undefined) ||
      shouldMask("name", trackLowerPath ? ["name"] : undefined) ||
      shouldMask("message", trackLowerPath ? ["message"] : undefined) ||
      shouldMask("code", trackLowerPath ? ["code"] : undefined) ||
      shouldMask("stack", trackLowerPath ? ["stack"] : undefined));

  return {
    maxKeys,

    sanitizeField(key: string, value: unknown): unknown {
      if (!trackRawPath && !trackLowerPath) {
        if (shouldMask(key, undefined)) return replacement;
        if (value === null || value === undefined) return value;
        const t = typeof value;
        if (t === "string") {
          return (value as string).length <= maxStringLength
            ? value
            : truncateString(value as string);
        }
        if (t === "number") return Number.isFinite(value as number) ? value : String(value);
        if (t === "boolean") return value;
        return walk(value, 0, undefined, undefined, undefined);
      }
      const pathSegments = trackRawPath ? [key] : undefined;
      const lowerPathSegments = trackLowerPath ? [key.toLowerCase()] : undefined;
      if (shouldMask(key, lowerPathSegments)) {
        return applyMask(value, pathSegments, key);
      }
      return walk(value, 0, pathSegments, lowerPathSegments, undefined);
    },

    isCleanSerializedError(value: unknown): boolean {
      if (hasNonDefaultErrorMask) return false;
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      const record = value as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        if (key !== "name" && key !== "message" && key !== "code" && key !== "stack") {
          return false;
        }
        const prop = record[key];
        if (typeof prop === "string") {
          if (prop.length > maxStringLength) return false;
        } else if (typeof prop === "number") {
          if (!Number.isFinite(prop)) return false;
        } else if (typeof prop !== "boolean" && prop !== null) {
          return false;
        }
      }
      return true;
    },

    sanitizeRecord(
      record: Readonly<Record<string, unknown>>,
      preSanitized?: Readonly<Record<string, unknown>>,
      preSanitizedKeys?: ReadonlySet<string>,
    ): Record<string, unknown> {
      const keys = Object.keys(record);
      if (keys.length === 0) return record as Record<string, unknown>;
      const pathSegments: string[] | undefined = trackRawPath ? [] : undefined;
      const lowerPathSegments: string[] | undefined = trackLowerPath ? [] : undefined;
      const limit = Math.min(keys.length, maxKeys);
      const overflows = keys.length > maxKeys;
      let out: Record<string, unknown> | undefined = overflows ? {} : undefined;

      for (let i = 0; i < limit; i++) {
        const key = keys[i]!;
        const rawVal = record[key];
        if (rawVal === undefined) {
          if (out === undefined) {
            out = {};
            for (let j = 0; j < i; j++) {
              const prevKey = keys[j]!;
              const prevVal = record[prevKey];
              if (prevVal !== undefined) setProp(out, prevKey, prevVal);
            }
          }
          continue;
        }
        if (
          preSanitized !== undefined &&
          preSanitizedKeys !== undefined &&
          preSanitizedKeys.has(key) &&
          Object.is(rawVal, preSanitized[key])
        ) {
          if (out !== undefined) setProp(out, key, rawVal);
          continue;
        }
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        const sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, 0, pathSegments, lowerPathSegments, undefined);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        if (out === undefined && (!Object.is(sanitized, rawVal) || key === "__proto__")) {
          out = {};
          for (let j = 0; j < i; j++) {
            const prevKey = keys[j]!;
            const prevVal = record[prevKey];
            if (prevVal !== undefined) setProp(out, prevKey, prevVal);
          }
        }
        if (out !== undefined) {
          setProp(out, key, sanitized);
        }
      }
      if (out === undefined) return record as Record<string, unknown>;
      if (overflows) {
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
