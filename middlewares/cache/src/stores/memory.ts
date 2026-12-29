// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";
import type {
  MemoryResponseCacheStoreOptions,
  ResponseCacheEntry,
  ResponseCacheStore,
} from "../contracts.ts";
import { assertKeys } from "../options.ts";

const MEMORY_STORE_KEYS = ["maxEntries", "maxTotalBytes"] as const;
/** 淘汰时单次探测已过期条目的最大扫描步数，确保写路径保持 O(1) 有界开销，避免全表扫描。 */
const MAX_EXPIRED_PROBE = 16;

/**
 * 有界 O(1) LRU 内存响应缓存存储（支持条目上限与可选总字节预算）。
 * `get` / `set` 均为纯同步操作，使缓存命中与 `304` 协商完整保留零 `Promise` 同步快速路径。
 */
export class MemoryResponseCacheStore implements ResponseCacheStore {
  readonly #entries = new Map<string, ResponseCacheEntry>();
  readonly #maxEntries: number;
  readonly #maxTotalBytes: number | undefined;
  #usedBytes = 0;

  constructor(
    maxEntriesOrOptions: number | MemoryResponseCacheStoreOptions = 1_000,
    maxTotalBytes?: number,
  ) {
    let resolvedMaxEntries: number;
    let resolvedMaxTotalBytes: number | undefined;

    if (typeof maxEntriesOrOptions === "number") {
      resolvedMaxEntries = maxEntriesOrOptions;
      resolvedMaxTotalBytes = maxTotalBytes;
    } else if (
      typeof maxEntriesOrOptions === "object" &&
      maxEntriesOrOptions !== null &&
      !Array.isArray(maxEntriesOrOptions)
    ) {
      assertKeys(maxEntriesOrOptions, MEMORY_STORE_KEYS, "MemoryResponseCacheStore");
      resolvedMaxEntries = maxEntriesOrOptions.maxEntries ?? 1_000;
      resolvedMaxTotalBytes = maxEntriesOrOptions.maxTotalBytes;
    } else {
      throw new HttpDefinitionError(
        "MemoryResponseCacheStore maxEntries must be a positive integer or options object.",
      );
    }

    if (!Number.isInteger(resolvedMaxEntries) || resolvedMaxEntries <= 0) {
      throw new HttpDefinitionError(
        "MemoryResponseCacheStore maxEntries must be a positive integer.",
      );
    }
    if (
      resolvedMaxTotalBytes !== undefined &&
      (!Number.isInteger(resolvedMaxTotalBytes) || resolvedMaxTotalBytes <= 0)
    ) {
      throw new HttpDefinitionError(
        "MemoryResponseCacheStore maxTotalBytes must be a positive integer.",
      );
    }

    this.#maxEntries = resolvedMaxEntries;
    this.#maxTotalBytes = resolvedMaxTotalBytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get usedBytes(): number {
    return this.#usedBytes;
  }

  get maxTotalBytes(): number | undefined {
    return this.#maxTotalBytes;
  }

  get(key: string): ResponseCacheEntry | undefined {
    const found = this.#entries.get(key);
    if (found === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, found);
    return found;
  }

  set(key: string, entry: ResponseCacheEntry): void {
    const entryBytes = entry.body.byteLength;
    const prev = this.#entries.get(key);
    if (prev !== undefined) {
      this.#entries.delete(key);
      this.#usedBytes -= prev.body.byteLength;
    }

    if (this.#maxTotalBytes !== undefined && entryBytes > this.#maxTotalBytes) {
      return;
    }

    const overBudget = (): boolean =>
      this.#entries.size >= this.#maxEntries ||
      (this.#maxTotalBytes !== undefined && this.#usedBytes + entryBytes > this.#maxTotalBytes);

    if (overBudget()) {
      let checked = 0;
      for (const [k, v] of this.#entries) {
        if (v.staleUntil <= entry.storedAt) {
          this.#entries.delete(k);
          this.#usedBytes -= v.body.byteLength;
        }
        if (++checked >= MAX_EXPIRED_PROBE || !overBudget()) break;
      }
      while (overBudget()) {
        const oldest = this.#entries.entries().next();
        if (oldest.done) break;
        this.#entries.delete(oldest.value[0]);
        this.#usedBytes -= oldest.value[1].body.byteLength;
      }
    }

    this.#entries.set(key, entry);
    this.#usedBytes += entryBytes;
  }

  delete(key: string): boolean {
    const existing = this.#entries.get(key);
    if (existing === undefined) return false;
    this.#entries.delete(key);
    this.#usedBytes -= existing.body.byteLength;
    return true;
  }

  prune(now = Date.now()): number {
    let removed = 0;
    for (const [k, v] of this.#entries) {
      if (v.staleUntil <= now) {
        this.#entries.delete(k);
        this.#usedBytes -= v.body.byteLength;
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.#entries.clear();
    this.#usedBytes = 0;
  }

  close(): void {
    this.#entries.clear();
    this.#usedBytes = 0;
  }
}
