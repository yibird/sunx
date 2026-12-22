import { isNonNegativeInteger } from "@sunxjs/core/internal";
import type { DocumentNode } from "graphql";
import { GraphQLConfigurationError } from "./errors.ts";
import { MAX_CACHED_QUERY_BYTES } from "./limits.ts";

/**
 * O(1) Map-based LRU 文档缓存。仅缓存 `<= 8 KB` 的合法已校验文档，防止内存膨胀。
 */
export class DocumentCache {
  readonly #maxSize: number;
  readonly #entries = new Map<string, DocumentNode>();
  #hits = 0;
  #misses = 0;

  constructor(maxSize = 1000) {
    if (!isNonNegativeInteger(maxSize)) {
      throw new GraphQLConfigurationError("documentCacheSize must be a non-negative integer.");
    }
    this.#maxSize = maxSize;
  }

  get(query: string): DocumentNode | undefined {
    if (this.#maxSize === 0 || query.length > MAX_CACHED_QUERY_BYTES) return undefined;
    const hit = this.#entries.get(query);
    if (!hit) {
      this.#misses++;
      return undefined;
    }
    // LRU 刷新
    this.#entries.delete(query);
    this.#entries.set(query, hit);
    this.#hits++;
    return hit;
  }

  set(query: string, doc: DocumentNode): void {
    if (this.#maxSize === 0 || Buffer.byteLength(query, "utf8") > MAX_CACHED_QUERY_BYTES) return;
    if (this.#entries.has(query)) {
      this.#entries.delete(query);
    } else if (this.#entries.size >= this.#maxSize) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(query, doc);
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }

  get stats(): { readonly size: number; readonly hits: number; readonly misses: number } {
    return { size: this.#entries.size, hits: this.#hits, misses: this.#misses };
  }
}
