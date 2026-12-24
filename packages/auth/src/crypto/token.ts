import { timingSafeEqual } from "node:crypto";
import { AuthConfigurationError } from "../errors.ts";
import { isNumber, isString } from "@sunxjs/core/internal";

const MIN_TOKEN_BYTES = 16;
const MAX_TOKEN_BYTES = 256;
const DEFAULT_TOKEN_BYTES = 32;

/**
 * 常量时间字节比较；长度不同时仍执行一次等长虚拟比对，减少长度侧信道差异。
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    if (a.byteLength > 0) {
      timingSafeEqual(a, a);
    }
    return false;
  }
  if (a.byteLength === 0) return true;
  return timingSafeEqual(a, b);
}

/** 常量时间 UTF-8 字符串比较。 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return timingSafeEqualBytes(bufA, bufB);
}

/** 使用 Bun 原生硬件加速 `CryptoHasher` 计算 SHA-256 十六进制摘要。 */
export function sha256Hex(input: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

/** 使用 Bun 原生 `CryptoHasher` 计算 SHA-256 Base64URL 摘要（无 `=` 填充）。 */
export function sha256Base64Url(input: string | Uint8Array): string {
  const digest = new Bun.CryptoHasher("sha256").update(input).digest();
  return Buffer.from(digest.buffer, digest.byteOffset, digest.byteLength).toString("base64url");
}

export interface GenerateOpaqueTokenOptions {
  /** 随机熵字节数，默认 `32`（256 bit），允许范围 `16`–`256`。 */
  readonly byteLength?: number;
  /** 可选固定前缀（如 `"sxa_"`），不可包含空白字符或 `.`。 */
  readonly prefix?: string;
}

/** 使用 CSPRNG (`crypto.getRandomValues`) 生成高熵 Base64URL 不透明令牌。 */
export function generateOpaqueToken(options: number | GenerateOpaqueTokenOptions = {}): string {
  const byteLength = isNumber(options) ? options : (options.byteLength ?? DEFAULT_TOKEN_BYTES);
  const prefix = isNumber(options) ? "" : (options.prefix ?? "");

  if (
    !isNumber(byteLength) ||
    !Number.isInteger(byteLength) ||
    byteLength < MIN_TOKEN_BYTES ||
    byteLength > MAX_TOKEN_BYTES
  ) {
    throw new AuthConfigurationError(
      `Opaque token byteLength must be an integer between ${MIN_TOKEN_BYTES} and ${MAX_TOKEN_BYTES}.`,
    );
  }
  if (!isString(prefix) || /[\s.]/.test(prefix)) {
    throw new AuthConfigurationError(
      'Opaque token prefix must be a string without whitespace or "." characters.',
    );
  }

  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64url",
  );
  return prefix.length > 0 ? `${prefix}${encoded}` : encoded;
}
