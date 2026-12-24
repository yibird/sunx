import { setProp } from "../internal.ts";
import type { LogMaskOptions, LogSanitizeOptions } from "../types.ts";
import { compileMask } from "./compile-mask.ts";
import { createValueWalker } from "./value.ts";
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_STRING_LENGTH,
  DEFAULT_MAX_ARRAY_LENGTH,
  DEFAULT_MAX_KEYS,
  ANCESTOR_STACK,
  assertPositiveInt,
} from "./mask.ts";
import { isArray, isBoolean, isNumber, isString } from "@sunxjs/core/internal";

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

  const mask = compileMask(maskOption);
  const {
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
  } = mask;
  const { walk, truncateString } = createValueWalker(mask, {
    maxDepth,
    maxKeys,
    maxStringLength,
    maxArrayLength,
  });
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
      if (value === null || typeof value !== "object" || isArray(value)) return false;
      const record = value as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        if (key !== "name" && key !== "message" && key !== "code" && key !== "stack") {
          return false;
        }
        const prop = record[key];
        if (isString(prop)) {
          if (prop.length > maxStringLength) return false;
        } else if (isNumber(prop)) {
          if (!Number.isFinite(prop)) return false;
        } else if (!isBoolean(prop) && prop !== null) {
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
