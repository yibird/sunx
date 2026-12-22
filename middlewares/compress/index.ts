// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";
import {
  type CompressionEncoding,
  type CompressOptions,
  VALID_ENCODINGS,
  assertOptionKeys,
} from "./src/options.ts";
import { defaultCompressFilter, negotiateEncoding } from "./src/negotiation.ts";
import { mutateVaryOnly, hasNoTransform } from "./src/headers.ts";
import { compressBodyAsync } from "./src/compression.ts";

export type { CompressionEncoding, CompressOptions } from "./src/options.ts";
export { defaultCompressFilter, negotiateEncoding } from "./src/negotiation.ts";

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
