import { assertDurationMs, systemAuthClock, type AuthClock } from "../contracts.ts";
import { AuthConfigurationError, AuthCryptoError, AuthUnauthenticatedError } from "../errors.ts";
import { timingSafeEqualBytes } from "./token.ts";

/** 支持的 JWS 算法白名单（永不支持 `"none"`）。 */
export type JwtAlgorithm = "HS256" | "HS384" | "HS512" | "RS256" | "ES256" | "EdDSA";

export type JwtSecret = string | Uint8Array | CryptoKey;
export type JwtKeyRing = Readonly<Record<string, JwtSecret>>;

export interface JwtHeader {
  readonly alg: JwtAlgorithm;
  readonly typ?: string;
  readonly kid?: string;
  readonly [key: string]: unknown;
}

export interface JwtClaims {
  readonly iss?: string;
  readonly sub?: string;
  readonly aud?: string | readonly string[];
  readonly exp?: number;
  readonly nbf?: number;
  readonly iat?: number;
  readonly jti?: string;
  readonly [claim: string]: unknown;
}

export interface JwtSignOptions {
  readonly algorithm?: JwtAlgorithm;
  readonly secret: JwtSecret;
  readonly kid?: string;
  /** 过期时长（毫秒）。 */
  readonly expiresIn?: number;
  /** 生效延迟时长（毫秒）。 */
  readonly notBefore?: number;
  readonly issuer?: string;
  readonly audience?: string | readonly string[];
  readonly subject?: string;
  readonly jwtId?: string;
  readonly issuedAt?: number;
  readonly clock?: AuthClock;
}

export interface JwtVerifyOptions {
  /** 显式算法白名单（必填，拒绝 `"none"` 与算法混淆攻击）。 */
  readonly algorithms: readonly JwtAlgorithm[];
  /** 单密钥或轮换中的对称密钥数组。 */
  readonly secret?: JwtSecret | readonly (string | Uint8Array)[];
  /** 按 `kid` 索引的密钥环（支持平滑密钥轮换）。 */
  readonly keys?: JwtKeyRing;
  readonly issuer?: string | readonly string[];
  readonly audience?: string | readonly string[];
  readonly subject?: string;
  /** 允许的时钟偏差（毫秒），默认 `0`。 */
  readonly clockToleranceMs?: number;
  /** 拒绝超大令牌的字符串长度上限，默认 `8192`。 */
  readonly maxTokenLength?: number;
  /** 基于 `iat` 的最大令牌存活时长（毫秒）。 */
  readonly maxAge?: number;
  readonly realm?: string;
  readonly clock?: AuthClock;
}

export interface VerifiedJwt<TPayload extends JwtClaims = JwtClaims> {
  readonly header: JwtHeader;
  readonly payload: TPayload;
}

const VALID_ALGORITHMS = new Set<JwtAlgorithm>([
  "HS256",
  "HS384",
  "HS512",
  "RS256",
  "ES256",
  "EdDSA",
]);

const HMAC_HASH: Readonly<Record<"HS256" | "HS384" | "HS512", "sha256" | "sha384" | "sha512">> =
  Object.freeze({
    HS256: "sha256",
    HS384: "sha384",
    HS512: "sha512",
  });

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_MAX_TOKEN_LENGTH = 8192;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey !== "undefined" && value instanceof CryptoKey;
}

function isHmacAlg(alg: JwtAlgorithm): alg is "HS256" | "HS384" | "HS512" {
  return alg === "HS256" || alg === "HS384" || alg === "HS512";
}

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}

function encodeBase64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeBase64UrlBytes(segment: string, realm: string): Uint8Array {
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

function sanitizeJsonObject(value: unknown, realm: string, part: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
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

function splitCompactJws(
  token: string,
  maxLength: number,
  realm: string,
): readonly [string, string, string] {
  if (typeof token !== "string" || token.length === 0) {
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

function webCryptoAlgorithmFor(alg: JwtAlgorithm): Parameters<typeof crypto.subtle.sign>[0] {
  switch (alg) {
    case "HS256":
    case "HS384":
    case "HS512":
      return { name: "HMAC" };
    case "RS256":
      return { name: "RSASSA-PKCS1-v1_5" };
    case "ES256":
      return { name: "ECDSA", hash: "SHA-256" };
    case "EdDSA":
      return "Ed25519";
  }
}

function assertValidAlgorithm(alg: unknown): JwtAlgorithm {
  if (typeof alg !== "string" || !VALID_ALGORITHMS.has(alg as JwtAlgorithm)) {
    throw new AuthConfigurationError(`Unsupported JWT algorithm "${String(alg)}".`);
  }
  return alg as JwtAlgorithm;
}

function assertSecretNonEmpty(secret: JwtSecret, alg: JwtAlgorithm): void {
  if (typeof secret === "string") {
    if (secret.length === 0) {
      throw new AuthConfigurationError("JWT secret string must not be empty.");
    }
    if (!isHmacAlg(alg)) {
      throw new AuthConfigurationError(
        `JWT algorithm "${alg}" requires a Web Crypto CryptoKey, not a string secret.`,
      );
    }
    return;
  }
  if (secret instanceof Uint8Array) {
    if (secret.byteLength === 0) {
      throw new AuthConfigurationError("JWT secret Uint8Array must not be empty.");
    }
    if (!isHmacAlg(alg)) {
      throw new AuthConfigurationError(
        `JWT algorithm "${alg}" requires a Web Crypto CryptoKey, not a Uint8Array secret.`,
      );
    }
    return;
  }
  if (!isCryptoKey(secret)) {
    throw new AuthConfigurationError("JWT secret must be a string, Uint8Array, or CryptoKey.");
  }
}

async function signBytes(
  alg: JwtAlgorithm,
  secret: JwtSecret,
  signingInput: string,
): Promise<Uint8Array> {
  if (isHmacAlg(alg) && !isCryptoKey(secret)) {
    const hashName = HMAC_HASH[alg];
    const digest = new Bun.CryptoHasher(hashName, secret as string | Uint8Array)
      .update(signingInput)
      .digest();
    return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
  }
  if (!isCryptoKey(secret)) {
    throw new AuthConfigurationError(`Algorithm "${alg}" requires a Web Crypto CryptoKey.`);
  }
  const inputBytes = toBufferSource(Buffer.from(signingInput, "utf8"));
  try {
    const signature = await crypto.subtle.sign(webCryptoAlgorithmFor(alg), secret, inputBytes);
    return new Uint8Array(signature);
  } catch (cause) {
    throw new AuthCryptoError(`Failed to sign JWT using algorithm "${alg}".`, { cause });
  }
}

async function verifyBytes(
  alg: JwtAlgorithm,
  secret: JwtSecret,
  signingInput: string,
  signature: Uint8Array,
): Promise<boolean> {
  if (isHmacAlg(alg) && !isCryptoKey(secret)) {
    const hashName = HMAC_HASH[alg];
    const expected = new Bun.CryptoHasher(hashName, secret as string | Uint8Array)
      .update(signingInput)
      .digest();
    return timingSafeEqualBytes(
      new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength),
      signature,
    );
  }
  if (!isCryptoKey(secret)) {
    return false;
  }
  try {
    return await crypto.subtle.verify(
      webCryptoAlgorithmFor(alg),
      secret,
      toBufferSource(signature),
      toBufferSource(Buffer.from(signingInput, "utf8")),
    );
  } catch {
    return false;
  }
}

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

/** 仅解析未验签的 JWT Header（不可用于信任判断，仅作诊断或 `kid` 预览）。 */
export function decodeJwtHeader(token: string, realm = "default"): JwtHeader {
  const [encodedHeader] = splitCompactJws(token, DEFAULT_MAX_TOKEN_LENGTH, realm);
  try {
    const raw = Buffer.from(decodeBase64UrlBytes(encodedHeader, realm)).toString("utf8");
    const header = sanitizeJsonObject(JSON.parse(raw), realm, "header");
    if (typeof header.alg !== "string") {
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

function resolveCandidateKeys(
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
    if (Array.isArray(options.secret)) {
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

function matchesExpectedString(actual: unknown, expected: string | readonly string[]): boolean {
  if (typeof actual !== "string") return false;
  return Array.isArray(expected) ? expected.includes(actual) : actual === expected;
}

function matchesAudience(actual: unknown, expected: string | readonly string[]): boolean {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  if (typeof actual === "string") {
    return expectedList.includes(actual);
  }
  if (Array.isArray(actual)) {
    return actual.some((item) => typeof item === "string" && expectedList.includes(item));
  }
  return false;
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
