// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  HttpError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";

export interface BodyLimitOptions {
  readonly maxBytes: number;
  readonly message?: string;
}

const ALLOWED_KEYS = ["maxBytes", "message"] as const;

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

async function scanBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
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
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Rejects oversized request payloads with `413 Content Too Large`.
 * Fast-rejects using the pre-captured transport `Content-Length` snapshot; for chunked/unknown
 * lengths it scans a cloned stream so valid bodies remain unconsumed for downstream handlers.
 */
export function bodyLimit(options: BodyLimitOptions): HttpMiddleware {
  assertOptionKeys(options);
  if (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw new HttpDefinitionError("bodyLimit maxBytes must be a positive integer.");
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
  return {
    name: "sunx:http-body-limit",
    captureTransportBodyLength: true,
    handle(ctx, next) {
      if (ctx.transportBodyLength !== undefined) {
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
}
