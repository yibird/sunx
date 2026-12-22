// @sunxjs/transform-ignore
import {
  BadRequestError,
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type HttpSyncNext,
} from "@sunxjs/http";
import { decodeMsgpack, encodeMsgpack, type MsgpackDecodeOptions } from "./codec.ts";
import { isMsgpackMediaType, prefersMsgpack } from "./src/negotiation.ts";
import { readBoundedBytes, transcodeJsonToMsgpack } from "./src/body.ts";

export { decodeMsgpack, encodeMsgpack, type MsgpackDecodeOptions };

export interface MsgpackOptions extends MsgpackDecodeOptions {
  /** 入站 MessagePack 请求体允许的最大字节数（默认 `5 MiB`）。 */
  readonly maxBytes?: number;
  /** 出站响应使用的 `Content-Type`（默认 `"application/msgpack"`）。 */
  readonly contentType?: string;
}

const ALLOWED_KEYS = ["maxBytes", "maxDepth", "maxCollectionLength", "contentType"] as const;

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
