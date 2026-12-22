// @sunxjs/transform-ignore
import type { CacheHitStatus, ResponseCacheEntry } from "./contracts.ts";
import { matchesIfNoneMatch } from "./etag.ts";

const PRESERVED_304 = new Set([
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
]);

const STRIPPED_STORED_HEADERS = new Set([
  "age",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function mutateHeader(res: Response, name: string | false, value: CacheHitStatus): Response {
  if (name === false) return res;
  try {
    res.headers.set(name, value);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set(name, value);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export function buildCachedResponse(
  entry: ResponseCacheEntry,
  method: string,
  inmHeader: string | null,
  now: number,
  statusLabel: CacheHitStatus,
  cacheHeader: string | false,
): Response {
  const ageSec = String(Math.max(0, Math.floor((now - entry.storedAt) / 1_000)));
  if (matchesIfNoneMatch(inmHeader, entry.etag)) {
    const headers = new Headers();
    for (let i = 0; i < entry.headers.length; i++) {
      const pair = entry.headers[i]!;
      if (PRESERVED_304.has(pair[0])) headers.append(pair[0], pair[1]);
    }
    headers.set("etag", entry.etag);
    headers.set("age", ageSec);
    if (cacheHeader !== false) headers.set(cacheHeader, statusLabel);
    return new Response(null, { status: 304, headers });
  }

  const headers = new Headers();
  for (let i = 0; i < entry.headers.length; i++) {
    const pair = entry.headers[i]!;
    headers.append(pair[0], pair[1]);
  }
  headers.set("etag", entry.etag);
  headers.set("content-length", String(entry.body.byteLength));
  headers.set("age", ageSec);
  if (cacheHeader !== false) headers.set(cacheHeader, statusLabel);

  return new Response(method === "HEAD" ? null : (entry.body as Uint8Array<ArrayBuffer>), {
    status: entry.status,
    statusText: entry.statusText,
    headers,
  });
}

export function serializeCacheHeaders(
  headers: Headers,
  etag: string,
  cacheHeader: string | false,
  synthesizedCacheControl: string | undefined,
): ReadonlyArray<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  let hasCacheControl = false;
  headers.forEach((value, rawKey) => {
    const k = rawKey.toLowerCase();
    if (STRIPPED_STORED_HEADERS.has(k) || k === "content-length" || k === "set-cookie") return;
    if (cacheHeader !== false && k === cacheHeader) return;
    if (k === "etag") return;
    if (k === "cache-control") hasCacheControl = true;
    out.push([k, value]);
  });
  for (const cookie of headers.getSetCookie()) {
    out.push(["set-cookie", cookie]);
  }
  if (!hasCacheControl && synthesizedCacheControl !== undefined) {
    out.push(["cache-control", synthesizedCacheControl]);
  }
  out.push(["etag", etag]);
  return out;
}
