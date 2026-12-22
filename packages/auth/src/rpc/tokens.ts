import type { RpcAuthOptions } from "./types.ts";
import { parseCookieHeader, verifySignedCookie } from "./cookies.ts";

export function extractRpcToken(
  headers: Headers,
  options: RpcAuthOptions,
  secrets: readonly string[] | undefined,
): { readonly token: string; readonly source: "header" | "cookie" } | undefined {
  const headerName = options.header ?? "authorization";
  const scheme = options.scheme === undefined ? "Bearer" : options.scheme;
  const raw = headers.get(headerName);
  if (raw) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (scheme === null || scheme === "") {
        return { token: trimmed, source: "header" };
      }
      const prefix = `${scheme} `;
      if (
        trimmed.length > prefix.length &&
        trimmed.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
      ) {
        const token = trimmed.slice(prefix.length).trim();
        if (token.length > 0) return { token, source: "header" };
      }
    }
  }
  if (options.cookieName) {
    const rawCookie = parseCookieHeader(headers.get("cookie"), options.cookieName);
    if (rawCookie && rawCookie.length > 0) {
      const token = secrets
        ? verifySignedCookie(options.cookieName, rawCookie, secrets)
        : rawCookie;
      if (token && token.length > 0) return { token, source: "cookie" };
    }
  }
  return undefined;
}
