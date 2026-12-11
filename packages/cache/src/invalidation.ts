import type { CacheInvalidationMessage } from "./contracts.ts";

export const MAX_INVALIDATION_KEYS = 1_024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 发送端和接收端使用同一批量上限；格式非法时接收方清空本地 namespace。 */
export function isInvalidationMessage(
  value: unknown,
  maxKeyLength: number,
): value is CacheInvalidationMessage {
  if (!isRecord(value) || value.version !== 1) return false;
  if (typeof value.id !== "string" || !value.id.length || typeof value.namespace !== "string")
    return false;
  if (
    typeof value.origin !== "string" ||
    !value.origin.length ||
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt)
  )
    return false;
  const { keys, pattern, clear } = value;
  if (
    Number(keys !== undefined) + Number(pattern !== undefined) + Number(clear !== undefined) !==
    1
  )
    return false;
  const validKey = (key: unknown) =>
    typeof key === "string" && key.length > 0 && key.length <= maxKeyLength;
  if (keys !== undefined)
    return (
      Array.isArray(keys) &&
      keys.length > 0 &&
      keys.length <= MAX_INVALIDATION_KEYS &&
      keys.every(validKey)
    );
  if (pattern !== undefined) return validKey(pattern);
  return clear === true;
}
