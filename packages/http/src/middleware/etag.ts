// @sunxjs/transform-ignore
import { assertOptionKeys } from "../module.ts";
import type { HttpMiddleware } from "../types.ts";
import { checkPosInt, mutateHeaders, scanBody } from "./shared.ts";

export interface EtagOptions {
  readonly weak?: boolean;
  readonly maxBytes?: number;
}

const PRESERVED_304 = [
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
] as const;

const stripWeak = (t: string) => {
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
  assertOptionKeys("etag", options, ["weak", "maxBytes"]);
  const weak = options.weak !== false;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  checkPosInt(maxBytes, "etag maxBytes must be a positive integer.");
  return {
    async handle(ctx, next) {
      const res = await next();
      if (
        (ctx.method !== "GET" && ctx.method !== "HEAD") ||
        res.status < 200 ||
        res.status >= 300 ||
        res.status === 204
      )
        return res;
      const ct = res.headers.get("content-type"),
        cc = res.headers.get("cache-control");
      if (
        (ct && ct.toLowerCase().startsWith("text/event-stream")) ||
        (cc && /\bno-store\b/i.test(cc))
      )
        return res;
      const existing = res.headers.get("etag");
      if (existing)
        return matchesINM(ctx.headers.get("if-none-match"), existing)
          ? notModified(res, existing)
          : res;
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
