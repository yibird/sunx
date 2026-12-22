import { assertDurationMs, systemAuthClock } from "../../contracts.ts";
import { AuthConfigurationError, AuthUnauthenticatedError } from "../../errors.ts";
import type {
  JwtAlgorithm,
  JwtHeader,
  JwtClaims,
  JwtSignOptions,
  JwtVerifyOptions,
  VerifiedJwt,
} from "./types.ts";
import {
  DEFAULT_MAX_TOKEN_LENGTH,
  encodeBase64UrlJson,
  decodeBase64UrlBytes,
  sanitizeJsonObject,
  splitCompactJws,
} from "./encoding.ts";
import {
  assertValidAlgorithm,
  assertSecretNonEmpty,
  signBytes,
  verifyBytes,
} from "./algorithms.ts";
import { resolveCandidateKeys, matchesExpectedString, matchesAudience } from "./claims.ts";

/**
 * 签发紧凑 JWS (`header.payload.signature`)，零第三方依赖，支持 HMAC（`HS256`/`HS384`/`HS512`）与 Web Crypto 非对称算法（`RS256`/`ES256`/`EdDSA`）。
 */
export async function signJwt(
  payload: Readonly<Record<string, unknown>>,
  options: JwtSignOptions,
): Promise<string> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new AuthConfigurationError("JWT payload must be a plain object.");
  }
  if (typeof options !== "object" || options === null) {
    throw new AuthConfigurationError("signJwt options must be an object.");
  }

  const alg = assertValidAlgorithm(options.algorithm ?? "HS256");
  assertSecretNonEmpty(options.secret, alg);

  const clock = options.clock ?? systemAuthClock;
  const nowSec = Math.floor(clock.now() / 1000);
  const iat = options.issuedAt ?? (typeof payload.iat === "number" ? payload.iat : nowSec);

  const claims: Record<string, unknown> = { ...payload, iat };
  if (options.expiresIn !== undefined) {
    const ttlMs = assertDurationMs(options.expiresIn, "jwt.expiresIn");
    claims.exp = iat + Math.ceil(ttlMs / 1000);
  }
  if (options.notBefore !== undefined) {
    const nbfMs = assertDurationMs(options.notBefore, "jwt.notBefore");
    claims.nbf = iat + Math.floor(nbfMs / 1000);
  }
  if (options.issuer !== undefined) claims.iss = options.issuer;
  if (options.audience !== undefined) claims.aud = options.audience;
  if (options.subject !== undefined) claims.sub = options.subject;
  if (options.jwtId !== undefined) claims.jti = options.jwtId;

  const header: Record<string, unknown> = {
    alg,
    typ: "JWT",
    ...(options.kid === undefined ? {} : { kid: options.kid }),
  };

  const encodedHeader = encodeBase64UrlJson(header);
  const encodedPayload = encodeBase64UrlJson(claims);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await signBytes(alg, options.secret, signingInput);
  const encodedSignature = Buffer.from(
    signature.buffer,
    signature.byteOffset,
    signature.byteLength,
  ).toString("base64url");

  return `${signingInput}.${encodedSignature}`;
}

/**
 * 严格验签并校验 JWT 标准声明（算法白名单、`kid` 密钥环轮换、`exp`、`nbf`、`maxAge`、`iss`、`aud`、`sub`）。
 * 过期抛出 `AuthUnauthenticatedError("expired")`（`SXA13004`），签名或声明无效抛出 `AuthUnauthenticatedError("invalid_token")`（`SXA13003`）。
 */
export async function verifyJwt<TPayload extends JwtClaims = JwtClaims>(
  token: string,
  options: JwtVerifyOptions,
): Promise<VerifiedJwt<TPayload>> {
  if (typeof options !== "object" || options === null) {
    throw new AuthConfigurationError("verifyJwt options must be an object.");
  }
  if (!Array.isArray(options.algorithms) || options.algorithms.length === 0) {
    throw new AuthConfigurationError("verifyJwt requires a non-empty algorithms allowlist.");
  }
  const allowedAlgs = new Set<JwtAlgorithm>();
  for (const alg of options.algorithms) {
    allowedAlgs.add(assertValidAlgorithm(alg));
  }
  if (options.secret === undefined && options.keys === undefined) {
    throw new AuthConfigurationError("verifyJwt requires either secret or keys.");
  }

  const realm = options.realm ?? "default";
  const maxLength = options.maxTokenLength ?? DEFAULT_MAX_TOKEN_LENGTH;
  const clockToleranceMs = options.clockToleranceMs ?? 0;
  if (!Number.isFinite(clockToleranceMs) || clockToleranceMs < 0) {
    throw new AuthConfigurationError("jwt.clockToleranceMs must be a non-negative number.");
  }
  const maxAgeMs =
    options.maxAge === undefined ? undefined : assertDurationMs(options.maxAge, "jwt.maxAge");

  const [encodedHeader, encodedPayload, encodedSig] = splitCompactJws(token, maxLength, realm);

  let headerObj: Record<string, unknown>;
  let payloadObj: Record<string, unknown>;
  try {
    headerObj = sanitizeJsonObject(
      JSON.parse(Buffer.from(decodeBase64UrlBytes(encodedHeader, realm)).toString("utf8")),
      realm,
      "header",
    );
    payloadObj = sanitizeJsonObject(
      JSON.parse(Buffer.from(decodeBase64UrlBytes(encodedPayload, realm)).toString("utf8")),
      realm,
      "payload",
    );
  } catch (error) {
    if (error instanceof AuthUnauthenticatedError) throw error;
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      cause: error,
      message: "JWT header or payload is not valid JSON.",
    });
  }

  const alg = headerObj.alg;
  if (typeof alg !== "string" || !allowedAlgs.has(alg as JwtAlgorithm)) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: `JWT algorithm "${String(alg)}" is not allowed.`,
    });
  }
  if (headerObj.kid !== undefined && typeof headerObj.kid !== "string") {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT kid header must be a string.",
    });
  }

  const header = headerObj as JwtHeader;
  const signature = decodeBase64UrlBytes(encodedSig, realm);
  const candidates = resolveCandidateKeys(header, options, realm);
  if (candidates.length === 0) {
    throw new AuthConfigurationError("No JWT verification keys available.");
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  let signatureValid = false;
  for (const key of candidates) {
    if (await verifyBytes(alg as JwtAlgorithm, key, signingInput, signature)) {
      signatureValid = true;
      break;
    }
  }
  if (!signatureValid) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT signature verification failed.",
    });
  }

  const clock = options.clock ?? systemAuthClock;
  const nowSec = clock.now() / 1000;
  const toleranceSec = clockToleranceMs / 1000;

  if (payloadObj.exp !== undefined) {
    if (typeof payloadObj.exp !== "number" || !Number.isFinite(payloadObj.exp)) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm,
        message: "JWT exp claim must be a finite number.",
      });
    }
    if (nowSec >= payloadObj.exp + toleranceSec) {
      throw new AuthUnauthenticatedError("expired", {
        realm,
        sessionId: typeof payloadObj.jti === "string" ? payloadObj.jti : undefined,
        message: "JWT has expired.",
      });
    }
  }

  if (payloadObj.nbf !== undefined) {
    if (typeof payloadObj.nbf !== "number" || !Number.isFinite(payloadObj.nbf)) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm,
        message: "JWT nbf claim must be a finite number.",
      });
    }
    if (nowSec + toleranceSec < payloadObj.nbf) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm,
        message: "JWT is not yet valid (nbf).",
      });
    }
  }

  if (maxAgeMs !== undefined) {
    if (typeof payloadObj.iat !== "number" || !Number.isFinite(payloadObj.iat)) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm,
        message: "JWT iat claim is required when maxAge is configured.",
      });
    }
    if (nowSec >= payloadObj.iat + maxAgeMs / 1000 + toleranceSec) {
      throw new AuthUnauthenticatedError("expired", {
        realm,
        sessionId: typeof payloadObj.jti === "string" ? payloadObj.jti : undefined,
        message: "JWT exceeded maximum age.",
      });
    }
  }

  if (options.issuer !== undefined && !matchesExpectedString(payloadObj.iss, options.issuer)) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT issuer mismatch.",
    });
  }
  if (options.audience !== undefined && !matchesAudience(payloadObj.aud, options.audience)) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT audience mismatch.",
    });
  }
  if (options.subject !== undefined && payloadObj.sub !== options.subject) {
    throw new AuthUnauthenticatedError("invalid_token", {
      realm,
      message: "JWT subject mismatch.",
    });
  }

  return Object.freeze({
    header: Object.freeze(header),
    payload: Object.freeze(payloadObj) as TPayload,
  });
}
