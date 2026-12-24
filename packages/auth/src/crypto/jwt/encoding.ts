import { AuthUnauthenticatedError } from "../../errors.ts";
import { isArray, isString } from "@sunxjs/core/internal";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
export const DEFAULT_MAX_TOKEN_LENGTH = 8192;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function encodeBase64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeBase64UrlBytes(segment: string, realm: string): Uint8Array {
  if (segment.length === 0 || !BASE64URL_RE.test(segment)) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT contains invalid base64url encoding.",
    });
  }
  const decoded = Buffer.from(segment, "base64url");
  if (decoded.length === 0 || decoded.toString("base64url") !== segment) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT contains non-canonical base64url encoding.",
    });
  }
  return decoded;
}

export function sanitizeJsonObject(
  value: unknown,
  realm: string,
  part: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || isArray(value)) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: `JWT ${part} must be a JSON object.`,
    });
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = (value as Record<string, unknown>)[key];
  }
  return clean;
}

export function splitCompactJws(
  token: string,
  maxLength: number,
  realm: string,
): readonly [string, string, string] {
  if (!isString(token) || token.length === 0) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT must be a non-empty string.",
    });
  }
  if (token.length > maxLength) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: `JWT exceeds maximum allowed length of ${maxLength} characters.`,
    });
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT must contain exactly three dot-separated segments.",
    });
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}
