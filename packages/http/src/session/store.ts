// @sunxjs/transform-ignore
import { isPositiveInteger } from "@sunxjs/core/internal";
import type { CookieOptions, CookieSecret } from "../cookies/index.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import type { HttpContext } from "../types.ts";

/** Plain key-value payload stored inside an HTTP session. */
export type SessionData = Record<string, unknown>;

/** Persisted session record stored by a `SessionStore`. */
export interface SessionRecord<T extends object = SessionData> {
  readonly data: T;
  /** Absolute expiration timestamp in epoch milliseconds. */
  readonly expiresAt: number;
}

/**
 * Pluggable persistence backend for built-in HTTP sessions (`HttpModule.forRoot({ session })`).
 * Implementations may be synchronous (e.g. `MemorySessionStore`) or async (e.g. Redis / `@sunxjs/cache`).
 */
export interface SessionStore<T extends object = SessionData> {
  get(id: string): SessionRecord<T> | undefined | Promise<SessionRecord<T> | undefined>;
  set(id: string, record: SessionRecord<T>, ttlMs: number): void | Promise<void>;
  delete(id: string): void | Promise<void>;
  /** Optional fast path used when only expiration slides forward without payload changes. */
  touch?(id: string, expiresAt: number, ttlMs: number): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

/** Configuration options for built-in HTTP sessions (`HttpModule.forRoot({ session })`). */
export interface SessionOptions<T extends object = SessionData> {
  readonly secret?: CookieSecret;
  readonly name?: string;
  readonly ttlMs?: number;
  readonly store?: SessionStore<T>;
  readonly maxEntries?: number;
  readonly cookie?: CookieOptions;
  readonly rolling?: boolean;
  readonly saveUninitialized?: boolean;
  readonly genId?: (ctx: HttpContext) => string;
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
}

export const DEFAULT_COOKIE_NAME = "sid";
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_MAX_ENTRIES = 10_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export const checkPosInt = (v: number, msg: string): void => {
  if (!isPositiveInteger(v)) throw new HttpDefinitionError(msg);
};

export const checkPosFinite = (v: number, msg: string): void => {
  if (!Number.isFinite(v) || v <= 0) throw new HttpDefinitionError(msg);
};

/**
 * Bounded LRU in-memory `SessionStore` with `structuredClone` isolation and lazy `unref()`'d
 * expiration sweeps. Suitable for single-instance servers, development, and tests.
 */
export class MemorySessionStore<T extends object = SessionData> implements SessionStore<T> {
  readonly #records = new Map<string, SessionRecord<T>>();
  readonly #max: number;
  readonly #interval: number;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES, sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS) {
    checkPosInt(maxEntries, "MemorySessionStore maxEntries must be a positive integer.");
    checkPosFinite(
      sweepIntervalMs,
      "MemorySessionStore sweepIntervalMs must be a positive finite number.",
    );
    this.#max = maxEntries;
    this.#interval = Math.min(Math.max(sweepIntervalMs, 1_000), DEFAULT_SWEEP_INTERVAL_MS);
  }

  get size(): number {
    return this.#records.size;
  }

  get(id: string): SessionRecord<T> | undefined {
    const rec = this.#records.get(id);
    if (!rec) return undefined;
    if (rec.expiresAt <= Date.now()) {
      this.#records.delete(id);
      this.#maybeStopTimer();
      return undefined;
    }
    this.#records.delete(id);
    this.#records.set(id, rec);
    return { data: structuredClone(rec.data), expiresAt: rec.expiresAt };
  }

  set(id: string, record: SessionRecord<T>, _ttlMs: number): void {
    const now = Date.now();
    if (record.expiresAt <= now) {
      this.#records.delete(id);
      this.#maybeStopTimer();
      return;
    }
    if (!this.#records.has(id) && this.#records.size >= this.#max) {
      let checked = 0;
      for (const [k, r] of this.#records) {
        if (r.expiresAt <= now) this.#records.delete(k);
        if (++checked >= 16) break;
      }
      if (this.#records.size >= this.#max) {
        const oldest = this.#records.keys().next().value;
        if (oldest !== undefined) this.#records.delete(oldest);
      }
    }
    this.#records.delete(id);
    this.#records.set(id, { data: structuredClone(record.data), expiresAt: record.expiresAt });
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        const t = Date.now();
        for (const [k, r] of this.#records) {
          if (r.expiresAt <= t) this.#records.delete(k);
        }
        this.#maybeStopTimer();
      }, this.#interval);
      this.#timer.unref?.();
    }
  }

  delete(id: string): void {
    this.#records.delete(id);
    this.#maybeStopTimer();
  }

  touch(id: string, expiresAt: number, _ttlMs: number): void {
    const rec = this.#records.get(id);
    if (!rec) return;
    if (rec.expiresAt <= Date.now() || expiresAt <= Date.now()) {
      this.#records.delete(id);
      this.#maybeStopTimer();
      return;
    }
    this.#records.delete(id);
    this.#records.set(id, { data: rec.data, expiresAt });
  }

  dispose(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#records.clear();
  }

  #maybeStopTimer(): void {
    if (this.#records.size === 0 && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}
