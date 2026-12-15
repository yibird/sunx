import { describe, expect, it } from "bun:test";
import {
  AuthCryptoError,
  AuthUnauthenticatedError,
  decodeJwtHeader,
  decodeJwtPayload,
  generateOpaqueToken,
  hashPassword,
  needsPasswordRehash,
  sha256Base64Url,
  sha256Hex,
  signJwt,
  timingSafeEqualBytes,
  timingSafeEqualString,
  verifyJwt,
  verifyPassword,
} from "../index.ts";

describe("@sunxjs/auth crypto primitives", () => {
  describe("password hashing (Bun.password)", () => {
    it("hashes, verifies, and detects rehash needs for argon2id and bcrypt", async () => {
      const argonHash = await hashPassword("S3cur3-P@ssword!", {
        algorithm: "argon2id",
        memoryCost: 4096,
        timeCost: 1,
      });
      expect(argonHash.startsWith("$argon2id$")).toBe(true);
      expect(await verifyPassword("S3cur3-P@ssword!", argonHash)).toBe(true);
      expect(await verifyPassword("wrong-password", argonHash)).toBe(false);
      expect(
        needsPasswordRehash(argonHash, { algorithm: "argon2id", memoryCost: 4096, timeCost: 1 }),
      ).toBe(false);
      expect(
        needsPasswordRehash(argonHash, { algorithm: "argon2id", memoryCost: 8192, timeCost: 1 }),
      ).toBe(true);
      expect(needsPasswordRehash(argonHash, { algorithm: "bcrypt", cost: 4 })).toBe(true);

      const bcryptHash = await hashPassword("bcrypt-pass", { algorithm: "bcrypt", cost: 4 });
      expect(bcryptHash.startsWith("$2")).toBe(true);
      expect(await verifyPassword("bcrypt-pass", bcryptHash)).toBe(true);
      expect(await verifyPassword("bad", bcryptHash)).toBe(false);
      expect(needsPasswordRehash(bcryptHash, { algorithm: "bcrypt", cost: 4 })).toBe(false);
      expect(needsPasswordRehash(bcryptHash, { algorithm: "bcrypt", cost: 10 })).toBe(true);
    });

    it("guards against empty or oversized password inputs", async () => {
      await expect(hashPassword("")).rejects.toThrow(AuthCryptoError);
      await expect(hashPassword("a".repeat(2000), { maxPasswordBytes: 128 })).rejects.toThrow(
        AuthCryptoError,
      );
      expect(await verifyPassword("", "$argon2id$v=19$m=4096,t=1,p=1$bad$bad")).toBe(false);
      expect(
        await verifyPassword("a".repeat(2000), "$argon2id$bad", { maxPasswordBytes: 128 }),
      ).toBe(false);
    });
  });

  describe("opaque tokens, SHA-256 digests, and timing-safe comparison", () => {
    it("generates high-entropy base64url tokens with optional prefix", () => {
      const t1 = generateOpaqueToken();
      const t2 = generateOpaqueToken({ byteLength: 32, prefix: "sxa_" });
      expect(t1.length).toBeGreaterThanOrEqual(43);
      expect(t2.startsWith("sxa_")).toBe(true);
      expect(t1).not.toBe(t2);
      expect(sha256Hex("hello")).toBe(
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      );
      expect(sha256Base64Url("hello")).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it("compares byte arrays and strings in constant time", () => {
      expect(timingSafeEqualString("secret-token", "secret-token")).toBe(true);
      expect(timingSafeEqualString("secret-token", "secret-tokeN")).toBe(false);
      expect(timingSafeEqualString("short", "much-longer-string")).toBe(false);
      expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
      expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(
        false,
      );
      expect(timingSafeEqualBytes(new Uint8Array([]), new Uint8Array([]))).toBe(true);
    });
  });

  describe("JWT signing and verification (RFC 7519)", () => {
    it("signs and verifies HS256 / HS512 with claims and key rotation (kid & secret array)", async () => {
      let now = 1_700_000_000_000;
      const clock = { now: () => now };

      const token = await signJwt(
        { role: "admin" },
        {
          algorithm: "HS256",
          secret: "key-v2-secret-32-bytes-minimum!!",
          kid: "v2",
          issuer: "sunx-auth",
          audience: ["api", "web"],
          subject: "u-42",
          jwtId: "jti-1",
          expiresIn: 10 * 60_000,
          notBefore: 5_000,
          clock,
        },
      );

      expect(decodeJwtHeader(token)).toMatchObject({ alg: "HS256", typ: "JWT", kid: "v2" });
      expect(decodeJwtPayload(token)).toMatchObject({ sub: "u-42", jti: "jti-1", role: "admin" });

      // Not yet valid (nbf = +5s)
      await expect(
        verifyJwt(token, {
          algorithms: ["HS256"],
          keys: { v1: "old-secret", v2: "key-v2-secret-32-bytes-minimum!!" },
          issuer: "sunx-auth",
          audience: "api",
          clock,
        }),
      ).rejects.toMatchObject({
        name: "AuthUnauthenticatedError",
        reason: "invalid_token",
      });

      // Advance past nbf
      now += 6_000;
      const verified = await verifyJwt<{ readonly role: string }>(token, {
        algorithms: ["HS256"],
        keys: { v1: "old-secret", v2: "key-v2-secret-32-bytes-minimum!!" },
        issuer: "sunx-auth",
        audience: "api",
        subject: "u-42",
        clock,
      });
      expect(verified.payload.role).toBe("admin");
      expect(verified.header.kid).toBe("v2");

      // Secret-array rotation without kid
      const hs512 = await signJwt(
        { scope: "billing" },
        { algorithm: "HS512", secret: "old-rotating-secret", expiresIn: 60_000, clock },
      );
      const rotated = await verifyJwt(hs512, {
        algorithms: ["HS512"],
        secret: ["new-rotating-secret", "old-rotating-secret"],
        clock,
      });
      expect(rotated.payload.scope).toBe("billing");

      // Expired check returns exact AuthUnauthenticatedError with reason="expired"
      now += 15 * 60_000;
      try {
        await verifyJwt(token, {
          algorithms: ["HS256"],
          keys: { v2: "key-v2-secret-32-bytes-minimum!!" },
          clock,
        });
        expect.unreachable("should have rejected expired JWT");
      } catch (err) {
        expect(err).toBeInstanceOf(AuthUnauthenticatedError);
        const authErr = err as AuthUnauthenticatedError;
        expect(authErr.name).toBe("AuthUnauthenticatedError");
        expect(authErr.reason).toBe("expired");
      }
    });

    it("rejects alg=none, algorithm confusion, tampered payloads, and mismatched issuer/audience", async () => {
      const secret = "super-secret-signing-key-2026";
      const valid = await signJwt(
        { sub: "u-1" },
        { algorithm: "HS256", secret, issuer: "issuer-a" },
      );
      const [h, p, s] = valid.split(".");

      // alg=none forgery
      const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
        "base64url",
      );
      await expect(
        verifyJwt(`${noneHeader}.${p}.${s}`, { algorithms: ["HS256"], secret }),
      ).rejects.toMatchObject({ name: "AuthUnauthenticatedError", reason: "invalid_token" });

      // Tampered payload
      const tamperedPayload = Buffer.from(JSON.stringify({ sub: "admin" })).toString("base64url");
      await expect(
        verifyJwt(`${h}.${tamperedPayload}.${s}`, { algorithms: ["HS256"], secret }),
      ).rejects.toMatchObject({ name: "AuthUnauthenticatedError", reason: "invalid_token" });

      // Disallowed algorithm
      await expect(verifyJwt(valid, { algorithms: ["HS512"], secret })).rejects.toMatchObject({
        name: "AuthUnauthenticatedError",
        reason: "invalid_token",
      });

      // Wrong issuer
      await expect(
        verifyJwt(valid, { algorithms: ["HS256"], secret, issuer: "issuer-b" }),
      ).rejects.toMatchObject({ name: "AuthUnauthenticatedError", reason: "invalid_token" });
    });

    it("supports asymmetric Web Crypto ES256 and EdDSA keys", async () => {
      const ecKeys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ]);
      const ecToken = await signJwt(
        { sub: "ec-user" },
        { algorithm: "ES256", secret: ecKeys.privateKey, expiresIn: 5 * 60_000 },
      );
      const ecVerified = await verifyJwt(ecToken, {
        algorithms: ["ES256"],
        secret: ecKeys.publicKey,
      });
      expect(ecVerified.payload.sub).toBe("ec-user");

      const edKeys = (await crypto.subtle.generateKey("Ed25519", true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const edToken = await signJwt(
        { sub: "ed-user" },
        { algorithm: "EdDSA", secret: edKeys.privateKey, expiresIn: 5 * 60_000 },
      );
      const edVerified = await verifyJwt(edToken, {
        algorithms: ["EdDSA"],
        secret: edKeys.publicKey,
      });
      expect(edVerified.payload.sub).toBe("ed-user");
    });
  });
});
