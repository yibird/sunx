/** 解析后的单条 `Set-Cookie` 记录。 */
import { isFunc } from "@sunxjs/core/internal";

export interface ParsedSetCookie {
  readonly name: string;
  readonly value: string;
  readonly expires?: Date;
  readonly maxAge?: number;
  readonly path?: string;
  readonly domain?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: string;
  readonly raw: string;
}

export function parseSetCookieLine(line: string): ParsedSetCookie | undefined {
  const parts = line.split(";");
  const pair = parts[0]?.trim();
  if (!pair) return undefined;
  const eq = pair.indexOf("=");
  if (eq <= 0) return undefined;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  let expires: Date | undefined;
  let maxAge: number | undefined;
  let path: string | undefined;
  let domain: string | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: string | undefined;

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i]!.trim();
    if (!attr) continue;
    const idx = attr.indexOf("=");
    const key = (idx === -1 ? attr : attr.slice(0, idx)).trim().toLowerCase();
    const val = idx === -1 ? "" : attr.slice(idx + 1).trim();
    if (key === "max-age") {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) maxAge = parsed;
    } else if (key === "expires") {
      const parsed = new Date(val);
      if (!Number.isNaN(parsed.getTime())) expires = parsed;
    } else if (key === "path") {
      path = val;
    } else if (key === "domain") {
      domain = val;
    } else if (key === "secure") {
      secure = true;
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "samesite") {
      sameSite = val;
    }
  }

  return {
    name,
    value,
    ...(expires ? { expires } : {}),
    ...(maxAge !== undefined ? { maxAge } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(secure ? { secure } : {}),
    ...(httpOnly ? { httpOnly } : {}),
    ...(sameSite !== undefined ? { sameSite } : {}),
    raw: line,
  };
}

export function getSetCookieLines(headers: Headers): string[] {
  const fn = (headers as { getSetCookie?: () => string[] }).getSetCookie;
  if (isFunc(fn)) {
    return fn.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

export function mergeCookieHeader(
  existing: string | null,
  entries: ReadonlyMap<string, string>,
): string | undefined {
  const merged = new Map<string, string>();
  if (existing) {
    for (const segment of existing.split(";")) {
      const trimmed = segment.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        merged.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      }
    }
  }
  for (const [name, value] of entries) {
    merged.set(name, value);
  }
  if (merged.size === 0) return undefined;
  return [...merged.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
