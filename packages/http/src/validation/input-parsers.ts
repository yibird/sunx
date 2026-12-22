// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import { RequestContext } from "../context/index.ts";
import { HttpError, HttpStatus } from "../errors/index.ts";
import type { HttpContext } from "../types.ts";
import type { HttpValidationIssue, MultipartLimits, SchemaIssue, SchemaSource } from "./types.ts";

/** Internal sentinel error distinguishing body-decoding failures (400) from server errors (500). */
export class BodyDecodeError extends Error {}

function appendField(out: Record<string, unknown>, key: string, value: unknown): void {
  const cur = out[key];
  if (cur === undefined) out[key] = value;
  else if (Array.isArray(cur)) cur.push(value);
  else out[key] = [cur, value];
}

/** Null-prototype dictionaries keep __proto__ and constructor as ordinary fields. */
function entriesToObj(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of entries) appendField(out, k, v);
  return out;
}

function decodeField(raw: string, encoded: boolean): string {
  const value = raw.includes("+") ? raw.replaceAll("+", " ") : raw;
  return encoded && value.includes("%") ? decodeURIComponent(value) : value;
}

/** Parse fields directly, reserving the forgiving platform decoder for malformed encodings. */
export function parseQueryRecord(url: string): Record<string, unknown> {
  const q = url.indexOf("?");
  if (q === -1) return Object.create(null);
  const h = url.indexOf("#");
  const end = h === -1 ? url.length : h;
  if (q + 1 >= end) return Object.create(null);
  const pct = url.indexOf("%", q + 1);
  if (pct === -1 || pct >= end) return scanQuery(url, q + 1, end, false);
  // Do not allocate a partial record or throw on malformed escapes. The native parser also
  // strips a leading '?' and converts unpaired surrogates to U+FFFD.
  if (url.charCodeAt(q + 1) !== 63 && url.isWellFormed() && !/%(?![\da-fA-F]{2})/.test(url)) {
    try {
      return scanQuery(url, q + 1, end, true);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }
  return entriesToObj(new URLSearchParams(url.slice(q + 1, end)));
}

function scanQuery(
  url: string,
  pos: number,
  end: number,
  encoded: boolean,
): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  // Cache the next '=' so runs of bare flags never rescan the same suffix.
  let eq = url.indexOf("=", pos);
  while (pos <= end) {
    let amp = url.indexOf("&", pos);
    if (amp === -1 || amp > end) amp = end;
    if (amp > pos) {
      if (eq !== -1 && eq < pos) eq = url.indexOf("=", pos);
      let rawK: string;
      let rawV: string;
      if (eq === -1 || eq >= amp) {
        rawK = url.slice(pos, amp);
        rawV = "";
      } else {
        rawK = url.slice(pos, eq);
        rawV = url.slice(eq + 1, amp);
      }
      appendField(out, decodeField(rawK, encoded), decodeField(rawV, encoded));
    }
    if (amp === end) break;
    pos = amp + 1;
  }
  return out;
}

export function readQueryObj(ctx: HttpContext): Record<string, unknown> {
  return ctx instanceof RequestContext
    ? parseQueryRecord(ctx.request.url)
    : entriesToObj(ctx.query);
}

/** Copies `Headers` into a null-prototype object to block prototype-pollution header keys. */
export function headersToObj(headers: Headers): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

/** Normalizes a schema library issue into a safe, input-free `HttpValidationIssue`. */
export function normalizeIssue(
  issue: SchemaIssue | undefined,
  source: SchemaSource,
): HttpValidationIssue {
  const message =
    typeof issue?.message === "string" && issue.message ? issue.message : "Validation failed";
  if (!Array.isArray(issue?.path) || issue.path.length === 0) return { source, message };
  const path = issue.path.map((seg) => {
    const raw = typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg;
    if (typeof raw === "string" || typeof raw === "number") return raw;
    return typeof raw === "symbol" ? (raw.description ?? raw.toString()) : String(raw);
  });
  return { source, path, message };
}

function enforceMultipartLimits(
  entries: Iterable<readonly [string, unknown]>,
  lim: MultipartLimits,
): void {
  let files = 0;
  for (const [, val] of entries) {
    if (!(val instanceof Blob)) continue;
    if (lim.maxFiles !== undefined && ++files > lim.maxFiles) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Too many uploaded files (max ${lim.maxFiles}).`,
      );
    }
    if (lim.maxFileSize !== undefined && val.size > lim.maxFileSize) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Uploaded file exceeds maximum size of ${lim.maxFileSize} bytes.`,
      );
    }
    if (lim.allowedMimeTypes !== undefined) {
      const mime = (val.type || "").split(";", 1)[0]!.trim().toLowerCase();
      const ok =
        !!mime &&
        lim.allowedMimeTypes.some((raw) => {
          const p = raw.trim().toLowerCase();
          return p === "*/*" || p === mime || (p.endsWith("/*") && mime.startsWith(p.slice(0, -1)));
        });
      if (!ok)
        throw new HttpError(
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
          `Unsupported file MIME type "${mime || "unknown"}".`,
        );
    }
  }
}

function normalizeContentType(raw: string | null): string {
  if (raw === null || raw.length === 0) return "";
  if (
    raw === "application/json" ||
    raw === "application/json; charset=utf-8" ||
    raw === "application/json;charset=utf-8" ||
    raw === "application/json; charset=UTF-8"
  ) {
    return "application/json";
  }
  const semi = raw.indexOf(";");
  const head = semi === -1 ? raw : raw.slice(0, semi);
  return head.trim().toLowerCase();
}

function isBlankText(raw: string): boolean {
  const len = raw.length;
  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c > 32) {
      return c > 127 ? raw.trim().length === 0 : false;
    }
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
      return false;
    }
  }
  return true;
}

const SHARED_UTF8_DECODER = new TextDecoder();

async function decodeRawBodyBytes(
  bytes: Uint8Array,
  req: BunRequest,
  limits: MultipartLimits | undefined,
): Promise<unknown> {
  const ct = normalizeContentType(req.headers.get("content-type"));
  if (ct === "application/octet-stream") return bytes;
  if (ct === "application/json" || ct.endsWith("+json")) {
    if (bytes.byteLength === 0) return undefined;
    const raw = SHARED_UTF8_DECODER.decode(bytes);
    if (isBlankText(raw)) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed JSON.");
    }
  }
  if (ct === "application/x-www-form-urlencoded") {
    return entriesToObj(new URLSearchParams(SHARED_UTF8_DECODER.decode(bytes)));
  }
  if (ct === "multipart/form-data") {
    let fd: unknown;
    try {
      fd = await new Response(bytes as Uint8Array<ArrayBuffer>, {
        headers: req.headers,
      }).formData();
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed form data.");
    }
    const entries = fd as Iterable<readonly [string, unknown]>;
    if (limits !== undefined) enforceMultipartLimits(entries, limits);
    return entriesToObj(entries);
  }
  return SHARED_UTF8_DECODER.decode(bytes);
}

/**
 * Decodes a request body based on `Content-Type` without cloning unless `preserveRaw` is true.
 * Uses `try/catch` instead of `.catch()` closures to avoid per-request closure allocations.
 * If an upstream middleware already supplied `parsedBody` or `rawBody` on `ctx`, reuses it directly.
 */
export async function decodeBody(
  req: BunRequest,
  preserveRaw?: boolean,
  limits?: MultipartLimits,
  ctx?: HttpContext,
): Promise<unknown> {
  if (ctx !== undefined) {
    if (ctx instanceof RequestContext) {
      if (ctx.hasParsedBody) return ctx.parsedBody;
    } else if (ctx.parsedBody !== undefined) {
      return ctx.parsedBody;
    }
    if (ctx.rawBody !== undefined) {
      return decodeRawBodyBytes(ctx.rawBody, req, limits);
    }
  }
  if (req.bodyUsed)
    throw new HttpError(500, "Request body was already consumed before input validation.", {
      expose: false,
    });
  if (req.body === null) return undefined;
  const ct = normalizeContentType(req.headers.get("content-type"));
  if (ct === "application/json" || ct.endsWith("+json")) {
    const src = preserveRaw === true ? req.clone() : req;
    let raw: string;
    try {
      raw = await src.text();
    } catch {
      throw new BodyDecodeError("Invalid request body: unable to read JSON payload.");
    }
    if (raw.length === 0 || isBlankText(raw)) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed JSON.");
    }
  }
  const cl = req.headers.get("content-length");
  if (cl !== null && (cl === "0" || cl.trim() === "0") && !req.headers.has("transfer-encoding"))
    return undefined;
  const src = preserveRaw === true ? req.clone() : req;
  if (ct === "application/x-www-form-urlencoded" || ct === "multipart/form-data") {
    let fd: unknown;
    try {
      fd = await src.formData();
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed form data.");
    }
    const entries = fd as Iterable<readonly [string, unknown]>;
    if (ct === "multipart/form-data" && limits !== undefined)
      enforceMultipartLimits(entries, limits);
    return entriesToObj(entries);
  }
  if (ct === "application/octet-stream") {
    let ab: ArrayBuffer;
    try {
      ab = await src.arrayBuffer();
    } catch {
      throw new BodyDecodeError("Invalid request body: unable to read binary payload.");
    }
    return new Uint8Array(ab);
  }
  try {
    return await src.text();
  } catch {
    throw new BodyDecodeError("Invalid request body: unable to read text payload.");
  }
}
