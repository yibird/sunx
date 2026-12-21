import type { Disposable } from "@sunxjs/core";
import {
  systemAuthClock,
  type AuthCacheLike,
  type AuthClock,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { AuthClosedError, AuthConfigurationError, AuthStoreError } from "../errors.ts";

export interface CacheAuthStoreOptions {
  /** 鸭子类型缓存实例（直接兼容 `@sunxjs/cache` 的 `Cache` 与 `ScopedCache`）。 */
  readonly cache: AuthCacheLike;
  /** 是否在 `store.close()` 时关闭底层缓存；默认 `false`（外部共享缓存遵循严格所有权边界）。 */
  readonly ownsCache?: boolean;
  /** 逻辑键前缀，默认 `"sunx:auth"`。 */
  readonly keyPrefix?: string;
  /** 索引键保底 TTL（毫秒），默认取写入会话 TTL 的最大值且不少于 7 天。 */
  readonly indexTtlMs?: number;
  readonly clock?: AuthClock;
}

const DEFAULT_INDEX_TTL_MS = 7 * 86_400_000;

function assertPrefix(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new AuthConfigurationError(
      "CacheAuthStore keyPrefix must be a non-empty string without whitespace.",
    );
  }
  return value;
}

/**
 * 将 `@sunxjs/cache` 的 `Cache` / `ScopedCache` 或任意 `AuthCacheLike` 适配为 `AuthStore`。
 * 对同一 `(realm, subjectId)` 的索引更新内置进程内异步互斥，防止并发登录导致索引丢项。
 */
export class CacheAuthStore implements AuthStore, Disposable, AsyncDisposable {
  readonly name = "cache";

  readonly #cache: AuthCacheLike;
  readonly #ownsCache: boolean;
  readonly #keyPrefix: string;
  readonly #indexTtlMs: number;
  readonly #clock: AuthClock;
  readonly #locks = new Map<string, Promise<void>>();
  #closed = false;

  constructor(options: CacheAuthStoreOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new AuthConfigurationError("CacheAuthStore options must be an object.");
    }
    const cache = options.cache;
    if (
      !cache ||
      typeof cache !== "object" ||
      typeof cache.get !== "function" ||
      typeof cache.set !== "function" ||
      typeof cache.del !== "function"
    ) {
      throw new AuthConfigurationError(
        "CacheAuthStore requires a cache implementing get(), set(), and del().",
      );
    }
    const indexTtlMs = options.indexTtlMs ?? DEFAULT_INDEX_TTL_MS;
    if (!Number.isInteger(indexTtlMs) || indexTtlMs < 1) {
      throw new AuthConfigurationError("CacheAuthStore indexTtlMs must be a positive integer.");
    }

    this.#cache = cache;
    this.#ownsCache = options.ownsCache ?? false;
    this.#keyPrefix =
      options.keyPrefix === undefined ? "sunx:auth" : assertPrefix(options.keyPrefix);
    this.#indexTtlMs = indexTtlMs;
    this.#clock = options.clock ?? systemAuthClock;
  }

  get ownsCache(): boolean {
    return this.#ownsCache;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #sessionKey(realm: string, sessionId: string): string {
    return `${this.#keyPrefix}:${realm}:sess:${sessionId}`;
  }

  #subjectKey(realm: string, subjectId: string): string {
    return `${this.#keyPrefix}:${realm}:subj:${subjectId}`;
  }

  async getSession(realm: string, sessionId: string): Promise<AuthSessionRecord | undefined> {
    this.#assertOpen();
    try {
      const record = await this.#cache.get<AuthSessionRecord>(this.#sessionKey(realm, sessionId));
      if (!record || typeof record !== "object") return undefined;
      return Object.freeze({
        ...record,
        data: Object.freeze({ ...record.data }),
      });
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "getSession",
        `Cache auth store getSession failed for "${realm}:${sessionId}".`,
        { cause },
      );
    }
  }

  async setSession(record: AuthSessionRecord, ttlMs: number): Promise<void> {
    this.#assertOpen();
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      await this.deleteSession(record.realm, record.sessionId, record.subjectId);
      return;
    }

    const frozen: AuthSessionRecord = Object.freeze({
      ...record,
      data: Object.freeze({ ...record.data }),
    });

    try {
      await this.#cache.set(this.#sessionKey(frozen.realm, frozen.sessionId), frozen, {
        ttl: Math.ceil(ttlMs),
      });

      const subjKey = this.#subjectKey(frozen.realm, frozen.subjectId);
      await this.#withSubjectLock(subjKey, async () => {
        const existing = (await this.#cache.get<readonly string[]>(subjKey)) ?? [];
        const idSet = new Set<string>(Array.isArray(existing) ? existing : []);
        if (frozen.status === "active") {
          idSet.add(frozen.sessionId);
        } else {
          idSet.delete(frozen.sessionId);
        }
        if (idSet.size === 0) {
          await this.#cache.del(subjKey);
        } else {
          await this.#cache.set(subjKey, [...idSet], {
            ttl: Math.max(this.#indexTtlMs, Math.ceil(ttlMs)),
          });
        }
      });
    } catch (cause) {
      if (cause instanceof AuthStoreError) throw cause;
      throw new AuthStoreError(
        this.name,
        "setSession",
        `Cache auth store setSession failed for "${frozen.realm}:${frozen.sessionId}".`,
        { cause },
      );
    }
  }

  async touchSession(
    realm: string,
    sessionId: string,
    update: {
      readonly lastActiveAt: number;
      readonly expiresAt: number;
      readonly activeExpiresAt?: number;
    },
    ttlMs: number,
  ): Promise<boolean> {
    this.#assertOpen();
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
    const sessKey = this.#sessionKey(realm, sessionId);
    try {
      const peek = await this.#cache.get<AuthSessionRecord>(sessKey);
      if (!peek || typeof peek !== "object" || typeof peek.subjectId !== "string") return false;
      const subjKey = this.#subjectKey(realm, peek.subjectId);
      return await this.#withSubjectLock(subjKey, async () => {
        const record = await this.#cache.get<AuthSessionRecord>(sessKey);
        if (!record || typeof record !== "object") return false;
        const now = this.#clock.now();
        if (
          record.status !== "active" ||
          now >= record.expiresAt ||
          (record.activeExpiresAt !== undefined && now >= record.activeExpiresAt)
        ) {
          return false;
        }
        const updated: AuthSessionRecord = Object.freeze({
          ...record,
          lastActiveAt: update.lastActiveAt,
          expiresAt: update.expiresAt,
          ...(update.activeExpiresAt !== undefined
            ? { activeExpiresAt: update.activeExpiresAt }
            : {}),
          data: Object.freeze({ ...record.data }),
        });
        await this.#cache.set(sessKey, updated, { ttl: Math.ceil(ttlMs) });
        return true;
      });
    } catch (cause) {
      if (cause instanceof AuthStoreError) throw cause;
      throw new AuthStoreError(
        this.name,
        "touchSession",
        `Cache auth store touchSession failed for "${realm}:${sessionId}".`,
        { cause },
      );
    }
  }

  async deleteSession(realm: string, sessionId: string, subjectId?: string): Promise<boolean> {
    this.#assertOpen();
    try {
      const sessKey = this.#sessionKey(realm, sessionId);
      let resolvedSubjectId = subjectId;
      if (resolvedSubjectId === undefined) {
        const existing = await this.#cache.get<AuthSessionRecord>(sessKey);
        if (existing && typeof existing.subjectId === "string") {
          resolvedSubjectId = existing.subjectId;
        }
      }
      const existed = await this.#cache.del(sessKey);
      if (resolvedSubjectId !== undefined) {
        const subjKey = this.#subjectKey(realm, resolvedSubjectId);
        await this.#withSubjectLock(subjKey, async () => {
          const existing = await this.#cache.get<readonly string[]>(subjKey);
          if (!Array.isArray(existing)) return;
          const next = existing.filter((id) => id !== sessionId);
          if (next.length === existing.length) return;
          if (next.length === 0) {
            await this.#cache.del(subjKey);
          } else {
            await this.#cache.set(subjKey, next, { ttl: this.#indexTtlMs });
          }
        });
      }
      return existed;
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "deleteSession",
        `Cache auth store deleteSession failed for "${realm}:${sessionId}".`,
        { cause },
      );
    }
  }

  async listSubjectSessions(
    realm: string,
    subjectId: string,
  ): Promise<readonly AuthSessionRecord[]> {
    this.#assertOpen();
    try {
      const subjKey = this.#subjectKey(realm, subjectId);
      const ids = await this.#cache.get<readonly string[]>(subjKey);
      if (!Array.isArray(ids) || ids.length === 0) return Object.freeze([]);

      const now = this.#clock.now();
      const loaded = await Promise.all(
        ids.map(async (sessionId) => ({
          sessionId,
          record: await this.#cache.get<AuthSessionRecord>(this.#sessionKey(realm, sessionId)),
        })),
      );

      const active: AuthSessionRecord[] = [];
      const activeIds: string[] = [];
      for (const item of loaded) {
        const rec = item.record;
        if (!rec || rec.status !== "active") continue;
        if (
          now >= rec.expiresAt ||
          (rec.activeExpiresAt !== undefined && now >= rec.activeExpiresAt)
        ) {
          continue;
        }
        activeIds.push(item.sessionId);
        active.push(
          Object.freeze({
            ...rec,
            data: Object.freeze({ ...rec.data }),
          }),
        );
      }

      if (activeIds.length !== ids.length) {
        await this.#withSubjectLock(subjKey, async () => {
          if (activeIds.length === 0) {
            await this.#cache.del(subjKey);
          } else {
            await this.#cache.set(subjKey, activeIds, { ttl: this.#indexTtlMs });
          }
        });
      }

      active.sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId));
      return Object.freeze(active);
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "listSubjectSessions",
        `Cache auth store listSubjectSessions failed for "${realm}:${subjectId}".`,
        { cause },
      );
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsCache && typeof this.#cache.close === "function") {
      await this.#cache.close();
    }
  }

  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #withSubjectLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.#locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#locks.get(key) === tail) {
        this.#locks.delete(key);
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new AuthClosedError("CacheAuthStore is closed.");
    }
  }
}
