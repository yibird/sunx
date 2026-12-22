// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";

export interface RateLimitConsumeResult {
  readonly count: number;
  readonly resetAt: number;
}

export interface RateLimitStore {
  consume(key: string, windowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
  dispose?(): void | Promise<void>;
}

export const checkPosInt = (v: number, msg: string): void => {
  if (!Number.isInteger(v) || v <= 0) throw new HttpDefinitionError(msg);
};

export const checkPosFinite = (v: number, msg: string): void => {
  if (!Number.isFinite(v) || v <= 0) throw new HttpDefinitionError(msg);
};

/**
 * Bounded LRU-ish fixed-window in-memory store.
 * Evicts up to 16 expired entries before falling back to removing the least-recently-used key.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, { count: number; resetAt: number }>();
  readonly #max: number;
  readonly #interval: number;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(max = 10_000, windowMs = 60_000) {
    checkPosInt(max, "MemoryRateLimitStore maxEntries must be a positive integer.");
    checkPosFinite(windowMs, "MemoryRateLimitStore windowMs must be a positive finite number.");
    this.#max = max;
    this.#interval = Math.min(Math.max(windowMs, 1_000), 60_000);
  }

  get size(): number {
    return this.#buckets.size;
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

  dispose(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#buckets.clear();
  }
}
