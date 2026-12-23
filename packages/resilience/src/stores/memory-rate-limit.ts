import {
  systemResilienceClock,
  type RateLimitConsumeInput,
  type RateLimitDecision,
  type RateLimitStore,
  type ResilienceClock,
} from "../contracts.ts";
import { ResilienceClosedError } from "../errors.ts";
import { assertObject, assertPositiveFinite, assertPositiveInteger } from "../internal/utils.ts";

/** `MemoryRateLimitStore` 配置选项。 */
export interface MemoryRateLimitStoreOptions {
  /** 最大保留限流键数量，默认 `10_000`（防止高基数 IP/Key 攻击耗尽内存；传 `Infinity` 关闭上限）。 */
  readonly maxKeys?: number;
  /** 可注入时钟，便于确定性测试。 */
  readonly clock?: ResilienceClock;
}

interface SlidingWindowEntry {
  readonly kind: "sliding-window";
  windowStart: number;
  previousCount: number;
  currentCount: number;
  expiresAt: number;
}

interface TokenBucketEntry {
  readonly kind: "token-bucket";
  tokens: number;
  lastRefillAt: number;
  expiresAt: number;
}

type StoreEntry = SlidingWindowEntry | TokenBucketEntry;

/**
 * 进程内有界限流存储（零依赖）：
 * - 支持平滑滑动窗口计数器（`sliding-window`）与令牌桶（`token-bucket`）双算法；
 * - 具备 `maxKeys` 有界 LRU 淘汰与过期清理，防止异常高基数 Key 导致内存泄漏。
 */
export class MemoryRateLimitStore implements RateLimitStore {
  readonly name = "memory";

  readonly #maxKeys: number;
  readonly #clock: ResilienceClock;
  readonly #entries = new Map<string, StoreEntry>();
  #closed = false;

  constructor(options: MemoryRateLimitStoreOptions = {}) {
    assertObject(options, "MemoryRateLimitStore options must be an object.");
    if (options.maxKeys === undefined) {
      this.#maxKeys = 10_000;
    } else if (options.maxKeys === Infinity) {
      this.#maxKeys = Infinity;
    } else {
      this.#maxKeys = assertPositiveInteger(options.maxKeys, "maxKeys");
    }
    this.#clock = options.clock ?? systemResilienceClock;
  }

  /** 当前活跃限流键数量（用于监控与测试）。 */
  get size(): number {
    return this.#entries.size;
  }

  async consume(input: RateLimitConsumeInput): Promise<RateLimitDecision> {
    this.#assertOpen();
    const limit = assertPositiveFinite(input.limit, "limit");
    const window = assertPositiveFinite(input.window, "window");
    const cost = assertPositiveFinite(input.cost, "cost");
    const now = this.#clock.now();

    if (input.algorithm === "token-bucket") {
      return this.#consumeTokenBucket(input.key, limit, window, cost, input.refillPerSecond, now);
    }
    return this.#consumeSlidingWindow(input.key, limit, window, cost, now);
  }

  async reset(key: string): Promise<void> {
    this.#assertOpen();
    this.#entries.delete(key);
  }

  /** 清空全部限流状态。 */
  clear(): void {
    this.#entries.clear();
  }

  /** 幂等关闭存储并释放内存表。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#entries.clear();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ResilienceClosedError("MemoryRateLimitStore is closed.");
    }
  }

  #consumeSlidingWindow(
    key: string,
    limit: number,
    window: number,
    cost: number,
    now: number,
  ): RateLimitDecision {
    const windowStart = Math.floor(now / window) * window;
    const elapsed = now - windowStart;
    const existing = this.#entries.get(key);

    let entry: SlidingWindowEntry;
    if (existing && existing.kind === "sliding-window" && existing.expiresAt > now) {
      entry = existing;
      if (entry.windowStart !== windowStart) {
        const diff = windowStart - entry.windowStart;
        if (diff === window) {
          entry.previousCount = entry.currentCount;
          entry.currentCount = 0;
        } else {
          entry.previousCount = 0;
          entry.currentCount = 0;
        }
        entry.windowStart = windowStart;
      }
    } else {
      entry = {
        kind: "sliding-window",
        windowStart,
        previousCount: 0,
        currentCount: 0,
        expiresAt: windowStart + window * 2,
      };
    }

    const weight = Math.max(0, (window - elapsed) / window);
    const estimated = entry.previousCount * weight + entry.currentCount;
    const resetAt = windowStart + window;
    entry.expiresAt = windowStart + window * 2;

    if (estimated + cost <= limit) {
      entry.currentCount += cost;
      this.#touch(key, entry, now);
      const remaining = Math.max(0, Math.floor(limit - (estimated + cost)));
      return Object.freeze({
        allowed: true,
        limit,
        remaining,
        resetAt,
        retryAfter: 0,
      });
    }

    this.#touch(key, entry, now);
    const deficit = estimated + cost - limit;
    let retryAfter: number;
    if (entry.previousCount > 0 && entry.currentCount + cost <= limit) {
      retryAfter = Math.ceil((deficit / entry.previousCount) * window);
    } else {
      retryAfter = Math.ceil(window - elapsed);
    }
    retryAfter = Math.max(1, Math.min(Math.ceil(window), retryAfter));

    return Object.freeze({
      allowed: false,
      limit,
      remaining: 0,
      resetAt,
      retryAfter,
    });
  }

  #consumeTokenBucket(
    key: string,
    capacity: number,
    window: number,
    cost: number,
    refillPerSecond: number | undefined,
    now: number,
  ): RateLimitDecision {
    const ratePerSecond =
      refillPerSecond === undefined
        ? capacity / (window / 1000)
        : assertPositiveFinite(refillPerSecond, "refillPerSecond");
    const tokensPerMs = ratePerSecond / 1000;
    const fullRefill = Math.ceil(capacity / tokensPerMs);
    const existing = this.#entries.get(key);

    let entry: TokenBucketEntry;
    if (existing && existing.kind === "token-bucket" && existing.expiresAt > now) {
      entry = existing;
      const elapsed = Math.max(0, now - entry.lastRefillAt);
      if (elapsed > 0) {
        entry.tokens = Math.min(capacity, entry.tokens + elapsed * tokensPerMs);
        entry.lastRefillAt = now;
      }
    } else {
      entry = {
        kind: "token-bucket",
        tokens: capacity,
        lastRefillAt: now,
        expiresAt: now + fullRefill + window,
      };
    }

    entry.expiresAt = now + fullRefill + window;

    if (entry.tokens >= cost) {
      entry.tokens -= cost;
      this.#touch(key, entry, now);
      const remaining = Math.max(0, Math.floor(entry.tokens));
      const msToFull = Math.ceil((capacity - entry.tokens) / tokensPerMs);
      return Object.freeze({
        allowed: true,
        limit: capacity,
        remaining,
        resetAt: now + msToFull,
        retryAfter: 0,
      });
    }

    this.#touch(key, entry, now);
    const retryAfter = Math.max(1, Math.ceil((cost - entry.tokens) / tokensPerMs));
    const msToFull = Math.ceil((capacity - entry.tokens) / tokensPerMs);
    return Object.freeze({
      allowed: false,
      limit: capacity,
      remaining: Math.max(0, Math.floor(entry.tokens)),
      resetAt: now + msToFull,
      retryAfter,
    });
  }

  #touch(key: string, entry: StoreEntry, now: number): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
      this.#entries.set(key, entry);
      return;
    }
    if (this.#entries.size >= this.#maxKeys) {
      this.#evict(now);
    }
    this.#entries.set(key, entry);
  }

  #evict(now: number): void {
    // 有界探测最多 8 条最旧条目清理过期键，确保高基数多 IP 洪峰下仍保持均摊 O(1) 淘汰。
    const MAX_EVICT_PROBES = 8;
    let probes = 0;
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) {
        this.#entries.delete(key);
        if (this.#entries.size < this.#maxKeys) return;
      }
      probes += 1;
      if (probes >= MAX_EVICT_PROBES) break;
    }
    // 仍超限时淘汰最久未访问键（Map 迭代顺序即插入顺序）
    if (this.#entries.size >= this.#maxKeys) {
      const oldest = this.#entries.keys().next();
      if (!oldest.done) {
        this.#entries.delete(oldest.value);
      }
    }
  }
}
