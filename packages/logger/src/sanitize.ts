import { LoggerConfigurationError } from "./errors.ts";
import { fastJsonKeyPrefix } from "./formats.ts";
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

/** 模块级可重入祖先栈：浅层（< 16 层）零 `WeakSet` 分配，并按每次顶层调用的 `stackBase` 隔离重入。 */
const ANCESTOR_STACK: object[] = [];
const ANCESTOR_STACK_LINEAR_LIMIT = 16;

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
  readonly maxDepth: number;
  readonly maxStringLength: number;
  readonly hasMaskRules: boolean;
  readonly isSimpleMask: boolean;
  readonly hasNonDefaultErrorMask: boolean;
  readonly replacement: string;
  readonly replacementJson: string;
  readonly keyJsonCache: Map<string, string> | undefined;
  resolveKeyJson(key: string): string;
  isFieldMasked(key: string): boolean;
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
  const replacementJson = JSON.stringify(replacement);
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
  const isSimpleMask = !trackRawPath && !trackLowerPath;
  // 有界安全键名正负缓存：消除每次日志对 camelCase 业务键名（如 durationMs / orderId / userId）重复执行 toLowerCase + 正则归一化。
  const knownSafeKeys = new Set<string>();

  const isFieldMasked = (key: string): boolean => {
    if (!hasMaskRules) return false;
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
  };

  const shouldMask = (key: string, lowerPathSegments: readonly string[] | undefined): boolean => {
    if (!hasMaskRules) return false;
    if (lowerPathSegments === undefined) {
      return isFieldMasked(key);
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

  const sanitizePlainObject = (
    obj: Record<string, unknown>,
    depth: number,
    pathSegments: string[] | undefined,
    lowerPathSegments: string[] | undefined,
    stackBase: number,
    ancestors: WeakSet<object> | undefined,
  ): Record<string, unknown> => {
    let out: Record<string, unknown> | undefined;
    let count = 0;
    let totalKeys = 0;
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      totalKeys++;
      if (count >= maxKeys) {
        if (out === undefined) {
          out = {};
          for (const prevKey in obj) {
            if (!Object.hasOwn(obj, prevKey)) continue;
            if (prevKey === key) break;
            setProp(out, prevKey, obj[prevKey]);
          }
        }
        continue;
      }
      count++;
      let rawVal: unknown;
      try {
        rawVal = obj[key];
      } catch (error) {
        rawVal = `[Unreadable: ${error instanceof Error ? error.message : String(error)}]`;
        if (out === undefined) {
          out = {};
          for (const prevKey in obj) {
            if (!Object.hasOwn(obj, prevKey)) continue;
            if (prevKey === key) break;
            setProp(out, prevKey, obj[prevKey]);
          }
        }
      }
      if (rawVal === undefined) {
        if (out === undefined) {
          out = {};
          for (const prevKey in obj) {
            if (!Object.hasOwn(obj, prevKey)) continue;
            if (prevKey === key) break;
            setProp(out, prevKey, obj[prevKey]);
          }
        }
        continue;
      }

      let sanitized: unknown;
      if (isSimpleMask) {
        if (hasMaskRules && isFieldMasked(key)) {
          sanitized = replacement;
        } else if (rawVal === null) {
          sanitized = null;
        } else {
          const t = typeof rawVal;
          if (t === "string") {
            sanitized =
              (rawVal as string).length <= maxStringLength
                ? rawVal
                : truncateString(rawVal as string);
          } else if (t === "number") {
            sanitized = Number.isFinite(rawVal as number) ? rawVal : String(rawVal);
          } else if (t === "boolean") {
            sanitized = rawVal;
          } else {
            sanitized = walk(rawVal, depth + 1, undefined, undefined, stackBase, ancestors);
          }
        }
      } else {
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, depth + 1, pathSegments, lowerPathSegments, stackBase, ancestors);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
      }

      if (out === undefined && (!Object.is(sanitized, rawVal) || key === "__proto__")) {
        out = {};
        for (const prevKey in obj) {
          if (!Object.hasOwn(obj, prevKey)) continue;
          if (prevKey === key) break;
          setProp(out, prevKey, obj[prevKey]);
        }
      }
      if (out !== undefined) {
        setProp(out, key, sanitized);
      }
    }
    if (out === undefined) return obj;
    if (totalKeys > maxKeys) {
      out["...truncatedKeys"] = totalKeys - maxKeys;
    }
    return out;
  };

  const walk = (
    value: unknown,
    depth: number,
    pathSegments: string[] | undefined,
    lowerPathSegments: string[] | undefined,
    stackBase: number,
    ancestors: WeakSet<object> | undefined,
  ): unknown => {
    if (value === null || value === undefined) return value;

    const valueType = typeof value;
    if (valueType === "string") {
      return (value as string).length <= maxStringLength ? value : truncateString(value as string);
    }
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

    const obj = value as object;
    const proto = Object.getPrototypeOf(obj);
    const isPlain = proto === Object.prototype || proto === null;
    const isFastArray = !isPlain && proto === Array.prototype;

    // 仅在非普通对象、非普通数组时才执行特殊内置类型探测（跳过 10+ 次 instanceof 检查）。
    if (!isPlain && !isFastArray) {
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
        return walk(serialized, depth, pathSegments, lowerPathSegments, stackBase, ancestors);
      }
    }

    // 祖先循环引用检测：浅层使用基址隔离的数组栈，达到阈值再升级为 WeakSet。
    const stackDepth = ANCESTOR_STACK.length - stackBase;
    if (ancestors !== undefined) {
      if (ancestors.has(obj)) return "[Circular]";
    } else {
      for (let k = stackBase; k < ANCESTOR_STACK.length; k++) {
        if (ANCESTOR_STACK[k] === obj) return "[Circular]";
      }
    }
    if (depth >= maxDepth) {
      return "[MaxDepth]";
    }

    let activeAncestors = ancestors;
    let pushedToStack = false;
    if (activeAncestors === undefined && stackDepth < ANCESTOR_STACK_LINEAR_LIMIT) {
      ANCESTOR_STACK.push(obj);
      pushedToStack = true;
    } else {
      if (activeAncestors === undefined) {
        activeAncestors = new WeakSet<object>();
        for (let k = stackBase; k < ANCESTOR_STACK.length; k++) {
          activeAncestors.add(ANCESTOR_STACK[k]!);
        }
      }
      activeAncestors.add(obj);
    }

    try {
      if (isPlain) {
        return sanitizePlainObject(
          obj as Record<string, unknown>,
          depth,
          pathSegments,
          lowerPathSegments,
          stackBase,
          activeAncestors,
        );
      }

      if (isFastArray || Array.isArray(value)) {
        const arr = value as unknown[];
        const limit = Math.min(arr.length, maxArrayLength);
        const overflows = arr.length > maxArrayLength;
        let out: unknown[] | undefined = overflows ? new Array<unknown>(limit) : undefined;
        for (let i = 0; i < limit; i++) {
          const item = arr[i];
          let sanitized: unknown;
          if (pathSegments !== undefined || lowerPathSegments !== undefined) {
            const seg = String(i);
            if (pathSegments !== undefined) pathSegments.push(seg);
            if (lowerPathSegments !== undefined) lowerPathSegments.push(seg);
            sanitized = walk(
              item,
              depth + 1,
              pathSegments,
              lowerPathSegments,
              stackBase,
              activeAncestors,
            );
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            sanitized = walk(item, depth + 1, undefined, undefined, stackBase, activeAncestors);
          }
          if (out === undefined && !Object.is(sanitized, item)) {
            out = new Array<unknown>(limit);
            for (let j = 0; j < i; j++) out[j] = arr[j];
          }
          if (out !== undefined) out[i] = sanitized;
        }
        if (out === undefined) return arr;
        if (overflows) {
          out.push(`...(+${arr.length - maxArrayLength} more)`);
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
            result.push(
              walk(item, depth + 1, pathSegments, lowerPathSegments, stackBase, activeAncestors),
            );
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            result.push(walk(item, depth + 1, undefined, undefined, stackBase, activeAncestors));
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
            : walk(
                mapValue,
                depth + 1,
                pathSegments,
                lowerPathSegments,
                stackBase,
                activeAncestors,
              );
          if (pathSegments !== undefined) pathSegments.pop();
          if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          setProp(out, keyStr, sanitized);
          count++;
        }
        return out;
      }

      // 类实例：始终投影为普通对象并安全读取可枚举自有属性。
      const keys = Object.keys(obj);
      const limit = Math.min(keys.length, maxKeys);
      const overflows = keys.length > maxKeys;
      const out: Record<string, unknown> = {};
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
          : walk(rawVal, depth + 1, pathSegments, lowerPathSegments, stackBase, activeAncestors);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        setProp(out, key, sanitized);
      }
      if (overflows) {
        out["...truncatedKeys"] = keys.length - maxKeys;
      }
      return out;
    } finally {
      if (pushedToStack) {
        ANCESTOR_STACK.pop();
      } else if (activeAncestors !== undefined) {
        activeAncestors.delete(obj);
      }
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

  // 单次 Map 查询融合：保留键哨兵（""）+ 脱敏判定 + JSON 键前缀（`,"key":`）+ 脱敏占位值（`,"key":"[REDACTED]"`）。
  const keyJsonCache: Map<string, string> | undefined = isSimpleMask
    ? new Map<string, string>([
        ["timestamp", ""],
        ["level", ""],
        ["message", ""],
        ["event", ""],
        ["package", ""],
        ["traceId", ""],
        ["spanId", ""],
        ["requestId", ""],
        ["error", ""],
      ])
    : undefined;

  const resolveKeyJson = (key: string): string => {
    if (keyJsonCache !== undefined) {
      const hit = keyJsonCache.get(key);
      if (hit !== undefined) return hit;
      const entry =
        hasMaskRules && isFieldMasked(key)
          ? fastJsonKeyPrefix(key) + replacementJson
          : fastJsonKeyPrefix(key);
      if (keyJsonCache.size < 4096) keyJsonCache.set(key, entry);
      return entry;
    }
    return hasMaskRules && isFieldMasked(key)
      ? fastJsonKeyPrefix(key) + replacementJson
      : fastJsonKeyPrefix(key);
  };

  return {
    maxKeys,
    maxDepth,
    maxStringLength,
    hasMaskRules,
    isSimpleMask,
    hasNonDefaultErrorMask,
    replacement,
    replacementJson,
    keyJsonCache,
    resolveKeyJson,
    isFieldMasked,

    sanitizeField(key: string, value: unknown): unknown {
      if (isSimpleMask) {
        if (hasMaskRules && isFieldMasked(key)) return replacement;
        if (value === null || value === undefined) return value;
        const t = typeof value;
        if (t === "string") {
          return (value as string).length <= maxStringLength
            ? value
            : truncateString(value as string);
        }
        if (t === "number") return Number.isFinite(value as number) ? value : String(value);
        if (t === "boolean") return value;
        return walk(value, 0, undefined, undefined, ANCESTOR_STACK.length, undefined);
      }
      const pathSegments = trackRawPath ? [key] : undefined;
      const lowerPathSegments = trackLowerPath ? [key.toLowerCase()] : undefined;
      if (shouldMask(key, lowerPathSegments)) {
        return applyMask(value, pathSegments, key);
      }
      return walk(value, 0, pathSegments, lowerPathSegments, ANCESTOR_STACK.length, undefined);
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
      const stackBase = ANCESTOR_STACK.length;
      const pathSegments: string[] | undefined = trackRawPath ? [] : undefined;
      const lowerPathSegments: string[] | undefined = trackLowerPath ? [] : undefined;
      let out: Record<string, unknown> | undefined;
      let count = 0;
      let totalKeys = 0;

      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        totalKeys++;
        if (count >= maxKeys) {
          if (out === undefined) {
            out = {};
            for (const prevKey in record) {
              if (!Object.hasOwn(record, prevKey)) continue;
              if (prevKey === key) break;
              const prevVal = record[prevKey];
              if (prevVal !== undefined) setProp(out, prevKey, prevVal);
            }
          }
          continue;
        }
        count++;
        const rawVal = record[key];
        if (rawVal === undefined) {
          if (out === undefined) {
            out = {};
            for (const prevKey in record) {
              if (!Object.hasOwn(record, prevKey)) continue;
              if (prevKey === key) break;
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
        let sanitized: unknown;
        if (isSimpleMask) {
          if (hasMaskRules && isFieldMasked(key)) {
            sanitized = replacement;
          } else if (rawVal === null) {
            sanitized = null;
          } else {
            const t = typeof rawVal;
            if (t === "string") {
              sanitized =
                (rawVal as string).length <= maxStringLength
                  ? rawVal
                  : truncateString(rawVal as string);
            } else if (t === "number") {
              sanitized = Number.isFinite(rawVal as number) ? rawVal : String(rawVal);
            } else if (t === "boolean") {
              sanitized = rawVal;
            } else {
              sanitized = walk(rawVal, 0, undefined, undefined, stackBase, undefined);
            }
          }
        } else {
          if (pathSegments !== undefined) pathSegments.push(key);
          if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
          sanitized = shouldMask(key, lowerPathSegments)
            ? applyMask(rawVal, pathSegments, key)
            : walk(rawVal, 0, pathSegments, lowerPathSegments, stackBase, undefined);
          if (pathSegments !== undefined) pathSegments.pop();
          if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        }
        if (out === undefined && (!Object.is(sanitized, rawVal) || key === "__proto__")) {
          out = {};
          for (const prevKey in record) {
            if (!Object.hasOwn(record, prevKey)) continue;
            if (prevKey === key) break;
            const prevVal = record[prevKey];
            if (prevVal !== undefined) setProp(out, prevKey, prevVal);
          }
        }
        if (out !== undefined) {
          setProp(out, key, sanitized);
        }
      }
      if (out === undefined) return record as Record<string, unknown>;
      if (totalKeys > maxKeys) {
        out["...truncatedKeys"] = totalKeys - maxKeys;
      }
      return out;
    },

    sanitizeValue(value: unknown, key?: string): unknown {
      const pathSegments = trackRawPath ? (key ? [key] : []) : undefined;
      const lowerPathSegments = trackLowerPath ? (key ? [key.toLowerCase()] : []) : undefined;
      if (key && shouldMask(key, lowerPathSegments)) {
        return applyMask(value, pathSegments, key);
      }
      return walk(value, 0, pathSegments, lowerPathSegments, ANCESTOR_STACK.length, undefined);
    },
  };
}
