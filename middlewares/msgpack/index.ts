// @sunxjs/transform-ignore
import {
  BadRequestError,
  HttpDefinitionError,
  HttpError,
  HttpStatus,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type HttpSyncNext,
} from "@sunxjs/http";
import { decodeMsgpack, encodeMsgpack, type MsgpackDecodeOptions } from "./codec.ts";

export { decodeMsgpack, encodeMsgpack, type MsgpackDecodeOptions };

export interface MsgpackOptions extends MsgpackDecodeOptions {
  /** 入站 MessagePack 请求体允许的最大字节数（默认 `5 MiB`）。 */
  readonly maxBytes?: number;
  /** 出站响应使用的 `Content-Type`（默认 `"application/msgpack"`）。 */
  readonly contentType?: string;
}

const ALLOWED_KEYS = ["maxBytes", "maxDepth", "maxCollectionLength", "contentType"] as const;

const MSGPACK_TYPES = new Set([
  "application/msgpack",
  "application/x-msgpack",
  "application/vnd.msgpack",
]);

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("msgpack options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`msgpack: unknown option "${key}".`);
    }
  }
}

function isMsgpackMediaType(raw: string | null): boolean {
  if (raw === null || !raw.includes("msgpack")) return false;
  const semi = raw.indexOf(";");
  const media = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  return MSGPACK_TYPES.has(media);
}

function parseQ(params: string): number {
  let pos = 0;
  while (pos < params.length) {
    let semi = params.indexOf(";", pos);
    if (semi === -1) semi = params.length;
    const part = params.slice(pos, semi).trim();
    if (part.startsWith("q=") || part.startsWith("Q=")) {
      const q = Number(part.slice(2).trim());
      return Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0;
    }
    pos = semi + 1;
  }
  return 1;
}

function prefersMsgpack(accept: string | null): boolean {
  if (accept === null || !accept.includes("msgpack")) return false;
  let msgpackQ = -1;
  let jsonQ = -1;
  let start = 0;
  while (start < accept.length) {
    let comma = accept.indexOf(",", start);
    if (comma === -1) comma = accept.length;
    const item = accept.slice(start, comma).trim();
    if (item) {
      const semi = item.indexOf(";");
      const media = (semi === -1 ? item : item.slice(0, semi)).trim().toLowerCase();
      const q = semi === -1 ? 1 : parseQ(item.slice(semi + 1));
      if (MSGPACK_TYPES.has(media)) {
        if (q > msgpackQ) msgpackQ = q;
      } else if (media === "application/json") {
        if (q > jsonQ) jsonQ = q;
      }
    }
    start = comma + 1;
  }
  return msgpackQ > 0 && msgpackQ >= jsonQ;
}

function isJsonContentType(raw: string | null): boolean {
  if (raw === null) return false;
  if (raw.startsWith("application/json")) return true;
  const semi = raw.indexOf(";");
  const media = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  return media === "application/json" || media.endsWith("+json");
}

function appendVaryAccept(headers: Headers): void {
  const cur = headers.get("vary");
  if (!cur) {
    headers.set("vary", "Accept");
    return;
  }
  if (cur.trim() === "*") return;
  let start = 0;
  while (start < cur.length) {
    let comma = cur.indexOf(",", start);
    if (comma === -1) comma = cur.length;
    if (cur.slice(start, comma).trim().toLowerCase() === "accept") return;
    start = comma + 1;
  }
  headers.set("vary", `${cur}, Accept`);
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const cl = req.headers.get("content-length");
  if (cl !== null) {
    const len = Number(cl);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `MessagePack payload exceeds limit of ${maxBytes} bytes.`,
      );
    }
  }
  const stream = req.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new HttpError(
          HttpStatus.CONTENT_TOO_LARGE,
          `MessagePack payload exceeds limit of ${maxBytes} bytes.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

async function transcodeJsonToMsgpack(
  res: Response,
  method: string,
  outContentType: string,
): Promise<Response> {
  if (
    res.status === 204 ||
    res.status === 304 ||
    res.headers.has("content-encoding") ||
    !isJsonContentType(res.headers.get("content-type"))
  ) {
    return res;
  }

  const headers = new Headers(res.headers);
  appendVaryAccept(headers);

  if (method === "HEAD" || res.body === null) {
    headers.set("content-type", outContentType);
    headers.delete("content-length");
    return new Response(null, { status: res.status, statusText: res.statusText, headers });
  }

  const rawText = await res.text();
  if (!rawText.trim()) return res;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return new Response(rawText, { status: res.status, statusText: res.statusText, headers });
  }
  const encoded = encodeMsgpack(parsed);
  headers.set("content-type", outContentType);
  headers.set("content-length", String(encoded.byteLength));
  // ETag computed over JSON bytes would mismatch MessagePack bytes
  headers.delete("etag");
  return new Response(encoded as Uint8Array<ArrayBuffer>, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function handleInboundAndNext(
  ctx: HttpContext,
  proceed: HttpNext,
  wantMsgpackOut: boolean,
  maxBytes: number,
  decodeOpts: MsgpackDecodeOptions,
  outContentType: string,
): Promise<Response> {
  if (ctx.method !== "GET" && ctx.method !== "HEAD" && ctx.request.body !== null) {
    const bytes = await readBoundedBytes(ctx.request, maxBytes);
    if (bytes.byteLength > 0) {
      let decoded: unknown;
      try {
        decoded = decodeMsgpack(bytes, decodeOpts);
      } catch {
        throw new BadRequestError("Invalid request body: malformed MessagePack.");
      }
      ctx.setParsedBody?.(decoded);
    } else {
      ctx.setParsedBody?.(undefined);
    }
  }
  const res = await proceed();
  return wantMsgpackOut ? transcodeJsonToMsgpack(res, ctx.method, outContentType) : res;
}

/**
 * 透明解码入站 `Content-Type: application/msgpack` 请求体，并在客户端发送 `Accept: application/msgpack` 时将 JSON 响应紧凑编码为 `application/msgpack`。
 * 标记 `sync: true`：标准 JSON 请求（无 `msgpack` 请求头）直接走零 `Promise` 同步快速路径，零额外分配。
 */
export function msgpack(options: MsgpackOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("msgpack maxBytes must be a positive integer.");
  }
  const maxDepth = options.maxDepth ?? 64;
  if (!Number.isInteger(maxDepth) || maxDepth <= 0) {
    throw new HttpDefinitionError("msgpack maxDepth must be a positive integer.");
  }
  const maxCollectionLength = options.maxCollectionLength ?? 100_000;
  if (!Number.isInteger(maxCollectionLength) || maxCollectionLength <= 0) {
    throw new HttpDefinitionError("msgpack maxCollectionLength must be a positive integer.");
  }
  const outContentType = options.contentType ?? "application/msgpack";
  if (typeof outContentType !== "string" || !outContentType.trim()) {
    throw new HttpDefinitionError("msgpack contentType must be a non-empty string.");
  }
  const decodeOpts: MsgpackDecodeOptions = { maxDepth, maxCollectionLength };

  return {
    name: "sunx:http-msgpack",
    sync: true,
    handle(ctx, next) {
      const hasInbound = isMsgpackMediaType(ctx.headers.get("content-type"));
      const wantOutbound = prefersMsgpack(ctx.headers.get("accept"));

      // Fast path: standard JSON / HTML / text requests allocate zero Promises!
      if (!hasInbound && !wantOutbound) {
        return (next as HttpSyncNext)();
      }

      if (!hasInbound) {
        const out = (next as HttpSyncNext)();
        if (out instanceof Response) {
          return transcodeJsonToMsgpack(out, ctx.method, outContentType);
        }
        return out.then((res) => transcodeJsonToMsgpack(res, ctx.method, outContentType));
      }

      return handleInboundAndNext(ctx, next, wantOutbound, maxBytes, decodeOpts, outContentType);
    },
  };
}
