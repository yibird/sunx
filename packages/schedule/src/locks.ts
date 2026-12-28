import { randomUUID } from "node:crypto";
import type { ScheduleLock, ScheduleLockLease, ScheduleTaskContext } from "./types.ts";

/** Options for `MemoryScheduleLock`. */
export interface MemoryScheduleLockOptions {
  /** Key prefix used when storing lock entries. Default: `"sunx:schedule:lock:"`. */
  readonly keyPrefix?: string;
  /** Lease duration in milliseconds before automatic expiry. Default: `30_000`. */
  readonly ttlMs?: number;
}

interface MemoryLeaseRecord {
  readonly token: string;
  readonly expiresAt: number;
}

/**
 * In-process TTL mutex implementing `ScheduleLock`.
 * Useful for single-process tests, dev environments, and coordinating overlapping triggers with token safety.
 */
export class MemoryScheduleLock implements ScheduleLock {
  readonly #keyPrefix: string;
  readonly #ttlMs: number;
  readonly #entries = new Map<string, MemoryLeaseRecord>();

  constructor(options: MemoryScheduleLockOptions = {}) {
    this.#keyPrefix = options.keyPrefix ?? "sunx:schedule:lock:";
    const ttlMs = options.ttlMs ?? 30_000;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("MemoryScheduleLock ttlMs must be a positive finite number.");
    }
    this.#ttlMs = Math.ceil(ttlMs);
  }

  async acquire(
    scheduleName: string,
    _context: ScheduleTaskContext,
  ): Promise<ScheduleLockLease | null> {
    const key = `${this.#keyPrefix}${scheduleName}`;
    const now = Date.now();
    const existing = this.#entries.get(key);
    if (existing !== undefined && existing.expiresAt > now) {
      return null;
    }
    const token = randomUUID();
    this.#entries.set(key, { token, expiresAt: now + this.#ttlMs });
    return {
      release: () => {
        const current = this.#entries.get(key);
        if (current !== undefined && current.token === token) {
          this.#entries.delete(key);
        }
      },
    };
  }
}

/** Duck-typed Redis client interface compatible with Bun native `RedisClient` and `ioredis`. */
export interface RedisLockClient {
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

/** Options for `RedisScheduleLock`. */
export interface RedisScheduleLockOptions {
  /** Key prefix used in Redis. Default: `"sunx:schedule:lock:"`. */
  readonly keyPrefix?: string;
  /** Lock TTL in milliseconds. Default: `30_000`. */
  readonly ttlMs?: number;
  /** Interval in milliseconds for automatic lease renewal while running (`0` disables renewal). Default: `Math.floor(ttlMs / 3)`. */
  readonly renewIntervalMs?: number;
}

const REDIS_RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const REDIS_RENEW_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

/**
 * Distributed schedule lock backed by Redis atomic `SET key token NX PX ttlMs`
 * with Lua compare-and-delete release and optional lease renewal.
 */
export class RedisScheduleLock implements ScheduleLock {
  readonly #client: RedisLockClient;
  readonly #keyPrefix: string;
  readonly #ttlMs: number;
  readonly #renewIntervalMs: number;

  constructor(client: RedisLockClient, options: RedisScheduleLockOptions = {}) {
    if (!client || typeof client.set !== "function" || typeof client.eval !== "function") {
      throw new TypeError("RedisScheduleLock requires a client with set() and eval() methods.");
    }
    this.#client = client;
    this.#keyPrefix = options.keyPrefix ?? "sunx:schedule:lock:";
    const ttlMs = options.ttlMs ?? 30_000;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("RedisScheduleLock ttlMs must be a positive finite number.");
    }
    this.#ttlMs = Math.ceil(ttlMs);
    const renew = options.renewIntervalMs ?? Math.floor(this.#ttlMs / 3);
    if (!Number.isFinite(renew) || renew < 0) {
      throw new RangeError("RedisScheduleLock renewIntervalMs must be a non-negative number.");
    }
    this.#renewIntervalMs = Math.floor(renew);
  }

  async acquire(
    scheduleName: string,
    context: ScheduleTaskContext,
  ): Promise<ScheduleLockLease | null> {
    const key = `${this.#keyPrefix}${scheduleName}`;
    const token = randomUUID();
    const res = await this.#client.set(key, token, "PX", this.#ttlMs, "NX");
    if (res !== "OK" && res !== true) {
      return null;
    }

    let released = false;
    let renewTimer: ReturnType<typeof setInterval> | undefined;
    const stopRenew = (): void => {
      if (renewTimer !== undefined) {
        clearInterval(renewTimer);
        renewTimer = undefined;
      }
      context.signal.removeEventListener("abort", stopRenew);
    };

    if (this.#renewIntervalMs > 0 && !context.signal.aborted) {
      renewTimer = setInterval(() => {
        if (released) {
          stopRenew();
          return;
        }
        void Promise.resolve(
          this.#client.eval(REDIS_RENEW_SCRIPT, [key], [token, String(this.#ttlMs)]),
        ).then(
          (ok) => {
            if (Number(ok) === 0) stopRenew();
          },
          () => {
            // Best-effort lease renewal; release handles cleanup.
          },
        );
      }, this.#renewIntervalMs);
      if (typeof renewTimer === "object" && "unref" in renewTimer) {
        renewTimer.unref();
      }
      context.signal.addEventListener("abort", stopRenew, { once: true });
    }

    return {
      release: async () => {
        if (released) return;
        released = true;
        stopRenew();
        await this.#client.eval(REDIS_RELEASE_SCRIPT, [key], [token]);
      },
    };
  }
}

/** Reserved PostgreSQL connection capable of running parameterized advisory lock queries. */
export interface PostgresAdvisoryConnection {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>;
  release(): void | Promise<void>;
}

/** Pool-like PostgreSQL handle exposing `reserve()` or `connect()`. */
export interface PostgresAdvisoryPool {
  reserve?: () => Promise<PostgresAdvisoryConnection>;
  connect?: () => Promise<PostgresAdvisoryConnection>;
}

/** Options for `PostgresAdvisoryScheduleLock`. */
export interface PostgresAdvisoryScheduleLockOptions {
  /** Namespace prefix mixed into the deterministic lock key hash. Default: `"sunx:schedule:"`. */
  readonly keyPrefix?: string;
}

/** Computes a deterministic dual signed 32-bit FNV-1a hash pair for `pg_try_advisory_lock(int4, int4)`. */
export function hashScheduleLockKey(name: string): readonly [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return [h1 | 0, h2 | 0];
}

function extractBoolRow(result: unknown): boolean {
  const rows = Array.isArray(result)
    ? result
    : result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)
      ? result.rows
      : [];
  const first = rows[0];
  if (!first || typeof first !== "object") return false;
  const values = Object.values(first as Record<string, unknown>);
  return values[0] === true || values[0] === "t" || values[0] === 1;
}

/**
 * Distributed schedule lock backed by session-level PostgreSQL advisory locks
 * (`pg_try_advisory_lock($1, $2)` / `pg_advisory_unlock($1, $2)`).
 */
export class PostgresAdvisoryScheduleLock implements ScheduleLock {
  readonly #pool: PostgresAdvisoryPool;
  readonly #keyPrefix: string;

  constructor(pool: PostgresAdvisoryPool, options: PostgresAdvisoryScheduleLockOptions = {}) {
    if (!pool || (typeof pool.reserve !== "function" && typeof pool.connect !== "function")) {
      throw new TypeError(
        "PostgresAdvisoryScheduleLock requires a pool with reserve() or connect().",
      );
    }
    this.#pool = pool;
    this.#keyPrefix = options.keyPrefix ?? "sunx:schedule:";
  }

  async acquire(
    scheduleName: string,
    _context: ScheduleTaskContext,
  ): Promise<ScheduleLockLease | null> {
    const [k1, k2] = hashScheduleLockKey(`${this.#keyPrefix}${scheduleName}`);
    const conn =
      typeof this.#pool.reserve === "function"
        ? await this.#pool.reserve()
        : await this.#pool.connect!();

    let locked: boolean;
    try {
      const result = await conn.query("SELECT pg_try_advisory_lock($1, $2) AS locked", [k1, k2]);
      locked = extractBoolRow(result);
    } catch (err) {
      await conn.release();
      throw err;
    }

    if (!locked) {
      await conn.release();
      return null;
    }

    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try {
          await conn.query("SELECT pg_advisory_unlock($1, $2)", [k1, k2]);
        } finally {
          await conn.release();
        }
      },
    };
  }
}
