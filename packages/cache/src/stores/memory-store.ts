import type {
  CacheStore,
  CacheStoreSetEntry,
  CacheStoreSetOptions,
  CacheStoreValueWithTtl,
} from "../contracts.ts";
import { CacheConfigurationError, CacheError } from "../errors.ts";
import { assertCacheKey, matchGlob } from "../key.ts";
import { MAX_SWEEP_INTERVAL_MS } from "../validation.ts";

/** 满载写入触发淘汰时单次最多检查的最老条目数，保证稳态写入严格 O(1)。 */
const EVICTION_SWEEP_LIMIT = 64;

/** `MemoryStore` 构造选项。 */
export interface MemoryStoreOptions {
  /** 最大缓存条目数，默认 `10_000`。支持 `Infinity` 关闭容量淘汰并跳过 LRU 搬移；否则达到上限时优先有界清理已过期项，再按 LRU 淘汰存活项。 */
  readonly maxEntries?: number;
  /** 定期后台扫描清理过期项的间隔（毫秒）；`0` 关闭（默认，仅惰性清理），上限为 32 位定时器最大值。 */
  readonly sweepIntervalMs?: number;
  /** 若直接使用对象/数组值，是否在读取时克隆以防止外部篡改内部状态；默认 `true`。不可变原始值（`string`/`number`/`boolean`/`null`）始终零拷贝直传。 */
  readonly cloneOnRead?: boolean;
  /** 测试或自定义场景可注入的单调时钟；默认使用 `performance.now`。 */
  readonly clock?: () => number;
}

interface Entry {
  readonly value: string;
  /** 单调时钟过期时间戳（毫秒）；`undefined` 表示永不过期。 */
  readonly expiresAt: number | undefined;
}

function isImmutablePrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function cloneIfObject(value: string): string {
  if (isImmutablePrimitive(value)) return value;
  return structuredClone(value);
}

/**
 * 进程内缓存存储实现：基于 `Map` 插入顺序实现 O(1) LRU + 单调时钟 TTL。
 * - 读取命中时仅在启用容量淘汰时将条目移动到 `Map` 尾部以刷新最近使用顺序，`get()` / `#live()` 对无 TTL 条目零时钟调用；
 * - 不可变原始值零序列化/零拷贝直传，非原始对象在写入及 `cloneOnRead` 开启的读取时使用 `structuredClone` 隔离；
 * - 维护 `#expirableCount` 追踪带 TTL 条目数：无过期项时满载写入直接 O(1) LRU 淘汰，有过期项时至多扫描最老 64 条有界窗口；
 * - 原生支持批量 `mget` / `mgetWithTtl` / `mset` / `mdel`、单次读值与 TTL 的 `getWithTtl`、双指针 Glob 匹配及显式 `close`。
 */
export class MemoryStore implements CacheStore {
  readonly #entries = new Map<string, Entry>();
  readonly #maxEntries: number;
  readonly #cloneOnRead: boolean;
  readonly #clock: () => number;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** 当前表内带有 TTL（`expiresAt !== undefined`）的条目数；为 0 时满载淘汰完全跳过过期扫描。 */
  #expirableCount = 0;
  #evictions = 0;
  #expirations = 0;
  #closed = false;

  constructor(options: MemoryStoreOptions = {}) {
    const maxEntries = options.maxEntries ?? 10_000;
    if (
      maxEntries !== Number.POSITIVE_INFINITY &&
      (!Number.isInteger(maxEntries) || maxEntries <= 0)
    ) {
      throw new CacheConfigurationError(
        "MemoryStore.maxEntries must be a positive integer or Infinity.",
      );
    }
    const sweepIntervalMs = options.sweepIntervalMs ?? 0;
    if (
      typeof sweepIntervalMs !== "number" ||
      !Number.isFinite(sweepIntervalMs) ||
      sweepIntervalMs < 0 ||
      sweepIntervalMs > MAX_SWEEP_INTERVAL_MS
    ) {
      throw new CacheConfigurationError(
        `MemoryStore.sweepIntervalMs must be a finite number between 0 and ${MAX_SWEEP_INTERVAL_MS}.`,
      );
    }
    if (options.cloneOnRead !== undefined && typeof options.cloneOnRead !== "boolean") {
      throw new CacheConfigurationError("MemoryStore.cloneOnRead must be a boolean.");
    }
    this.#maxEntries = maxEntries;
    this.#cloneOnRead = options.cloneOnRead ?? true;
    this.#clock = options.clock ?? (() => performance.now());
    if (sweepIntervalMs > 0) {
      this.#timer = setInterval(() => this.#sweep(), sweepIntervalMs);
      // 定时器不阻塞进程正常退出。
      this.#timer.unref?.();
    }
  }

  /** 当前 `Map` 中保存的条目数（惰性模式下可能包含尚未被访问或扫描清理的已过期条目）。 */
  get size(): number {
    return this.#entries.size;
  }
  /** 累计因容量满被 LRU 淘汰的存活条目数。 */
  get evictions(): number {
    return this.#evictions;
  }
  /** 累计因 TTL 过期被清理的条目数。 */
  get expirations(): number {
    return this.#expirations;
  }
  /** 当前存储是否已关闭。 */
  get closed(): boolean {
    return this.#closed;
  }

  async get(key: string): Promise<string | undefined> {
    this.#assertOpen();
    const entry = this.#live(key);
    if (!entry) return undefined;
    this.#touch(key, entry);
    return this.#readValue(entry.value);
  }

  /** 单次读取值与剩余 TTL 并按需刷新 LRU；无 TTL 条目零时钟调用，带 TTL 条目仅读取一次时钟。 */
  async getWithTtl(key: string): Promise<CacheStoreValueWithTtl | undefined> {
    this.#assertOpen();
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    let ttl = -1;
    if (entry.expiresAt !== undefined) {
      const now = this.#clock();
      if (entry.expiresAt <= now) {
        this.#entries.delete(key);
        this.#expirableCount--;
        this.#expirations++;
        return undefined;
      }
      ttl = Math.max(1, Math.ceil(entry.expiresAt - now));
    }
    this.#touch(key, entry);
    return { value: this.#readValue(entry.value), ttl };
  }

  /** 原生批量读取；全批次仅在首次遇到带 TTL 条目时惰性读取一次时钟，命中项按需刷新 LRU。 */
  async mget(keys: readonly string[]): Promise<(string | undefined)[]> {
    this.#assertOpen();
    if (keys.length === 0) return [];
    const result = new Array<string | undefined>(keys.length);
    let now: number | undefined;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const entry = this.#entries.get(key);
      if (entry === undefined) continue;
      if (entry.expiresAt !== undefined) {
        now ??= this.#clock();
        if (entry.expiresAt <= now) {
          this.#entries.delete(key);
          this.#expirableCount--;
          this.#expirations++;
          continue;
        }
      }
      this.#touch(key, entry);
      result[i] = this.#readValue(entry.value);
    }
    return result;
  }

  /** 原生批量读取值与剩余 TTL；整批最多读取一次时钟，避免 L1 回填阶段产生 M 次 `getTtl()` 调用。 */
  async mgetWithTtl(keys: readonly string[]): Promise<(CacheStoreValueWithTtl | undefined)[]> {
    this.#assertOpen();
    if (keys.length === 0) return [];
    const result = new Array<CacheStoreValueWithTtl | undefined>(keys.length);
    let now: number | undefined;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const entry = this.#entries.get(key);
      if (entry === undefined) continue;
      let ttl = -1;
      if (entry.expiresAt !== undefined) {
        now ??= this.#clock();
        if (entry.expiresAt <= now) {
          this.#entries.delete(key);
          this.#expirableCount--;
          this.#expirations++;
          continue;
        }
        ttl = Math.max(1, Math.ceil(entry.expiresAt - now));
      }
      this.#touch(key, entry);
      result[i] = { value: this.#readValue(entry.value), ttl };
    }
    return result;
  }

  async set(key: string, value: string, options: CacheStoreSetOptions = { ttl: 0 }): Promise<void> {
    this.#assertOpen();
    assertCacheKey(key, 1_048_576);
    const ttl = options.ttl;
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) {
      throw new CacheConfigurationError("MemoryStore ttl must be a non-negative number.");
    }
    const now = ttl > 0 ? this.#clock() : undefined;
    this.#writeEntry(key, value, ttl, now);
  }

  /** 原生批量写入：先全量校验所有 Key 与 TTL 防止部分写入，整批最多读取一次时钟。 */
  async mset(entries: readonly CacheStoreSetEntry[]): Promise<void> {
    this.#assertOpen();
    if (entries.length === 0) return;
    let needsClock = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      assertCacheKey(entry.key, 1_048_576);
      const ttl = entry.ttl ?? 0;
      if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) {
        throw new CacheConfigurationError("MemoryStore ttl must be a non-negative number.");
      }
      if (ttl > 0) needsClock = true;
    }
    const now = needsClock ? this.#clock() : undefined;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      this.#writeEntry(entry.key, entry.value, entry.ttl ?? 0, now);
    }
  }

  async del(key: string): Promise<boolean> {
    this.#assertOpen();
    const entry = this.#live(key);
    if (entry === undefined) return false;
    this.#entries.delete(key);
    if (entry.expiresAt !== undefined) this.#expirableCount--;
    return true;
  }

  /** 原生批量删除：惰性清理过期条目（不计入返回值），返回实际删除的存活条目数。 */
  async mdel(keys: readonly string[]): Promise<number> {
    this.#assertOpen();
    if (keys.length === 0) return 0;
    let deleted = 0;
    let now: number | undefined;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const entry = this.#entries.get(key);
      if (entry === undefined) continue;
      if (entry.expiresAt !== undefined) {
        now ??= this.#clock();
        if (entry.expiresAt <= now) {
          this.#entries.delete(key);
          this.#expirableCount--;
          this.#expirations++;
          continue;
        }
        this.#expirableCount--;
      }
      this.#entries.delete(key);
      deleted++;
    }
    return deleted;
  }

  async has(key: string): Promise<boolean> {
    this.#assertOpen();
    return this.#live(key) !== undefined;
  }

  async getTtl(key: string): Promise<number> {
    this.#assertOpen();
    const entry = this.#entries.get(key);
    if (entry === undefined) return 0;
    if (entry.expiresAt === undefined) return -1;
    // 单次读取时钟并同时用于存活判断与剩余时间计算，确保已过期 Key 绝不会因时钟跳变返回 1。
    const now = this.#clock();
    if (entry.expiresAt <= now) {
      this.#entries.delete(key);
      this.#expirableCount--;
      this.#expirations++;
      return 0;
    }
    return Math.max(1, Math.ceil(entry.expiresAt - now));
  }

  async delByPattern(pattern: string): Promise<number> {
    this.#assertOpen();
    const now = this.#clock();
    let deleted = 0;
    // ES 规范保证迭代 Map 期间删除当前条目安全，无需拷贝 key 数组，同时复用同一次时钟快照。
    for (const [key, entry] of this.#entries) {
      if (!matchGlob(pattern, key)) continue;
      if (entry.expiresAt !== undefined) {
        this.#expirableCount--;
        if (entry.expiresAt <= now) {
          this.#entries.delete(key);
          this.#expirations++;
          continue;
        }
      }
      this.#entries.delete(key);
      deleted++;
    }
    return deleted;
  }

  async keys(pattern = "*"): Promise<string[]> {
    this.#assertOpen();
    const now = this.#clock();
    const keys: string[] = [];
    for (const [key, entry] of this.#entries) {
      if (!matchGlob(pattern, key)) continue;
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.#entries.delete(key);
        this.#expirableCount--;
        this.#expirations++;
        continue;
      }
      keys.push(key);
    }
    return keys;
  }

  async clear(): Promise<void> {
    this.#assertOpen();
    this.#entries.clear();
    this.#expirableCount = 0;
  }

  /** 幂等关闭存储：停止后台清理定时器并清空内存表。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#entries.clear();
    this.#expirableCount = 0;
  }

  /** 写入单条已校验记录：维护 `#expirableCount`，满载时触发 O(1) 有界淘汰。 */
  #writeEntry(key: string, value: string, ttl: number, now: number | undefined): void {
    const existing = this.#entries.get(key);
    if (existing !== undefined) {
      if (this.#maxEntries !== Number.POSITIVE_INFINITY) {
        this.#entries.delete(key);
      }
      if (existing.expiresAt !== undefined) this.#expirableCount--;
    }
    if (this.#entries.size >= this.#maxEntries) {
      this.#evictForCapacity(now);
    }
    const expiresAt = ttl === 0 ? undefined : (now ?? this.#clock()) + ttl;
    if (expiresAt !== undefined) this.#expirableCount++;
    this.#entries.set(key, { value: cloneIfObject(value), expiresAt });
  }

  /** 仅在存在容量淘汰上限且表内条目超过 1 条时刷新 LRU 位置，避免无意义 delete/set。 */
  #touch(key: string, entry: Entry): void {
    if (this.#maxEntries === Number.POSITIVE_INFINITY || this.#entries.size <= 1) return;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
  }

  #readValue(value: string): string {
    return this.#cloneOnRead ? cloneIfObject(value) : value;
  }

  /** 满载容量回收：仅当存在带 TTL 条目时检查最老的有界窗口（最多 64 条），仍满则淘汰最老 LRU 条目。 */
  #evictForCapacity(now: number | undefined): void {
    if (this.#expirableCount > 0) {
      const current = now ?? this.#clock();
      let scanned = 0;
      for (const [entryKey, entry] of this.#entries) {
        if (entry.expiresAt !== undefined && entry.expiresAt <= current) {
          this.#entries.delete(entryKey);
          this.#expirableCount--;
          this.#expirations++;
          if (this.#entries.size < this.#maxEntries) return;
        }
        if (++scanned >= EVICTION_SWEEP_LIMIT) break;
      }
    }
    const [oldestKey, oldestEntry] = this.#entries.entries().next().value!;
    this.#entries.delete(oldestKey);
    if (oldestEntry.expiresAt !== undefined) this.#expirableCount--;
    this.#evictions++;
  }

  /** 检查单个 Key 是否存在且未过期；先查表再按需惰性读时钟，无 TTL 条目零时钟调用。 */
  #live(key: string, now?: number): Entry | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== undefined) {
      const current = now ?? this.#clock();
      if (entry.expiresAt <= current) {
        this.#entries.delete(key);
        this.#expirableCount--;
        this.#expirations++;
        return undefined;
      }
    }
    return entry;
  }

  /** 后台定时全表扫描并移除所有已过期条目；表内无 TTL 条目时直接 O(1) 返回。 */
  #sweep(now?: number): void {
    if (this.#expirableCount === 0) return;
    const current = now ?? this.#clock();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= current) {
        this.#entries.delete(key);
        this.#expirableCount--;
        this.#expirations++;
      }
    }
  }

  /** 确保当前存储尚未关闭；关闭后的操作属于运行时状态错误，统一抛出 `CacheError`。 */
  #assertOpen(): void {
    if (this.#closed) throw new CacheError("MemoryStore is closed.");
  }
}
