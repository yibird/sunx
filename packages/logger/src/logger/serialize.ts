import { fastJsonKeyPrefix, fastJsonValue, isCleanJsonString } from "../formats/json.ts";
import type { CompiledSanitizer } from "../sanitize/index.ts";

/** 直接将常见单层 `Error`（含可选原始类型 `code`）序列化为 JSON 片段，零中间对象与零祖先栈分配。 */
export function tryDirectSerializeErrorToJson(
  errArg: unknown,
  sanitizer: CompiledSanitizer,
): string | undefined {
  if (sanitizer.hasNonDefaultErrorMask || !(errArg instanceof Error)) return undefined;
  if (errArg instanceof AggregateError) return undefined;

  const maxStr = sanitizer.maxStringLength;
  let name: string;
  let message: string;
  let code: unknown;
  let stack: unknown;
  try {
    if (errArg.cause !== undefined) return undefined;
    for (const k in errArg) {
      if (!Object.hasOwn(errArg, k)) continue;
      if (
        k !== "name" &&
        k !== "message" &&
        k !== "stack" &&
        k !== "code" &&
        k !== "cause" &&
        k !== "errors"
      ) {
        return undefined;
      }
    }
    const rawName = errArg.name;
    name = typeof rawName === "string" && rawName.length > 0 ? rawName : "Error";
    if (name.length > maxStr) return undefined;
    const rawMsg = errArg.message;
    message = typeof rawMsg === "string" ? rawMsg : String(rawMsg ?? "");
    if (message.length > maxStr) return undefined;
    code = (errArg as { code?: unknown }).code;
    stack = errArg.stack;
  } catch {
    return undefined;
  }

  let out = `,"error":{"name":${isCleanJsonString(name) ? `"${name}"` : JSON.stringify(name)},"message":${isCleanJsonString(message) ? `"${message}"` : JSON.stringify(message)}`;

  if (code !== undefined) {
    if (typeof code === "string") {
      if (code.length > maxStr) return undefined;
      out += isCleanJsonString(code) ? `,"code":"${code}"` : `,"code":${JSON.stringify(code)}`;
    } else if (typeof code === "number") {
      if (!Number.isFinite(code)) return undefined;
      out += `,"code":${code}`;
    } else if (typeof code === "boolean") {
      out += code ? `,"code":true` : `,"code":false`;
    } else if (code === null) {
      out += `,"code":null`;
    } else {
      return undefined;
    }
  }

  if (typeof stack === "string" && stack.length > 0) {
    if (stack.length > maxStr) return undefined;
    out += `,"stack":${JSON.stringify(stack)}`;
  }

  return `${out}}`;
}

/** 单趟内联序列化浅层普通嵌套对象（融合 `keyJsonCache`，零拷贝、零二次遍历）。 */
function tryInlineSerializePlainObject(
  obj: Record<string, unknown>,
  sanitizer: CompiledSanitizer,
  depth: number,
  parent0: object,
  parent1: object | undefined,
): string | undefined {
  if (depth >= 2 || depth >= sanitizer.maxDepth) return undefined;
  const maxKeys = sanitizer.maxKeys;
  const maxStringLength = sanitizer.maxStringLength;
  const hasMaskRules = sanitizer.hasMaskRules;
  const keyCache = sanitizer.keyJsonCache;

  let out = "{";
  let count = 0;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    if (key === "__proto__") return undefined;
    let val: unknown;
    try {
      val = obj[key];
    } catch {
      return undefined;
    }
    if (val === undefined) continue;
    count++;
    if (count > maxKeys) return undefined;

    if (keyCache !== undefined) {
      let kEntry = keyCache.get(key);
      if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
      if (kEntry.length === 0) {
        // 嵌套对象内的顶层保留键名（如 meta.message / meta.level）按普通属性序列化并独立检查脱敏。
        const kp = count === 1 ? fastJsonKeyPrefix(key).slice(1) : fastJsonKeyPrefix(key);
        if (hasMaskRules && sanitizer.isFieldMasked(key)) {
          out += kp + sanitizer.replacementJson;
          continue;
        }
        if (val === null) {
          out += `${kp}null`;
          continue;
        }
        const vt = typeof val;
        if (vt === "string") {
          const s = val as string;
          const str =
            s.length <= maxStringLength ? s : `${s.slice(0, maxStringLength)}...[truncated]`;
          out += isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
        } else if (vt === "number") {
          const n = val as number;
          out += Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
        } else if (vt === "boolean") {
          out += (val as boolean) ? `${kp}true` : `${kp}false`;
        } else if (vt === "object") {
          const nestedObj = val as object;
          if (nestedObj === parent0 || nestedObj === parent1 || nestedObj === obj) return undefined;
          const proto = Object.getPrototypeOf(nestedObj);
          if (proto !== Object.prototype && proto !== null) return undefined;
          const nestedJson = tryInlineSerializePlainObject(
            nestedObj as Record<string, unknown>,
            sanitizer,
            depth + 1,
            parent0,
            obj,
          );
          if (nestedJson === undefined) return undefined;
          out += kp + nestedJson;
        } else {
          return undefined;
        }
        continue;
      }

      if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
        out += count === 1 ? kEntry.slice(1) : kEntry;
        continue;
      }
      const kp = count === 1 ? kEntry.slice(1) : kEntry;
      if (val === null) {
        out += `${kp}null`;
        continue;
      }
      const vt = typeof val;
      if (vt === "string") {
        const s = val as string;
        const str =
          s.length <= maxStringLength ? s : `${s.slice(0, maxStringLength)}...[truncated]`;
        out += isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
      } else if (vt === "number") {
        const n = val as number;
        out += Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
      } else if (vt === "boolean") {
        out += (val as boolean) ? `${kp}true` : `${kp}false`;
      } else if (vt === "object") {
        const nestedObj = val as object;
        if (nestedObj === parent0 || nestedObj === parent1 || nestedObj === obj) return undefined;
        const proto = Object.getPrototypeOf(nestedObj);
        if (proto !== Object.prototype && proto !== null) return undefined;
        const nestedJson = tryInlineSerializePlainObject(
          nestedObj as Record<string, unknown>,
          sanitizer,
          depth + 1,
          parent0,
          obj,
        );
        if (nestedJson === undefined) return undefined;
        out += kp + nestedJson;
      } else {
        return undefined;
      }
      continue;
    }

    const kp = count === 1 ? fastJsonKeyPrefix(key).slice(1) : fastJsonKeyPrefix(key);
    if (hasMaskRules && sanitizer.isFieldMasked(key)) {
      out += kp + sanitizer.replacementJson;
      continue;
    }
    if (val === null) {
      out += `${kp}null`;
      continue;
    }
    const t = typeof val;
    if (t === "string") {
      const s = val as string;
      const str = s.length <= maxStringLength ? s : `${s.slice(0, maxStringLength)}...[truncated]`;
      out += isCleanJsonString(str) ? `${kp}"${str}"` : `${kp}${JSON.stringify(str)}`;
    } else if (t === "number") {
      const n = val as number;
      out += Number.isFinite(n) ? `${kp}${n}` : `${kp}"${n}"`;
    } else if (t === "boolean") {
      out += (val as boolean) ? `${kp}true` : `${kp}false`;
    } else if (t === "object") {
      const nestedObj = val as object;
      if (nestedObj === parent0 || nestedObj === parent1 || nestedObj === obj) return undefined;
      const proto = Object.getPrototypeOf(nestedObj);
      if (proto !== Object.prototype && proto !== null) return undefined;
      const nestedJson = tryInlineSerializePlainObject(
        nestedObj as Record<string, unknown>,
        sanitizer,
        depth + 1,
        parent0,
        obj,
      );
      if (nestedJson === undefined) return undefined;
      out += kp + nestedJson;
    } else {
      return undefined;
    }
  }
  return `${out}}`;
}

/** 序列化单个已确认非保留、且已知 `keyPrefix`（以 `:` 结尾）的业务字段值。 */
export function serializeFieldValueWithPrefix(
  sanitizer: CompiledSanitizer,
  key: string,
  keyPrefix: string,
  val: unknown,
): string | undefined {
  if (val === null) {
    return `${keyPrefix}null`;
  }
  const t = typeof val;
  if (t === "string") {
    const s = val as string;
    const str =
      s.length <= sanitizer.maxStringLength
        ? s
        : `${s.slice(0, sanitizer.maxStringLength)}...[truncated]`;
    return isCleanJsonString(str) ? `${keyPrefix}"${str}"` : `${keyPrefix}${JSON.stringify(str)}`;
  }
  if (t === "number") {
    const n = val as number;
    return Number.isFinite(n) ? `${keyPrefix}${n}` : `${keyPrefix}"${n}"`;
  }
  if (t === "boolean") {
    return (val as boolean) ? `${keyPrefix}true` : `${keyPrefix}false`;
  }
  if (t === "object" && sanitizer.maxDepth >= 2) {
    const obj = val as object;
    const proto = Object.getPrototypeOf(obj);
    if (proto === Object.prototype || proto === null) {
      const nestedJson = tryInlineSerializePlainObject(
        obj as Record<string, unknown>,
        sanitizer,
        1,
        obj,
        undefined,
      );
      if (nestedJson !== undefined) {
        return keyPrefix + nestedJson;
      }
    }
  }
  const sanitized = sanitizer.sanitizeField(key, val);
  const serialized = fastJsonValue(sanitized);
  return serialized !== undefined ? keyPrefix + serialized : undefined;
}

/** 单趟内联清洗并序列化单个业务字段（用于非 `keyJsonCache` 回退路径）。 */
export function inlineSanitizeAndSerializeField(
  sanitizer: CompiledSanitizer,
  key: string,
  val: unknown,
): string | undefined {
  if (sanitizer.isSimpleMask) {
    if (sanitizer.hasMaskRules && sanitizer.isFieldMasked(key)) {
      return fastJsonKeyPrefix(key) + sanitizer.replacementJson;
    }
    return serializeFieldValueWithPrefix(sanitizer, key, fastJsonKeyPrefix(key), val);
  }
  const sanitized = sanitizer.sanitizeField(key, val);
  const serialized = fastJsonValue(sanitized);
  return serialized !== undefined ? fastJsonKeyPrefix(key) + serialized : undefined;
}
