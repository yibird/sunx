import type { AuthSessionRecord } from "../../contracts.ts";
import { AuthConfigurationError } from "../../errors.ts";

export function assertPrefix(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new AuthConfigurationError(
      "RedisAuthStore keyPrefix must be a non-empty string without whitespace.",
    );
  }
  return value;
}

export function toNumberFlag(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "bigint") return Number(raw);
  if (typeof raw === "string") return Number(raw);
  return 0;
}

export function parseSessionRecord(raw: unknown): AuthSessionRecord {
  if (typeof raw !== "string") {
    throw new Error("Redis auth session payload is not a JSON string.");
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Redis auth session payload is not a JSON object.");
  }
  if (
    typeof parsed.sessionId !== "string" ||
    typeof parsed.realm !== "string" ||
    typeof parsed.subjectId !== "string" ||
    typeof parsed.tokenHash !== "string"
  ) {
    throw new Error("Redis auth session payload is missing required fields.");
  }
  const status = parsed.status;
  if (status !== "active" && status !== "kicked" && status !== "replaced") {
    throw new Error("Redis auth session payload has invalid status.");
  }
  const data =
    typeof parsed.data === "object" && parsed.data !== null && !Array.isArray(parsed.data)
      ? Object.freeze({ ...(parsed.data as Record<string, unknown>) })
      : Object.freeze({});
  return Object.freeze({
    sessionId: parsed.sessionId,
    realm: parsed.realm,
    subjectId: parsed.subjectId,
    tokenHash: parsed.tokenHash,
    ...(typeof parsed.device === "string" ? { device: parsed.device } : {}),
    data,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    lastActiveAt: typeof parsed.lastActiveAt === "number" ? parsed.lastActiveAt : 0,
    expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
    ...(typeof parsed.activeExpiresAt === "number"
      ? { activeExpiresAt: parsed.activeExpiresAt }
      : {}),
    status,
    ...(typeof parsed.revokedAt === "number" ? { revokedAt: parsed.revokedAt } : {}),
    ...(parsed.revokeReason === "kicked" || parsed.revokeReason === "replaced"
      ? { revokeReason: parsed.revokeReason }
      : {}),
  });
}
