// @sunxjs/transform-ignore
import { RequestContext } from "../context.ts";
import { HttpError } from "../errors.ts";
import { assertOptionKeys } from "../module.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import { bodyLimitHandles } from "./compose.ts";
import { checkPosInt, scanBody } from "./shared.ts";

export interface BodyLimitOptions {
  readonly maxBytes: number;
  readonly message?: string;
}

/**
 * Rejects oversized request payloads with `413 Content Too Large`.
 * Fast-rejects using the pre-captured transport `Content-Length` snapshot; for chunked/unknown
 * lengths it scans a cloned stream so valid bodies remain unconsumed for downstream handlers.
 */
export function bodyLimit(options: BodyLimitOptions): HttpMiddleware {
  assertOptionKeys("bodyLimit", options, ["maxBytes", "message"]);
  checkPosInt(options.maxBytes, "bodyLimit maxBytes must be a positive integer.");
  const maxBytes = options.maxBytes;
  const msg = options.message ?? "Request body exceeds limit";
  const scanStreamLimit = async (ctx: HttpContext, proceed: HttpNext): Promise<Response> => {
    const total = await scanBody(ctx.request.clone().body, maxBytes);
    if (total === -2) {
      void ctx.request.body?.cancel().catch(() => undefined);
      throw new HttpError(413, msg);
    }
    return proceed();
  };
  const mw: HttpMiddleware = {
    handle(ctx, next) {
      if (ctx instanceof RequestContext && ctx.transportBodyLength !== undefined) {
        return ctx.transportBodyLength > maxBytes
          ? Promise.reject(new HttpError(413, msg))
          : next();
      }
      const cl = ctx.headers.get("content-length");
      if (cl !== null && !ctx.headers.has("transfer-encoding") && Number(cl) > maxBytes) {
        return Promise.reject(new HttpError(413, msg));
      }
      if (ctx.request.body !== null && !ctx.request.bodyUsed) {
        return scanStreamLimit(ctx, next);
      }
      return next();
    },
  };
  bodyLimitHandles.add(mw.handle);
  return mw;
}
