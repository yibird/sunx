import type { Disposable } from "@sunxjs/core";
import {
  systemAuthClock,
  type AuthClock,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { AuthClosedError, AuthConfigurationError } from "../errors.ts";
import { isArray } from "@sunxjs/core/internal";

export interface MemoryAuthStoreOptions {
  readonly clock?: AuthClock;
  /** 内存会话条目容量上限（含未过期墓碑），默认 `100_000`。 */
  readonly maxEntries?: number;
  /** 后台定时清理间隔（毫秒）；默认 `0`（采用惰性过期 + 写入期轻量抽样清理，避免测试挂起定时器）。 */
  readonly sweepInterval?: number;
}

interface StoredEntry {
  readonly record: AuthSessionRecord;
  readonly storeExpiresAt: number;
}

const DEFAULT_MAX_ENTRIES = 100_000;

function sessionCompositeKey(realm: string, sessionId: string): string {
  return `${realm}\0${sessionId}`;
}

function subjectCompositeKey(realm: string, subjectId: string): string {
  return `${realm}\0${subjectId}`;
}

function cloneFrozenRecord(record: AuthSessionRecord): AuthSessionRecord {
  return Object.freeze({
    ...record,
    data: Object.freeze({ ...record.data }),
  });
}

/**
 * 进程内内存会话存储（零外部依赖，适合开发、单机部署与确定性单测）。
 */
export class MemoryAuthStore implements AuthStore, Disposable, AsyncDisposable {
  readonly name = "memory";

  readonly #clock: AuthClock;
  readonly #maxEntries: number;
  readonly #sessions = new Map<string, StoredEntry>();
  readonly #subjectIndex = new Map<string, Set<string>>();
  readonly #revokedKeys = new Set<string>();
  #sweepIter: MapIterator<[string, StoredEntry]> | undefined;
  #sweepTimer: ReturnType<typeof setInterval> | undefined;
  #writesSinceSweep = 0;
  #closed = false;

  constructor(options: MemoryAuthStoreOptions = {}) {
    if (options === null || typeof options !== "object" || isArray(options)) {
      throw new AuthConfigurationError("MemoryAuthStore options must be an object.");
    }
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new AuthConfigurationError("MemoryAuthStore maxEntries must be a positive integer.");
    }
    const sweepInterval = options.sweepInterval ?? 0;
    if (!Number.isInteger(sweepInterval) || sweepInterval < 0) {
      throw new AuthConfigurationError(
        "MemoryAuthStore sweepInterval must be a non-negative integer.",
      );
    }

    this.#clock = options.clock ?? systemAuthClock;
    this.#maxEntries = maxEntries;

    if (sweepInterval > 0) {
      this.#sweepTimer = setInterval(() => {
        if (!this.#closed) this.sweep();
      }, sweepInterval);
      this.#sweepTimer.unref?.();
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  get size(): number {
    this.sweep();
    return this.#sessions.size;
  }

  async getSession(realm: string, sessionId: string): Promise<AuthSessionRecord | undefined> {
    this.#assertOpen();
    const key = sessionCompositeKey(realm, sessionId);
    const entry = this.#sessions.get(key);
    if (!entry) return undefined;
    if (this.#clock.now() >= entry.storeExpiresAt) {
      this.#removeEntry(key, entry.record);
      return undefined;
    }
    return entry.record;
  }

  async setSession(record: AuthSessionRecord, ttl: number): Promise<void> {
    this.#assertOpen();
    if (!Number.isFinite(ttl) || ttl <= 0) {
      await this.deleteSession(record.realm, record.sessionId, record.subjectId);
      return;
    }

    const now = this.#clock.now();
    this.#writesSinceSweep++;
    if (this.#writesSinceSweep >= 256 || this.#sessions.size >= this.#maxEntries) {
      this.#sweepBatch(64, now);
      this.#writesSinceSweep = 0;
    }

    const key = sessionCompositeKey(record.realm, record.sessionId);
    if (!this.#sessions.has(key) && this.#sessions.size >= this.#maxEntries) {
      const revokedKey = this.#revokedKeys.values().next().value;
      const victimKey = revokedKey ?? this.#sessions.keys().next().value;
      if (victimKey !== undefined) {
        const victim = this.#sessions.get(victimKey);
        if (victim) this.#removeEntry(victimKey, victim.record);
      }
    }

    const frozen = cloneFrozenRecord(record);
    this.#sessions.set(key, {
      record: frozen,
      storeExpiresAt: now + ttl,
    });

    const subjKey = subjectCompositeKey(frozen.realm, frozen.subjectId);
    if (frozen.status === "active") {
      this.#revokedKeys.delete(key);
      let ids = this.#subjectIndex.get(subjKey);
      if (!ids) {
        ids = new Set<string>();
        this.#subjectIndex.set(subjKey, ids);
      }
      ids.add(frozen.sessionId);
    } else {
      this.#revokedKeys.add(key);
      const ids = this.#subjectIndex.get(subjKey);
      if (ids) {
        ids.delete(frozen.sessionId);
        if (ids.size === 0) this.#subjectIndex.delete(subjKey);
      }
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
    ttl: number,
  ): Promise<boolean> {
    this.#assertOpen();
    if (!Number.isFinite(ttl) || ttl <= 0) return false;
    const key = sessionCompositeKey(realm, sessionId);
    const entry = this.#sessions.get(key);
    if (!entry) return false;
    const now = this.#clock.now();
    if (now >= entry.storeExpiresAt) {
      this.#removeEntry(key, entry.record);
      return false;
    }
    const rec = entry.record;
    if (
      rec.status !== "active" ||
      now >= rec.expiresAt ||
      (rec.activeExpiresAt !== undefined && now >= rec.activeExpiresAt)
    ) {
      return false;
    }
    const updated: AuthSessionRecord = Object.freeze({
      ...rec,
      lastActiveAt: update.lastActiveAt,
      expiresAt: update.expiresAt,
      ...(update.activeExpiresAt !== undefined ? { activeExpiresAt: update.activeExpiresAt } : {}),
    });
    this.#sessions.set(key, {
      record: updated,
      storeExpiresAt: now + ttl,
    });
    return true;
  }

  async deleteSession(realm: string, sessionId: string, subjectId?: string): Promise<boolean> {
    this.#assertOpen();
    const key = sessionCompositeKey(realm, sessionId);
    const existing = this.#sessions.get(key);
    if (existing) {
      const expired = this.#clock.now() >= existing.storeExpiresAt;
      this.#removeEntry(key, existing.record);
      return !expired;
    }
    if (subjectId !== undefined) {
      const subjKey = subjectCompositeKey(realm, subjectId);
      const ids = this.#subjectIndex.get(subjKey);
      if (ids) {
        ids.delete(sessionId);
        if (ids.size === 0) this.#subjectIndex.delete(subjKey);
      }
    }
    return false;
  }

  async listSubjectSessions(
    realm: string,
    subjectId: string,
  ): Promise<readonly AuthSessionRecord[]> {
    this.#assertOpen();
    const subjKey = subjectCompositeKey(realm, subjectId);
    const ids = this.#subjectIndex.get(subjKey);
    if (!ids || ids.size === 0) return Object.freeze([]);

    const now = this.#clock.now();
    const active: AuthSessionRecord[] = [];
    const stale: string[] = [];

    for (const sessionId of ids) {
      const key = sessionCompositeKey(realm, sessionId);
      const entry = this.#sessions.get(key);
      if (!entry || now >= entry.storeExpiresAt) {
        if (entry) this.#sessions.delete(key);
        stale.push(sessionId);
        continue;
      }
      const rec = entry.record;
      if (rec.status !== "active") {
        stale.push(sessionId);
        continue;
      }
      if (
        now >= rec.expiresAt ||
        (rec.activeExpiresAt !== undefined && now >= rec.activeExpiresAt)
      ) {
        stale.push(sessionId);
        continue;
      }
      active.push(rec);
    }

    for (const sessionId of stale) {
      ids.delete(sessionId);
    }
    if (ids.size === 0) {
      this.#subjectIndex.delete(subjKey);
    }

    active.sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId));
    return Object.freeze(active);
  }

  /** 手动清理所有已过物理 TTL 的会话条目与空索引。 */
  sweep(): number {
    const now = this.#clock.now();
    let removed = 0;
    for (const [key, entry] of this.#sessions) {
      if (now >= entry.storeExpiresAt) {
        this.#removeEntry(key, entry.record);
        removed++;
      }
    }
    return removed;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#sweepTimer !== undefined) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    this.#sweepIter = undefined;
    this.#sessions.clear();
    this.#subjectIndex.clear();
    this.#revokedKeys.clear();
  }

  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #sweepBatch(maxScan: number, now: number): number {
    if (this.#sessions.size === 0) {
      this.#sweepIter = undefined;
      return 0;
    }
    const iter = (this.#sweepIter ??= this.#sessions.entries());
    let removed = 0;
    for (let i = 0; i < maxScan; i++) {
      const step = iter.next();
      if (step.done) {
        this.#sweepIter = undefined;
        break;
      }
      const [key, entry] = step.value;
      if (now >= entry.storeExpiresAt) {
        this.#removeEntry(key, entry.record);
        removed++;
      }
    }
    return removed;
  }

  #removeEntry(key: string, record: AuthSessionRecord): void {
    this.#sessions.delete(key);
    this.#revokedKeys.delete(key);
    const subjKey = subjectCompositeKey(record.realm, record.subjectId);
    const ids = this.#subjectIndex.get(subjKey);
    if (ids) {
      ids.delete(record.sessionId);
      if (ids.size === 0) this.#subjectIndex.delete(subjKey);
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new AuthClosedError("MemoryAuthStore is closed.");
    }
  }
}
