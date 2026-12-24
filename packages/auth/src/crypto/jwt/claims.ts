import { AuthUnauthenticatedError } from "../../errors.ts";
import type { JwtSecret, JwtHeader, JwtClaims, JwtVerifyOptions } from "./types.ts";
import {
  DEFAULT_MAX_TOKEN_LENGTH,
  decodeBase64UrlBytes,
  sanitizeJsonObject,
  splitCompactJws,
} from "./encoding.ts";
import { isArray, isString } from "@sunxjs/core/internal";

/** 仅解析未验签的 JWT Header（不可用于信任判断，仅作诊断或 `kid` 预览）。 */
export function decodeJwtHeader(token: string, realm = "default"): JwtHeader {
  const [encodedHeader] = splitCompactJws(token, DEFAULT_MAX_TOKEN_LENGTH, realm);
  try {
    const raw = Buffer.from(decodeBase64UrlBytes(encodedHeader, realm)).toString("utf8");
    const header = sanitizeJsonObject(JSON.parse(raw), realm, "header");
    if (!isString(header.alg)) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm,
        message: "JWT header is missing alg.",
      });
    }
    return header as JwtHeader;
  } catch (error) {
    if (error instanceof AuthUnauthenticatedError) throw error;
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      cause: error,
      message: "JWT header is not valid JSON.",
    });
  }
}

/** 仅解析未验签的 JWT Payload（不可用于信任判断，验证请始终使用 `verifyJwt`）。 */
export function decodeJwtPayload<T extends JwtClaims = JwtClaims>(
  token: string,
  realm = "default",
): T {
  const [, encodedPayload] = splitCompactJws(token, DEFAULT_MAX_TOKEN_LENGTH, realm);
  try {
    const raw = Buffer.from(decodeBase64UrlBytes(encodedPayload, realm)).toString("utf8");
    return sanitizeJsonObject(JSON.parse(raw), realm, "payload") as T;
  } catch (error) {
    if (error instanceof AuthUnauthenticatedError) throw error;
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      cause: error,
      message: "JWT payload is not valid JSON.",
    });
  }
}

export function resolveCandidateKeys(
  header: JwtHeader,
  options: JwtVerifyOptions,
  realm: string,
): readonly JwtSecret[] {
  const candidates: JwtSecret[] = [];
  if (options.keys !== undefined && header.kid !== undefined) {
    if (Object.hasOwn(options.keys, header.kid)) {
      const keyed = options.keys[header.kid];
      if (keyed !== undefined) candidates.push(keyed);
    }
    if (candidates.length === 0) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm,
        message: `Unknown JWT key id "${header.kid}".`,
      });
    }
    return candidates;
  }

  if (options.secret !== undefined) {
    if (isArray(options.secret)) {
      for (const s of options.secret) candidates.push(s);
    } else {
      candidates.push(options.secret as JwtSecret);
    }
  } else if (options.keys !== undefined) {
    for (const key of Object.values(options.keys)) {
      candidates.push(key);
    }
  }

  return candidates;
}

export function matchesExpectedString(
  actual: unknown,
  expected: string | readonly string[],
): boolean {
  if (!isString(actual)) return false;
  return isArray(expected) ? expected.includes(actual) : actual === expected;
}

export function matchesAudience(actual: unknown, expected: string | readonly string[]): boolean {
  const expectedList = isArray(expected) ? expected : [expected];
  if (isString(actual)) {
    return expectedList.includes(actual);
  }
  if (isArray(actual)) {
    return actual.some((item) => isString(item) && expectedList.includes(item));
  }
  return false;
}
