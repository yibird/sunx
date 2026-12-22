// @sunxjs/transform-ignore
import { HttpDefinitionError, type HttpMiddleware } from "@sunxjs/http";

export interface EtagOptions {
  readonly weak?: boolean;
  readonly maxBytes?: number;
}

const ALLOWED_KEYS = ["weak", "maxBytes"] as const;

const PRESERVED_304 = [
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("etag options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`etag: unknown option "${key}".`);
    }
  }
}

function mutateHeaders(res: Response, apply: (h: Headers) => void): Response {
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

async function scanBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onChunk: (chunk: Uint8Array) => void,
): Promise<number> {
  const reader = body?.getReader();
  if (!reader) return -1;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return -2;
      }
      onChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
}

const stripWeak = (t: string): string => {
  const s = t.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
};

function matchesINM(header: string | null, tag: string): boolean {
  if (!header) return false;
  const t = header.trim();
  if (t === "*") return true;
  const target = stripWeak(tag);
  return t.split(",").some((p) => stripWeak(p) === target);
}

function notModified(src: Response, tag: string): Response {
  const headers = new Headers();
  for (const k of PRESERVED_304) {
    const v = src.headers.get(k);
    if (v !== null) headers.set(k, v);
  }
  headers.set("etag", tag);
  for (const c of src.headers.getSetCookie()) headers.append("set-cookie", c);
  return new Response(null, { status: 304, headers });
}

/**
 * Computes weak/strong SHA-256 ETags for cacheable `2xx` `GET`/`HEAD` responses up to `maxBytes`
 * and short-circuits matching `If-None-Match` requests with `304 Not Modified`.
 */
export function etag(options: EtagOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const weak = options.weak !== false;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("etag maxBytes must be a positive integer.");
  }
  return {
    name: "sunx:http-etag",
    async handle(ctx, next) {
      const res = await next();
      if (
        (ctx.method !== "GET" && ctx.method !== "HEAD") ||
        res.status < 200 ||
        res.status >= 300 ||
        res.status === 204
      ) {
        return res;
      }
      const ct = res.headers.get("content-type");
      const cc = res.headers.get("cache-control");
      if (
        (ct && ct.toLowerCase().startsWith("text/event-stream")) ||
        (cc && /\bno-store\b/i.test(cc))
      ) {
        return res;
      }
      const existing = res.headers.get("etag");
      if (existing) {
        return matchesINM(ctx.headers.get("if-none-match"), existing)
          ? notModified(res, existing)
          : res;
      }
      const cl = res.headers.get("content-length");
      if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) return res;
      if (res.body === null) return res;
      const hasher = new Bun.CryptoHasher("sha256");
      const total = await scanBody(res.clone().body, maxBytes, (chunk) => hasher.update(chunk));
      if (total < 0) return res;
      const digest = Buffer.from(hasher.digest()).toString("base64url").slice(0, 27);
      const tag = weak
        ? `W/"${total.toString(16)}-${digest}"`
        : `"${total.toString(16)}-${digest}"`;
      if (matchesINM(ctx.headers.get("if-none-match"), tag)) return notModified(res, tag);
      return mutateHeaders(res, (h) => h.set("etag", tag));
    },
  };
}
