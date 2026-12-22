// @sunxjs/transform-ignore
import { TooManyRequestsError } from "../errors.ts";
import { assertOptionKeys } from "../module.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import { checkPosFinite, checkPosInt, isThenable, mutateHeaders } from "./shared.ts";

export interface RateLimitConsumeResult {
  readonly count: number;
  readonly resetAt: number;
}

export interface RateLimitStore {
  consume(key: string, windowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
  dispose?(): void | Promise<void>;
}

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

/**
 * Bounded LRU-ish fixed-window in-memory store.
 * Evicts up to 16 expired entries before falling back to removing the oldest key so active quotas
 * are preserved under bursty traffic.
 */
class MemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, { count: number; resetAt: number }>();
  readonly #max: number;
  readonly #interval: number;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(max: number, windowMs: number) {
    this.#max = max;
    this.#interval = Math.min(Math.max(windowMs, 1_000), 60_000);
  }

  consume(key: string, windowMs: number): RateLimitConsumeResult {
    const now = Date.now();
    const cur = this.#buckets.get(key);
    if (cur && cur.resetAt > now) {
      this.#buckets.delete(key);
      this.#buckets.set(key, cur);
      return { count: ++cur.count, resetAt: cur.resetAt };
    }
    if (cur) this.#buckets.delete(key);
    if (this.#buckets.size >= this.#max) {
      let checked = 0;
      for (const [k, b] of this.#buckets) {
        if (b.resetAt <= now) this.#buckets.delete(k);
        if (++checked >= 16) break;
      }
      if (this.#buckets.size >= this.#max) {
        const oldest = this.#buckets.keys().next().value;
        if (oldest !== undefined) this.#buckets.delete(oldest);
      }
    }
    const bucket = { count: 1, resetAt: now + windowMs };
    this.#buckets.set(key, bucket);
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        const t = Date.now();
        for (const [k, b] of this.#buckets) if (b.resetAt <= t) this.#buckets.delete(k);
        if (this.#buckets.size === 0 && this.#timer) {
          clearInterval(this.#timer);
          this.#timer = undefined;
        }
      }, this.#interval);
      this.#timer.unref?.();
    }
    return { count: 1, resetAt: bucket.resetAt };
  }
}

/**
 * Enforces fixed-window rate limits with standard `RateLimit-*` and `Retry-After` headers.
 * Sync-first execution avoids extra Promises when `skip`, `keyGenerator`, and `store` are sync.
 */
export function rateLimit(options: RateLimitOptions): HttpMiddleware {
  assertOptionKeys("rateLimit", options, [
    "limit",
    "windowMs",
    "keyGenerator",
    "skip",
    "store",
    "maxEntries",
    "headers",
    "message",
  ]);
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
