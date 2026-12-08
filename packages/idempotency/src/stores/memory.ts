import {
  systemIdempotencyClock,
  type AcquireInput,
  type AcquireResult,
  type CompleteInput,
  type IdempotencyClock,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "../contracts.ts";
import { IdempotencyClosedError, IdempotencyConfigurationError } from "../errors.ts";

/** `MemoryIdempotencyStore` 配置选项。 */
export interface MemoryIdempotencyStoreOptions {
  /** 最大保留记录条数，防止无界内存增长；默认 `10_000`。 */
  readonly maxEntries?: number;
  /** 可注入时钟，便于确定性 TTL 单元测试。 */
  readonly clock?: IdempotencyClock;
}

function assertPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new IdempotencyConfigurationError(`${label} must be a positive integer.`);
  }
  return value;
}

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function freezeRecord<T>(record: IdempotencyRecord<T>): IdempotencyRecord<T> {
  return Object.freeze({
    key: record.key,
    state: record.state,
    lockToken: record.lockToken,
    ...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
    ...(record.value === undefined ? {} : { value: cloneValue(record.value) }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
  });
}

/**
 * 进程内内存幂等存储：
 * - 零外部依赖，适合单实例服务、本地开发与 0ms 确定性单元测试；
 * - 支持 TTL 惰性过期清理、有界容量（优先清理已过期与最早完成的记录，保护在途锁）与 `lockToken` 栅栏校验；
 * - 读写均对值进行深拷贝隔离，防止外部修改污染缓存记录。
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly name = "memory";

  readonly #entries = new Map<string, IdempotencyRecord<unknown>>();
  readonly #maxEntries: number;
  readonly #clock: IdempotencyClock;
  #closed = false;

  constructor(options: MemoryIdempotencyStoreOptions = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new IdempotencyConfigurationError("MemoryIdempotencyStore options must be an object.");
    }
    this.#maxEntries =
      options.maxEntries === undefined
        ? 10_000
        : assertPositiveInt(options.maxEntries, "maxEntries");
    this.#clock = options.clock ?? systemIdempotencyClock;
  }

  /** 当前存储中的记录数（包含尚未惰性淘汰的记录）。 */
  get size(): number {
    return this.#entries.size;
  }

  async acquire<T = unknown>(input: AcquireInput): Promise<AcquireResult<T>> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive<T>(input.key, now);
    if (existing !== undefined) {
      // 刷新 LRU 顺序
      this.#entries.delete(input.key);
      this.#entries.set(input.key, existing);
      return { acquired: false, record: freezeRecord(existing) };
    }

    this.#ensureCapacity(now);
    const created: IdempotencyRecord<T> = {
      key: input.key,
      state: "processing",
      lockToken: input.lockToken,
      ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
      createdAt: now,
      updatedAt: now,
      expiresAt: now + input.lockTtlMs,
    };
    this.#entries.set(input.key, created);
    return { acquired: true, record: freezeRecord(created) };
  }

  async complete<T = unknown>(input: CompleteInput<T>): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(input.key, now);
    if (
      existing === undefined ||
      existing.state !== "processing" ||
      existing.lockToken !== input.lockToken
    ) {
      return false;
    }

    const completed: IdempotencyRecord<T> = {
      key: input.key,
      state: "completed",
      lockToken: input.lockToken,
      ...((input.fingerprint ?? existing.fingerprint) === undefined
        ? {}
        : { fingerprint: input.fingerprint ?? existing.fingerprint }),
      ...(input.value === undefined ? {} : { value: cloneValue(input.value) }),
      createdAt: existing.createdAt,
      updatedAt: now,
      expiresAt: now + input.ttlMs,
    };
    this.#entries.delete(input.key);
    this.#entries.set(input.key, completed);
    return true;
  }

  async release(key: string, lockToken: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(key, now);
    if (
      existing === undefined ||
      existing.state !== "processing" ||
      existing.lockToken !== lockToken
    ) {
      return false;
    }
    return this.#entries.delete(key);
  }

  async extend(key: string, lockToken: string, lockTtlMs: number): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(key, now);
    if (
      existing === undefined ||
      existing.state !== "processing" ||
      existing.lockToken !== lockToken
    ) {
      return false;
    }
    const updated: IdempotencyRecord<unknown> = {
      ...existing,
      updatedAt: now,
      expiresAt: now + lockTtlMs,
    };
    this.#entries.delete(key);
    this.#entries.set(key, updated);
    return true;
  }

  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined> {
    this.#assertOpen();
    const existing = this.#readActive<T>(key, this.#clock.now());
    return existing === undefined ? undefined : freezeRecord(existing);
  }

  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const existing = this.#readActive(key, this.#clock.now());
    if (existing === undefined) return false;
    return this.#entries.delete(key);
  }

  /** 清空内存中的所有记录（主要用于测试复位）。 */
  clear(): void {
    this.#entries.clear();
  }

  /** 幂等关闭存储并释放内部表。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#entries.clear();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("MemoryIdempotencyStore is closed.");
    }
  }

  #readActive<T = unknown>(key: string, now: number): IdempotencyRecord<T> | undefined {
    const record = this.#entries.get(key) as IdempotencyRecord<T> | undefined;
    if (record === undefined) return undefined;
    if (record.expiresAt <= now) {
      this.#entries.delete(key);
      return undefined;
    }
    return record;
  }

  #ensureCapacity(now: number): void {
    if (this.#entries.size < this.#maxEntries) return;

    // 1. 优先清理所有已过期记录
    for (const [k, record] of this.#entries) {
      if (record.expiresAt <= now) {
        this.#entries.delete(k);
      }
    }
    if (this.#entries.size < this.#maxEntries) return;

    // 2. 优先淘汰最早的 completed 记录，保护仍在执行中的 processing 锁
    for (const [k, record] of this.#entries) {
      if (record.state === "completed") {
        this.#entries.delete(k);
        if (this.#entries.size < this.#maxEntries) return;
      }
    }

    // 3. 极端情况全部为 processing 时，淘汰最旧条目保证内存有界
    const oldestKey = this.#entries.keys().next().value;
    if (oldestKey !== undefined) {
      this.#entries.delete(oldestKey);
    }
  }
}
