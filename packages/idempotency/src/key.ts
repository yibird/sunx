import { isString } from "@sunxjs/core/internal";
import { IdempotencyKeyError } from "./errors.ts";

/** 控制字符检测正则（含 CR、LF、NUL 等 ASCII 控制字符）。 */
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

/** 校验并裁剪幂等键：拒绝空字符串、超长键以及包含控制字符的非法输入。 */
export function normalizeIdempotencyKey(rawKey: string, maxKeyLength: number): string {
  if (!isString(rawKey)) {
    throw new IdempotencyKeyError("Idempotency key must be a string.");
  }
  if (CONTROL_CHAR_RE.test(rawKey)) {
    throw new IdempotencyKeyError("Idempotency key must not contain control characters.");
  }
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    throw new IdempotencyKeyError("Idempotency key must not be empty.");
  }
  if (trimmed.length > maxKeyLength) {
    throw new IdempotencyKeyError(
      `Idempotency key exceeds maximum length of ${maxKeyLength} characters.`,
    );
  }
  return trimmed;
}

/**
 * 组合内部存储键：按可选 `keyPrefix`、路由范围与调用主体作用域隔离，
 * 避免不同端点或不同认证用户使用相同客户端 Key 时发生碰撞。
 */
export function buildStorageKey(parts: {
  readonly rawKey: string;
  readonly keyPrefix?: string;
  readonly routeScope?: string;
  readonly scope?: string;
}): string {
  const segments: string[] = [];
  if (parts.keyPrefix !== undefined && parts.keyPrefix.length > 0) {
    segments.push(parts.keyPrefix);
  }
  if (parts.routeScope !== undefined && parts.routeScope.length > 0) {
    segments.push(parts.routeScope);
  }
  if (parts.scope !== undefined && parts.scope.length > 0) {
    segments.push(parts.scope);
  }
  segments.push(parts.rawKey);
  return segments.join(":");
}
