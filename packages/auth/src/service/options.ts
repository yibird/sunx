import {
  assertDurationMs,
  assertNonNegativeDurationMs,
  type AuthSchema,
  type AuthSession,
  type AuthSessionRecord,
} from "../contracts.ts";
import type { JwtAlgorithm, JwtSecret } from "../crypto/jwt/types.ts";
import { AuthConfigurationError } from "../errors.ts";
import type { AuthJwtModeOptions, NormalizedJwtConfig } from "./types.ts";

export function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toPublicSession<TSchema extends AuthSchema>(
  record: AuthSessionRecord,
): AuthSession<TSchema> {
  return Object.freeze({
    sessionId: record.sessionId,
    realm: record.realm as TSchema["realm"],
    subjectId: record.subjectId as TSchema["subjectId"],
    ...(record.device === undefined ? {} : { device: record.device as TSchema["device"] }),
    data: Object.freeze({ ...record.data }) as Readonly<TSchema["data"]>,
    createdAt: record.createdAt,
    lastActiveAt: record.lastActiveAt,
    expiresAt: record.expiresAt,
    ...(record.activeExpiresAt === undefined ? {} : { activeExpiresAt: record.activeExpiresAt }),
  });
}

export function parseOpaqueToken(
  raw: string,
  tokenPrefix: string,
): { readonly sessionId: string; readonly secret: string } | undefined {
  let body = raw;
  if (tokenPrefix.length > 0) {
    if (!body.startsWith(tokenPrefix)) return undefined;
    body = body.slice(tokenPrefix.length);
  }
  const dotIndex = body.indexOf(".");
  if (dotIndex <= 0 || dotIndex !== body.lastIndexOf(".")) return undefined;
  const sessionId = body.slice(0, dotIndex);
  const secret = body.slice(dotIndex + 1);
  if (sessionId.length === 0 || secret.length < 16) return undefined;
  return { sessionId, secret };
}

export function normalizeJwtConfig(jwt: AuthJwtModeOptions | undefined): NormalizedJwtConfig {
  if (!jwt || typeof jwt !== "object" || Array.isArray(jwt)) {
    throw new AuthConfigurationError(
      'JWT configuration ("jwt") is required for jwt/hybrid-jwt mode.',
    );
  }
  const algorithm: JwtAlgorithm = jwt.algorithm ?? "HS256";
  const algorithms: readonly JwtAlgorithm[] =
    jwt.algorithms !== undefined && jwt.algorithms.length > 0 ? [...jwt.algorithms] : [algorithm];

  let signingKey: JwtSecret | undefined;
  let signingKeyId = jwt.signingKeyId;

  if (jwt.keys !== undefined) {
    const entries = Object.entries(jwt.keys);
    if (entries.length === 0) {
      throw new AuthConfigurationError("jwt.keys must not be empty.");
    }
    if (signingKeyId !== undefined) {
      signingKey = jwt.keys[signingKeyId];
      if (signingKey === undefined) {
        throw new AuthConfigurationError(
          `jwt.signingKeyId "${signingKeyId}" does not exist in jwt.keys.`,
        );
      }
    } else if (jwt.secret === undefined) {
      if (entries.length === 1) {
        signingKeyId = entries[0]![0];
        signingKey = entries[0]![1];
      } else {
        throw new AuthConfigurationError(
          "jwt.signingKeyId is required when jwt.keys has multiple entries without jwt.secret.",
        );
      }
    }
  }

  if (signingKey === undefined && jwt.secret !== undefined) {
    if (Array.isArray(jwt.secret)) {
      if (jwt.secret.length === 0) {
        throw new AuthConfigurationError("jwt.secret array must not be empty.");
      }
      signingKey = jwt.secret[0];
    } else {
      signingKey = jwt.secret as JwtSecret;
    }
  }

  if (signingKey === undefined) {
    throw new AuthConfigurationError("jwt requires either secret or keys.");
  }

  return {
    algorithm,
    algorithms,
    signingKey,
    ...(signingKeyId === undefined ? {} : { signingKeyId }),
    ...(jwt.secret === undefined ? {} : { verifySecret: jwt.secret }),
    ...(jwt.keys === undefined ? {} : { verifyKeys: jwt.keys }),
    ...(jwt.issuer === undefined ? {} : { issuer: jwt.issuer }),
    ...(jwt.audience === undefined ? {} : { audience: jwt.audience }),
    clockToleranceMs: jwt.clockToleranceMs ?? 0,
    ...(jwt.maxTokenLength === undefined ? {} : { maxTokenLength: jwt.maxTokenLength }),
  };
}

/** 校验 `AuthService` 配置合法性，供 `AuthService` 构造与 `AuthModule.forRoot` 快速失败复用。 */
export function validateAuthServiceOptions(options: unknown): void {
  if (options === undefined) return;
  if (!isObjectLike(options)) {
    throw new AuthConfigurationError("AuthService options must be an object.");
  }
  const mode = options.mode ?? "stateful";
  if (mode !== "stateful" && mode !== "jwt" && mode !== "hybrid-jwt") {
    throw new AuthConfigurationError('Auth mode must be "stateful", "jwt", or "hybrid-jwt".');
  }
  if (options.ttl !== undefined) assertDurationMs(options.ttl, "ttl");
  if (options.activeTimeout !== undefined) assertDurationMs(options.activeTimeout, "activeTimeout");
  if (options.renewThrottle !== undefined) {
    assertNonNegativeDurationMs(options.renewThrottle, "renewThrottle");
  }
  if (options.tombstoneTtl !== undefined) {
    assertNonNegativeDurationMs(options.tombstoneTtl, "tombstoneTtl");
  }
  if (
    options.tokenByteLength !== undefined &&
    (typeof options.tokenByteLength !== "number" ||
      !Number.isInteger(options.tokenByteLength) ||
      options.tokenByteLength < 16 ||
      options.tokenByteLength > 256)
  ) {
    throw new AuthConfigurationError("tokenByteLength must be an integer between 16 and 256.");
  }
  if (
    options.tokenPrefix !== undefined &&
    (typeof options.tokenPrefix !== "string" || /[\s.]/.test(options.tokenPrefix))
  ) {
    throw new AuthConfigurationError(
      'tokenPrefix must be a string without whitespace or "." characters.',
    );
  }
  if (options.concurrency !== undefined) {
    if (!isObjectLike(options.concurrency)) {
      throw new AuthConfigurationError("concurrency must be an object.");
    }
    const policy = options.concurrency.policy;
    if (
      policy !== undefined &&
      policy !== "allow" &&
      policy !== "replace-same-device" &&
      policy !== "replace-all"
    ) {
      throw new AuthConfigurationError(
        'concurrency.policy must be "allow", "replace-same-device", or "replace-all".',
      );
    }
    const maxSessions = options.concurrency.maxSessions;
    if (
      maxSessions !== undefined &&
      (typeof maxSessions !== "number" || !Number.isInteger(maxSessions) || maxSessions < 1)
    ) {
      throw new AuthConfigurationError("concurrency.maxSessions must be a positive integer.");
    }
  }
  if (mode === "jwt" || mode === "hybrid-jwt") {
    normalizeJwtConfig(options.jwt as AuthJwtModeOptions | undefined);
  }
  if (options.permissionCache !== undefined) {
    if (!isObjectLike(options.permissionCache) || !isObjectLike(options.permissionCache.cache)) {
      throw new AuthConfigurationError("permissionCache must provide a valid cache instance.");
    }
    if (options.permissionCache.ttl !== undefined) {
      assertDurationMs(options.permissionCache.ttl, "permissionCache.ttl");
    }
  }
}
