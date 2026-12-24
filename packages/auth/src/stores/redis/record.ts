import type { AuthSessionRecord } from "../../contracts.ts";
import { AuthConfigurationError } from "../../errors.ts";
import { isArray, isBigInt, isNumber, isObject, isString } from "@sunxjs/core/internal";

export function assertPrefix(value: unknown): string {
  if (!isString(value) || value.trim().length === 0 || /\s/.test(value)) {
    throw new AuthConfigurationError(
      "RedisAuthStore keyPrefix must be a non-empty string without whitespace.",
    );
  }
  return value;
}

export function toNumberFlag(raw: unknown): number {
  if (isNumber(raw)) return raw;
  if (isBigInt(raw)) return Number(raw);
  if (isString(raw)) return Number(raw);
  return 0;
}

export function parseSessionRecord(raw: unknown): AuthSessionRecord {
  if (!isString(raw)) {
    throw new Error("Redis auth session payload is not a JSON string.");
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed !== "object" || parsed === null || isArray(parsed)) {
    throw new Error("Redis auth session payload is not a JSON object.");
  }
  if (
    !isString(parsed.sessionId) ||
    !isString(parsed.realm) ||
    !isString(parsed.subjectId) ||
    !isString(parsed.tokenHash)
  ) {
    throw new Error("Redis auth session payload is missing required fields.");
  }
  const status = parsed.status;
  if (status !== "active" && status !== "kicked" && status !== "replaced") {
    throw new Error("Redis auth session payload has invalid status.");
  }
  const data =
    isObject(parsed.data) && !isArray(parsed.data)
      ? Object.freeze({ ...(parsed.data as Record<string, unknown>) })
      : Object.freeze({});
  return Object.freeze({
    sessionId: parsed.sessionId,
    realm: parsed.realm,
    subjectId: parsed.subjectId,
    tokenHash: parsed.tokenHash,
    ...(isString(parsed.device) ? { device: parsed.device } : {}),
    data,
    createdAt: isNumber(parsed.createdAt) ? parsed.createdAt : 0,
    lastActiveAt: isNumber(parsed.lastActiveAt) ? parsed.lastActiveAt : 0,
    expiresAt: isNumber(parsed.expiresAt) ? parsed.expiresAt : 0,
    ...(isNumber(parsed.activeExpiresAt) ? { activeExpiresAt: parsed.activeExpiresAt } : {}),
    status,
    ...(isNumber(parsed.revokedAt) ? { revokedAt: parsed.revokedAt } : {}),
    ...(parsed.revokeReason === "kicked" || parsed.revokeReason === "replaced"
      ? { revokeReason: parsed.revokeReason }
      : {}),
  });
}
