// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  HttpError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import { scanBody } from "./src/scan-body.ts";

export interface BodyLimitOptions {
  readonly maxBytes: number;
  readonly message?: string;
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
}

const ALLOWED_KEYS = ["maxBytes", "message", "skip"] as const;

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("bodyLimit options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`bodyLimit: unknown option "${key}".`);
    }
  }
}

/**
 * Rejects oversized request payloads with `413 Content Too Large`.
 * Fast-rejects using the pre-captured transport `Content-Length` snapshot; for chunked/unknown
 * lengths it scans a cloned stream so valid bodies remain unconsumed for downstream handlers.
 */
export function bodyLimit(options: BodyLimitOptions): HttpMiddleware<false> {
  assertOptionKeys(options);
  if (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw new HttpDefinitionError("bodyLimit maxBytes must be a positive integer.");
  }
  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("bodyLimit skip must be a function.");
  }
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
  const enforceLimit = (ctx: HttpContext, next: HttpNext): Promise<Response> => {
    if (ctx.transportBodyLength !== undefined) {
      return ctx.transportBodyLength > maxBytes ? Promise.reject(new HttpError(413, msg)) : next();
    }
    const cl = ctx.headers.get("content-length");
    if (cl !== null && !ctx.headers.has("transfer-encoding") && Number(cl) > maxBytes) {
      return Promise.reject(new HttpError(413, msg));
    }
    if (ctx.request.body !== null && !ctx.request.bodyUsed) {
      return scanStreamLimit(ctx, next);
    }
    return next();
  };
  const awaitSkipAndEnforce = async (
    pendingSkip: PromiseLike<boolean>,
    ctx: HttpContext,
    proceed: HttpNext,
  ): Promise<Response> => ((await pendingSkip) ? proceed() : enforceLimit(ctx, proceed));

  return {
    name: "sunx:http-body-limit",
    captureTransportBodyLength: true,
    handle(ctx, next) {
      if (skip) {
        const s = skip(ctx);
        if (isThenable(s)) {
          return awaitSkipAndEnforce(s, ctx, next);
        }
        if (s) return next();
      }
      return enforceLimit(ctx, next);
    },
  };
}
