// @sunxjs/transform-ignore
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";

export type CompressionEncoding = "zstd" | "br" | "gzip" | "deflate";

export interface CompressOptions {
  /** 服务端允许并按优先级排序的压缩编码列表（默认 `["zstd", "br", "gzip", "deflate"]`）。 */
  readonly encodings?: readonly CompressionEncoding[];
  /** 触发压缩的最小响应字节阈值（默认 `1024` 字节）。 */
  readonly threshold?: number;
  /** 可选压缩级别（zstd `1..22`，br `0..11`，gzip/deflate `0..9`）。 */
  readonly level?: number;
  /** 自定义判断响应 `Content-Type` 是否应压缩的谓词。 */
  readonly filter?: (contentType: string, res: Response, ctx: HttpContext) => boolean;
  /** 按请求跳过压缩的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
}

const ALLOWED_KEYS = ["encodings", "threshold", "level", "filter", "skip"] as const;
const VALID_ENCODINGS: readonly CompressionEncoding[] = ["zstd", "br", "gzip", "deflate"];

const COMPRESSIBLE_EXACT = new Set([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/xml",
  "application/xhtml+xml",
  "application/wasm",
  "application/manifest+json",
  "application/graphql-response+json",
  "application/ld+json",
  "application/ndjson",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "image/svg+xml",
]);

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("compress options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`compress: unknown option "${key}".`);
    }
  }
}

export function defaultCompressFilter(contentType: string): boolean {
  if (!contentType) return false;
  const semi = contentType.indexOf(";");
  const media = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  if (!media || media === "text/event-stream") return false;
  if (media.startsWith("text/")) return true;
  if (COMPRESSIBLE_EXACT.has(media)) return true;
  return (
    media.endsWith("+json") ||
    media.endsWith("+xml") ||
    media.endsWith("+text") ||
    media.endsWith("+yaml")
  );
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

/** 按 RFC 9110 §12.5.3 解析 `Accept-Encoding` 并结合服务端优先级选出最佳编码（热路径零正则）。 */
export function negotiateEncoding(
  header: string | null,
  supported: readonly CompressionEncoding[],
): CompressionEncoding | undefined {
  if (!header) return undefined;
  let qZstd = -1;
  let qBr = -1;
  let qGzip = -1;
  let qDeflate = -1;
  let qWildcard = -1;

  let start = 0;
  while (start < header.length) {
    let comma = header.indexOf(",", start);
    if (comma === -1) comma = header.length;
    const item = header.slice(start, comma).trim();
    if (item) {
      const semi = item.indexOf(";");
      const name = (semi === -1 ? item : item.slice(0, semi)).trim().toLowerCase();
      const q = semi === -1 ? 1 : parseQ(item.slice(semi + 1));
      if (name === "zstd") {
        if (q > qZstd) qZstd = q;
      } else if (name === "br") {
        if (q > qBr) qBr = q;
      } else if (name === "gzip" || name === "x-gzip") {
        if (q > qGzip) qGzip = q;
      } else if (name === "deflate") {
        if (q > qDeflate) qDeflate = q;
      } else if (name === "*") {
        if (q > qWildcard) qWildcard = q;
      }
    }
    start = comma + 1;
  }

  let best: CompressionEncoding | undefined;
  let bestQ = 0;
  for (let i = 0; i < supported.length; i++) {
    const enc = supported[i]!;
    const explicit =
      enc === "zstd" ? qZstd : enc === "br" ? qBr : enc === "gzip" ? qGzip : qDeflate;
    const effective = explicit >= 0 ? explicit : qWildcard >= 0 ? qWildcard : 0;
    if (effective > bestQ) {
      bestQ = effective;
      best = enc;
    }
  }
  return best;
}

function appendVaryAcceptEncoding(headers: Headers): void {
  const cur = headers.get("vary");
  if (!cur) {
    headers.set("vary", "Accept-Encoding");
    return;
  }
  if (cur.trim() === "*") return;
  let start = 0;
  while (start < cur.length) {
    let comma = cur.indexOf(",", start);
    if (comma === -1) comma = cur.length;
    if (cur.slice(start, comma).trim().toLowerCase() === "accept-encoding") return;
    start = comma + 1;
  }
  headers.set("vary", `${cur}, Accept-Encoding`);
}

function mutateVaryOnly(res: Response): Response {
  try {
    appendVaryAcceptEncoding(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    appendVaryAcceptEncoding(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function hasNoTransform(cc: string | null): boolean {
  if (!cc || !cc.toLowerCase().includes("no-transform")) return false;
  let start = 0;
  while (start < cc.length) {
    let comma = cc.indexOf(",", start);
    if (comma === -1) comma = cc.length;
    if (cc.slice(start, comma).trim().toLowerCase() === "no-transform") return true;
    start = comma + 1;
  }
  return false;
}

function weakenEtag(headers: Headers): void {
  const tag = headers.get("etag");
  if (tag && !tag.startsWith("W/") && !tag.startsWith("w/")) {
    headers.set("etag", `W/${tag}`);
  }
}

function mergeChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function compressBufferSync(
  encoding: CompressionEncoding,
  data: Uint8Array,
  level: number | undefined,
): Uint8Array {
  const input = data as Uint8Array<ArrayBuffer>;
  switch (encoding) {
    case "zstd":
      return level !== undefined
        ? Bun.zstdCompressSync(input, { level })
        : Bun.zstdCompressSync(input);
    case "gzip":
      return level !== undefined
        ? Bun.gzipSync(input, { level: level as never })
        : Bun.gzipSync(input);
    case "deflate":
      return level !== undefined
        ? Bun.deflateSync(input, { level: level as never })
        : Bun.deflateSync(input);
    case "br":
      return new Uint8Array(
        level !== undefined
          ? brotliCompressSync(input, {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: level },
            })
          : brotliCompressSync(input),
      );
  }
}

type StreamCompressionFormat = ConstructorParameters<typeof CompressionStream>[0];

function streamFormatFor(encoding: CompressionEncoding): StreamCompressionFormat {
  return (encoding === "br" ? "brotli" : encoding) as StreamCompressionFormat;
}

async function compressBodyAsync(
  res: Response,
  encoding: CompressionEncoding,
  threshold: number,
  level: number | undefined,
): Promise<Response> {
  const body = res.body;
  if (!body) return mutateVaryOnly(res);

  const reader = body.getReader();
  const prefixChunks: Uint8Array[] = [];
  let accumulated = 0;
  let streamDone = false;

  try {
    while (accumulated < threshold || prefixChunks.length <= 1) {
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      prefixChunks.push(value);
      accumulated += value.byteLength;
      // If we already passed threshold on chunk 2+, switch to streaming CompressionStream
      if (accumulated >= threshold && prefixChunks.length > 1) break;
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }

  const headers = new Headers(res.headers);
  appendVaryAcceptEncoding(headers);

  if (streamDone) {
    reader.releaseLock();
    const full = mergeChunks(prefixChunks, accumulated);
    if (full.byteLength < threshold) {
      return new Response(full as Uint8Array<ArrayBuffer>, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    const compressed = compressBufferSync(encoding, full, level);
    headers.set("content-encoding", encoding);
    headers.set("content-length", String(compressed.byteLength));
    weakenEtag(headers);
    return new Response(compressed as Uint8Array<ArrayBuffer>, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  // True multi-chunk stream >= threshold: pipe through Bun 1.5 native CompressionStream
  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < prefixChunks.length; i++) {
        controller.enqueue(prefixChunks[i]!);
      }
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      const p = reader.cancel(reason);
      reader.releaseLock();
      return p;
    },
  });

  headers.set("content-encoding", encoding);
  headers.delete("content-length");
  weakenEtag(headers);
  const compressedStream = replay.pipeThrough(
    new CompressionStream(streamFormatFor(encoding)) as ReadableWritablePair<
      Uint8Array,
      Uint8Array
    >,
  );
  return new Response(compressedStream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * 基于 Bun 1.5 内置压缩能力（`Bun.zstdCompressSync`、`Bun.gzipSync`、`Bun.deflateSync`、`brotliCompressSync` 与原生 `CompressionStream`）
 * 实现响应压缩中间件。
 * 标记 `sync: true`：无 `Accept-Encoding`、低于 `Content-Length` 阈值或不可压缩响应均保持零 `Promise` 同步返回。
 */
export function compress(options: CompressOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const encodings = options.encodings ?? VALID_ENCODINGS;
  if (!Array.isArray(encodings) || encodings.length === 0) {
    throw new HttpDefinitionError("compress encodings must be a non-empty array.");
  }
  for (const enc of encodings) {
    if (!VALID_ENCODINGS.includes(enc)) {
      throw new HttpDefinitionError(`compress: unsupported encoding "${String(enc)}".`);
    }
  }
  const threshold = options.threshold ?? 1024;
  if (!Number.isInteger(threshold) || threshold < 0) {
    throw new HttpDefinitionError("compress threshold must be a non-negative integer.");
  }
  const level = options.level;
  if (level !== undefined && !Number.isInteger(level)) {
    throw new HttpDefinitionError("compress level must be an integer.");
  }
  const filter = options.filter;
  if (filter !== undefined && typeof filter !== "function") {
    throw new HttpDefinitionError("compress filter must be a function.");
  }
  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("compress skip must be a function.");
  }

  const processResponse = (
    ctx: HttpContext,
    res: Response,
    encoding: CompressionEncoding | undefined,
  ): Response | Promise<Response> => {
    if (
      res.status === 204 ||
      res.status === 304 ||
      res.status < 200 ||
      res.headers.has("content-encoding") ||
      hasNoTransform(res.headers.get("cache-control"))
    ) {
      return res;
    }

    const ct = res.headers.get("content-type") ?? "";
    if (ct.toLowerCase().startsWith("text/event-stream")) return res;
    const compressible = filter ? filter(ct, res, ctx) : defaultCompressFilter(ct);
    if (!compressible) return res;

    // Even when client didn't ask for compression or body is smaller than threshold, mark Vary: Accept-Encoding
    if (encoding === undefined || ctx.method === "HEAD" || res.body === null) {
      return mutateVaryOnly(res);
    }

    const cl = res.headers.get("content-length");
    if (cl !== null) {
      const len = Number(cl);
      if (Number.isFinite(len) && len < threshold) {
        return mutateVaryOnly(res);
      }
    }

    return compressBodyAsync(res, encoding, threshold, level);
  };

  return {
    name: "sunx:http-compress",
    sync: true,
    handle(ctx, next) {
      if (skip?.(ctx)) return (next as HttpSyncNext)();
      const encoding = negotiateEncoding(ctx.headers.get("accept-encoding"), encodings);
      const out = (next as HttpSyncNext)();
      if (out instanceof Response) {
        return processResponse(ctx, out, encoding);
      }
      return out.then((res) => processResponse(ctx, res, encoding));
    },
  };
}
