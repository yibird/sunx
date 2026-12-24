import { LoggerConfigurationError } from "../errors.ts";
import { fastJsonKeyPrefix } from "../formats/json.ts";
import type { LogMaskCensor, LogMaskOptions } from "../types.ts";
import {
  DEFAULT_MASK_FIELDS,
  DEFAULT_REPLACEMENT,
  normalizeKey,
  needsNormalize,
  compilePattern,
  matchPathSegments,
} from "./mask.ts";
import { isObject, isString } from "@sunxjs/core/internal";

export function compileMask(maskOption: boolean | LogMaskOptions | undefined) {
  const maskEnabled = maskOption !== false;
  const maskConfig: LogMaskOptions = isObject(maskOption) ? maskOption : {};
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
        if (!isString(field) || field.trim().length === 0) {
          throw new LoggerConfigurationError("mask.fields entries must be non-empty strings.");
        }
        addMaskField(field);
      }
    }
  }

  const compiledPaths: readonly (readonly string[])[] =
    maskEnabled && maskConfig.paths
      ? maskConfig.paths.map((raw) => {
          if (!isString(raw) || raw.trim().length === 0) {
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
  // 有界安全键名正负缓存：消除每次日志对 camelCase 业务键名（如 duration / orderId / userId）重复执行 toLowerCase + 正则归一化。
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
    hasMaskRules,
    isSimpleMask,
    hasNonDefaultErrorMask,
    replacement,
    replacementJson,
    keyJsonCache,
    resolveKeyJson,
    isFieldMasked,
    trackRawPath,
    trackLowerPath,
    shouldMask,
    applyMask,
  };
}
