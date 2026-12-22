// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";
import type { ResponseCacheEntry, ResponseCacheStore } from "../contracts.ts";

/**
 * 有界 O(1) LRU 内存响应缓存存储。
 * `get` / `set` 均为纯同步操作，使缓存命中与 `304` 协商完整保留零 `Promise` 同步快速路径。
 */
export class MemoryResponseCacheStore implements ResponseCacheStore {
  readonly #entries = new Map<string, ResponseCacheEntry>();
  readonly #maxEntries: number;

  constructor(maxEntries = 1_000) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new HttpDefinitionError(
        "MemoryResponseCacheStore maxEntries must be a positive integer.",
      );
    }
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): ResponseCacheEntry | undefined {
    const found = this.#entries.get(key);
    if (found === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, found);
    return found;
  }

  set(key: string, entry: ResponseCacheEntry): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.#maxEntries) {
      let checked = 0;
      for (const [k, v] of this.#entries) {
        if (v.staleUntil <= entry.storedAt) this.#entries.delete(k);
        if (++checked >= 16 || this.#entries.size < this.#maxEntries) break;
      }
      if (this.#entries.size >= this.#maxEntries) {
        const oldest = this.#entries.keys().next().value;
        if (oldest !== undefined) this.#entries.delete(oldest);
      }
    }
    this.#entries.set(key, entry);
  }

  delete(key: string): boolean {
    return this.#entries.delete(key);
  }

  prune(now = Date.now()): number {
    let removed = 0;
    for (const [k, v] of this.#entries) {
      if (v.staleUntil <= now) {
        this.#entries.delete(k);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.#entries.clear();
  }

  close(): void {
    this.#entries.clear();
  }
}
