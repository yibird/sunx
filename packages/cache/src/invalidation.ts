import {
  isArray,
  isFiniteNumber,
  isNonEmptyString,
  isObject,
  isString,
} from "@sunxjs/core/internal";
import type { CacheInvalidationMessage } from "./contracts.ts";

export const MAX_INVALIDATION_KEYS = 1_024;

/** 发送端和接收端使用同一批量上限；格式非法时接收方清空本地 namespace。 */
export function isInvalidationMessage(
  value: unknown,
  maxKeyLength: number,
): value is CacheInvalidationMessage {
  if (!isObject(value)) return false;
  const msg = value as Record<string, unknown>;
  if (msg.version !== 1) return false;
  if (!isNonEmptyString(msg.id) || !isString(msg.namespace)) return false;
  if (!isNonEmptyString(msg.origin) || !isFiniteNumber(msg.createdAt)) return false;
  const { keys, pattern, clear } = msg;
  if (
    Number(keys !== undefined) + Number(pattern !== undefined) + Number(clear !== undefined) !==
    1
  )
    return false;
  const validKey = (key: unknown) => isNonEmptyString(key) && key.length <= maxKeyLength;
  if (keys !== undefined)
    return (
      isArray(keys) &&
      keys.length > 0 &&
      keys.length <= MAX_INVALIDATION_KEYS &&
      keys.every(validKey)
    );
  if (pattern !== undefined) return validKey(pattern);
  return clear === true;
}
