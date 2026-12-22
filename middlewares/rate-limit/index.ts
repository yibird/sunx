// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  TooManyRequestsError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import {
  type RateLimitConsumeResult,
  type RateLimitStore,
  checkPosInt,
  checkPosFinite,
  MemoryRateLimitStore,
} from "./src/store.ts";

export {
  type RateLimitConsumeResult,
  type RateLimitStore,
  MemoryRateLimitStore,
} from "./src/store.ts";

export interface RateLimitOptions {
  readonly limit: number;
  readonly windowMs?: number;
  readonly keyGenerator?: (ctx: HttpContext) => string | Promise<string>;
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
  readonly store?: RateLimitStore;
  readonly maxEntries?: number;
  readonly headers?: boolean;
  readonly message?: string;
}

const ALLOWED_KEYS = [
  "limit",
  "windowMs",
  "keyGenerator",
  "skip",
  "store",
  "maxEntries",
  "headers",
  "message",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("rateLimit options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`rateLimit: unknown option "${key}".`);
    }
  }
}

function mutateHeaders(res: Response, apply: (h: Headers) => void): Response {
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

/**
 * Enforces fixed-window rate limits with standard `RateLimit-*` and `Retry-After` headers.
 * Sync-first execution avoids extra Promises when `skip`, `keyGenerator`, and `store` are sync.
 */
export function rateLimit(options: RateLimitOptions): HttpMiddleware {
  assertOptionKeys(options);
  checkPosInt(options.limit, "rateLimit limit must be a positive integer.");
  const windowMs = options.windowMs ?? 60_000;
  checkPosFinite(windowMs, "rateLimit windowMs must be a positive finite number.");
  const maxEntries = options.maxEntries ?? 10_000;
  checkPosInt(maxEntries, "rateLimit maxEntries must be a positive integer.");
  const includeHeaders = options.headers !== false;
  const msg = options.message ?? "Too Many Requests";
  const keyGen = options.keyGenerator ?? ((c: HttpContext) => c.ip ?? "global");
  const store = options.store ?? new MemoryRateLimitStore(maxEntries, windowMs);
  const limH = String(options.limit);

  const limit = options.limit;
  const skip = options.skip;
  const finishConsume = (consumed: RateLimitConsumeResult, next: HttpNext): Promise<Response> => {
    const { count, resetAt } = consumed;
    const resetSec = Math.max(0, Math.ceil((resetAt - Date.now()) / 1_000));
    if (count > limit) {
      const retryAfter = String(Math.max(1, resetSec));
      return Promise.reject(
        new TooManyRequestsError(msg, {
          headers: includeHeaders
            ? {
                "ratelimit-limit": limH,
                "ratelimit-remaining": "0",
                "ratelimit-reset": String(resetSec),
                "retry-after": retryAfter,
              }
            : { "retry-after": retryAfter },
        }),
      );
    }
    if (!includeHeaders) return next();
    const remH = String(Math.max(0, limit - count));
    const resH = String(resetSec);
    return next().then((res) =>
      mutateHeaders(res, (h) => {
        h.set("ratelimit-limit", limH);
        h.set("ratelimit-remaining", remH);
        h.set("ratelimit-reset", resH);
      }),
    );
  };
  const runConsume = (ctx: HttpContext, next: HttpNext): Promise<Response> => {
    const key = keyGen(ctx);
    if (isThenable(key)) {
      return Promise.resolve(key).then((k) => {
        const c = store.consume(k, windowMs);
        return isThenable(c)
          ? Promise.resolve(c).then((r) => finishConsume(r, next))
          : finishConsume(c, next);
      });
    }
    const c = store.consume(key, windowMs);
    return isThenable(c)
      ? Promise.resolve(c).then((r) => finishConsume(r, next))
      : finishConsume(c, next);
  };

  const awaitSkipAndConsume = async (
    pendingSkip: PromiseLike<boolean>,
    ctx: HttpContext,
    proceed: HttpNext,
  ): Promise<Response> => ((await pendingSkip) ? proceed() : runConsume(ctx, proceed));

  return {
    name: "sunx:http-rate-limit",
    handle(ctx, next) {
      if (skip) {
        const s = skip(ctx);
        if (isThenable(s)) {
          return awaitSkipAndConsume(s, ctx, next);
        }
        if (s) return next();
      }
      return runConsume(ctx, next);
    },
  };
}
