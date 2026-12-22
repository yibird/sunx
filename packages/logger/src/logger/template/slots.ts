import { fastJsonValue, isCleanJsonString } from "../../formats/json.ts";
import { setProp } from "../../internal.ts";
import type { CompiledSanitizer } from "../../sanitize/index.ts";
import type { LogTemplateFieldType } from "../../types.ts";
import { serializeFieldValueWithPrefix } from "../serialize.ts";

export function isValidTemplateFieldType(value: unknown): value is LogTemplateFieldType {
  return value === "string" || value === "number" || value === "boolean" || value === "unknown";
}

export function noopSlotFormatter(): string {
  return "";
}

/** 创建单态模板槽位格式化器：按可选类型提示跳过多态 `typeof` 分派，同时在运行时类型不匹配时安全回退。 */
export function makeSlotFormatter(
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
export function writeTemplateSlotForEntry(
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
