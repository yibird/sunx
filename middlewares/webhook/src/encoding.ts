// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";
import type { WebhookSecret, WebhookPreset, WebhookEncoding } from "./types.ts";

export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder();

export function normalizeSecretBytes(secret: WebhookSecret, preset: WebhookPreset): Uint8Array {
  if (secret instanceof Uint8Array) {
    if (secret.byteLength === 0) {
      throw new HttpDefinitionError("webhook secret Uint8Array must not be empty.");
    }
    return secret;
  }
  if (typeof secret !== "string" || secret.length === 0) {
    throw new HttpDefinitionError("webhook secret must be a non-empty string or Uint8Array.");
  }
  if (preset === "standard" && secret.startsWith("whsec_")) {
    const rawB64 = secret.slice(6);
    if (!rawB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
      throw new HttpDefinitionError("webhook standard whsec_ secret contains invalid base64.");
    }
    const decoded = new Uint8Array(Buffer.from(rawB64, "base64"));
    if (decoded.byteLength === 0) {
      throw new HttpDefinitionError("webhook standard whsec_ secret decoded to empty bytes.");
    }
    return decoded;
  }
  return UTF8_ENCODER.encode(secret);
}

function decodeHexStrict(hex: string, expectedLen: number): Uint8Array | undefined {
  if (hex.length !== expectedLen * 2) return undefined;
  const out = new Uint8Array(expectedLen);
  for (let i = 0; i < expectedLen; i++) {
    const hi = hexChar(hex.charCodeAt(i * 2));
    const lo = hexChar(hex.charCodeAt(i * 2 + 1));
    if (hi === -1 || lo === -1) return undefined;
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function hexChar(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

export function decodeDigestStrict(
  raw: string,
  encoding: WebhookEncoding,
  expectedLen: number,
): Uint8Array | undefined {
  if (encoding === "hex") return decodeHexStrict(raw, expectedLen);
  if (encoding === "base64") {
    if (!raw || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return undefined;
    const buf = Buffer.from(raw, "base64");
    if (buf.byteLength !== expectedLen || buf.toString("base64") !== raw) return undefined;
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return undefined;
  const buf = Buffer.from(raw, "base64url");
  if (buf.byteLength !== expectedLen || buf.toString("base64url") !== raw) return undefined;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
