import { AuthConfigurationError, AuthCryptoError } from "../../errors.ts";
import { timingSafeEqualBytes } from "../token.ts";
import type { JwtAlgorithm, JwtSecret } from "./types.ts";
import { isString, isUint8Array } from "@sunxjs/core/internal";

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

export function assertValidAlgorithm(alg: unknown): JwtAlgorithm {
  if (!isString(alg) || !VALID_ALGORITHMS.has(alg as JwtAlgorithm)) {
    throw new AuthConfigurationError(`Unsupported JWT algorithm "${String(alg)}".`);
  }
  return alg as JwtAlgorithm;
}

export function assertSecretNonEmpty(secret: JwtSecret, alg: JwtAlgorithm): void {
  if (isString(secret)) {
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
  if (isUint8Array(secret)) {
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

export async function signBytes(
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

export async function verifyBytes(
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
