import { timingSafeEqualString } from "../crypto/token.ts";
import { AuthConfigurationError } from "../errors.ts";
import type { RpcAuthCookieOptions } from "./types.ts";
import { isArray, isString } from "@sunxjs/core/internal";

export function parseCookieHeader(header: string | null, cookieName: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name !== cookieName) continue;
    let value = part.slice(idx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

export function normalizeCookieSecrets(
  secret: string | readonly string[] | undefined,
): readonly string[] | undefined {
  if (secret === undefined) return undefined;
  const list = isString(secret) ? [secret] : secret;
  if (!isArray(list) || list.length === 0 || list.some((k) => !isString(k) || !k)) {
    throw new AuthConfigurationError(
      "RpcAuthOptions.cookieSecret must be a non-empty string or non-empty string array.",
    );
  }
  return list;
}

function cookieMac(name: string, value: string, secret: string): string {
  return Buffer.from(
    new Bun.CryptoHasher("sha256", secret).update(name).update("=").update(value).digest(),
  ).toString("base64url");
}

export function verifySignedCookie(
  name: string,
  raw: string,
  secrets: readonly string[],
): string | undefined {
  if (!raw.startsWith("s:")) return undefined;
  const dot = raw.lastIndexOf(".");
  if (dot < 2) return undefined;
  const value = raw.slice(2, dot);
  const mac = raw.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(mac)) return undefined;
  for (const secret of secrets) {
    if (timingSafeEqualString(cookieMac(name, value, secret), mac)) return value;
  }
  return undefined;
}

export function serializeSetCookie(
  name: string,
  value: string,
  opts: RpcAuthCookieOptions,
  secrets: readonly string[] | undefined,
  maxAgeSec?: number,
): string {
  const finalVal =
    secrets && value.length > 0 ? `s:${value}.${cookieMac(name, value, secrets[0]!)}` : value;
  const parts = [`${name}=${encodeURIComponent(finalVal)}`];
  const path = opts.path ?? "/";
  if (path) parts.push(`Path=${path}`);
  if (opts.domain) parts.push(`Domain=${opts.domain}`);
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  else if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  if (value.length === 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  if (opts.secure === true) parts.push("Secure");
  const sameSite = opts.sameSite ?? "lax";
  parts.push(`SameSite=${sameSite[0]!.toUpperCase()}${sameSite.slice(1)}`);
  return parts.join("; ");
}
