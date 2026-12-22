import type { AuthClock } from "../../contracts.ts";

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
