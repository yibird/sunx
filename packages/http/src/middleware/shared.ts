// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors.ts";

/**
 * Mutates `res.headers` in place when mutable; clones into a new `Response` when immutable
 * (e.g. `Response.redirect()` or fetch-proxied responses whose headers throw on mutation).
 */
export function mutateHeaders(res: Response, apply: (h: Headers) => void): Response {
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function asciiTokenEqualsIgnoreCase(
  src: string,
  start: number,
  end: number,
  lower: string,
): boolean {
  if (end - start !== lower.length) return false;
  for (let i = 0; i < lower.length; i++) {
    let c = src.charCodeAt(start + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lower.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Appends `field` to a comma-separated `Vary` header unless `*` or the token is already present
 * (case-insensitive ASCII check without allocating intermediate split arrays).
 */
export function appendVary(
  headers: Headers,
  field: string,
  lowerField = field.toLowerCase(),
): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", field);
    return;
  }
  const len = existing.length;
  let pos = 0;
  while (pos < len) {
    let comma = existing.indexOf(",", pos);
    if (comma === -1) comma = len;
    let s = pos;
    let e = comma;
    while (s < e && existing.charCodeAt(s) <= 32) s++;
    while (e > s && existing.charCodeAt(e - 1) <= 32) e--;
    if (e - s === 1 && existing.charCodeAt(s) === 42) return;
    if (asciiTokenEqualsIgnoreCase(existing, s, e, lowerField)) return;
    pos = comma + 1;
  }
  headers.set("vary", `${existing}, ${field}`);
}

export const joinList = (v: readonly string[] | string | undefined) =>
  v === undefined ? undefined : typeof v === "string" ? v : v.join(", ");

/** Tests `val` against exact strings or `RegExp` patterns (resetting `lastIndex` for `/g` flags). */
export function matchPatterns(val: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const p of patterns) {
    if (typeof p === "string") {
      if (val === p) return true;
    } else if (p instanceof RegExp) {
      p.lastIndex = 0;
      if (p.test(val)) return true;
    }
  }
  return false;
}

export const checkPosInt = (v: number, msg: string) => {
  if (!Number.isInteger(v) || v <= 0) throw new HttpDefinitionError(msg);
};

export const checkNonNegInt = (v: number | undefined, msg: string) => {
  if (v !== undefined && (!Number.isInteger(v) || v < 0)) throw new HttpDefinitionError(msg);
};

export const checkPosFinite = (v: number, msg: string) => {
  if (!Number.isFinite(v) || v <= 0) throw new HttpDefinitionError(msg);
};

export const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

/**
 * Streams a `ReadableStream<Uint8Array>` while enforcing a hard `maxBytes` ceiling.
 * Returns `-1` when body is absent, `-2` when `maxBytes` is exceeded (cancelling the reader), or
 * the total byte length read.
 */
export async function scanBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onChunk?: (chunk: Uint8Array) => void,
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
      onChunk?.(value);
    }
  } finally {
    reader.releaseLock();
  }
}

let cachedTse: ((a: Uint8Array, b: Uint8Array) => boolean) | undefined;

/** Constant-time UTF-8 string comparison backed by `node:crypto.timingSafeEqual`. */
export function safeStrEq(a: string, b: string): boolean {
  const ba = Buffer.from(a),
    bb = Buffer.from(b);
  if (ba.byteLength !== bb.byteLength) return false;
  cachedTse ??= (require("node:crypto") as typeof import("node:crypto")).timingSafeEqual;
  return cachedTse(ba, bb);
}
