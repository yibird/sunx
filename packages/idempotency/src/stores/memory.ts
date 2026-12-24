import {
  isArray,
  isArrayBuffer,
  isBoolean,
  isNonNegativeInteger,
  isNumber,
  isPositiveInteger,
  isString,
  isUint8Array,
} from "@sunxjs/core/internal";
import {
  systemIdempotencyClock,
  type AcquireInput,
  type AcquireResult,
  type CompleteInput,
  type IdempotencyClock,
  type IdempotencyRecord,
  type IdempotencyStore,
  type SerializedHttpResponse,
} from "../contracts.ts";
import {
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyStoreError,
} from "../errors.ts";
import { attachRawBodyBytes, getRawBodyBytes } from "../fingerprint.ts";

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const RECORD_OVERHEAD_BYTES = 128;

/** `MemoryIdempotencyStore` 配置选项。 */
export interface MemoryIdempotencyStoreOptions {
  /** 最大保留记录条数，防止无界内存增长；默认 `10_000`。 */
  readonly maxEntries?: number;
  /** 最大估算内存占用字节数，默认 `64 MiB`。 */
  readonly maxBytes?: number;
  /** 后台过期清理扫描间隔（毫秒），默认 `60_000`；传 `0` 关闭定时扫描。 */
  readonly sweepInterval?: number;
  /** 可注入时钟，便于确定性 TTL 单元测试。 */
  readonly clock?: IdempotencyClock;
}

interface StoredEntry {
  record: IdempotencyRecord<unknown>;
  rawBodyBytes: Uint8Array | undefined;
  bytes: number;
}

function assertPositiveInt(value: unknown, label: string): number {
  if (!isPositiveInteger(value)) {
    throw new IdempotencyConfigurationError(`${label} must be a positive integer.`);
  }
  return value;
}

function assertNonNegativeInt(value: unknown, label: string): number {
  if (!isNonNegativeInteger(value)) {
    throw new IdempotencyConfigurationError(`${label} must be a non-negative integer.`);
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

function estimateValueBytes(value: unknown, rawBodyBytes: Uint8Array | undefined): number {
  if (value === undefined || value === null) return 0;
  if (rawBodyBytes !== undefined) {
    const resp = value as SerializedHttpResponse;
    let total = rawBodyBytes.byteLength + 64 + (resp.statusText?.length ?? 0) * 2;
    if (isArray(resp.headers)) {
      for (let i = 0; i < resp.headers.length; i++) {
        const pair = resp.headers[i]!;
        total += (pair[0].length + pair[1].length) * 2 + 16;
      }
    }
    return total;
  }
  if (isString(value)) return value.length * 2;
  if (isNumber(value) || isBoolean(value)) return 8;
  if (isUint8Array(value)) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (isArrayBuffer(value)) return value.byteLength;
  try {
    return JSON.stringify(value).length * 2;
  } catch {
    return 256;
  }
}

function estimateRecordBytes(
  key: string,
  lockToken: string,
  fingerprint: string | undefined,
  value: unknown,
  rawBodyBytes: Uint8Array | undefined,
): number {
  return (
    RECORD_OVERHEAD_BYTES +
    key.length * 2 +
    lockToken.length * 2 +
    (fingerprint === undefined ? 0 : fingerprint.length * 2) +
    estimateValueBytes(value, rawBodyBytes)
  );
}

function cloneRawResponse(recordValue: unknown, rawBodyBytes: Uint8Array): SerializedHttpResponse {
  const resp = recordValue as SerializedHttpResponse;
  const copy: SerializedHttpResponse = {
    status: resp.status,
    statusText: resp.statusText,
    headers: resp.headers.map(([k, v]) => [k, v] as const),
    bodyBase64: resp.bodyBase64,
  };
  return Object.freeze(attachRawBodyBytes(copy, new Uint8Array(rawBodyBytes)));
}

function freezeEntry<T>(entry: StoredEntry): IdempotencyRecord<T> {
  const { record, rawBodyBytes } = entry;
  return Object.freeze({
    key: record.key,
    state: record.state,
    lockToken: record.lockToken,
    ...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
    ...(record.value === undefined
      ? {}
      : {
          value:
            rawBodyBytes !== undefined
              ? (cloneRawResponse(record.value, rawBodyBytes) as T)
              : cloneValue(record.value as T),
        }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
  });
}

/**
 * 进程内内存幂等存储：
 * - 零外部依赖，适合单实例服务、本地开发与 0ms 确定性单元测试；
 * - 支持 `maxEntries` + `maxBytes` 双上限、后台 `.unref?.()` 定时过期清理与 `lockToken` 栅栏校验；
 * - HTTP 响应体保留原始 `Uint8Array`（零 Base64 编码开销与双重拷贝）；
 * - 严格保护未过期的在途 `"processing"` 锁：永不淘汰活跃在途锁，容量仅被在途锁占满时显式抛出 `IdempotencyStoreError`。
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly name = "memory";

  readonly #entries = new Map<string, StoredEntry>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #clock: IdempotencyClock;
  #sweepTimer: ReturnType<typeof setInterval> | undefined;
  #usedBytes = 0;
  #closed = false;

  constructor(options: MemoryIdempotencyStoreOptions = {}) {
    if (options === null || typeof options !== "object" || isArray(options)) {
      throw new IdempotencyConfigurationError("MemoryIdempotencyStore options must be an object.");
    }
    this.#maxEntries =
      options.maxEntries === undefined
        ? DEFAULT_MAX_ENTRIES
        : assertPositiveInt(options.maxEntries, "maxEntries");
    this.#maxBytes =
      options.maxBytes === undefined
        ? DEFAULT_MAX_BYTES
        : assertPositiveInt(options.maxBytes, "maxBytes");
    const sweepInterval =
      options.sweepInterval === undefined
        ? DEFAULT_SWEEP_INTERVAL_MS
        : assertNonNegativeInt(options.sweepInterval, "sweepInterval");
    this.#clock = options.clock ?? systemIdempotencyClock;

    if (sweepInterval > 0) {
      this.#sweepTimer = setInterval(() => {
        if (!this.#closed) {
          this.#sweepExpired(this.#clock.now());
        }
      }, sweepInterval);
      this.#sweepTimer.unref?.();
    }
  }

  /** 当前存储中的记录数（包含尚未惰性淘汰的记录）。 */
  get size(): number {
    return this.#entries.size;
  }

  /** 当前估算内存占用字节数。 */
  get usedBytes(): number {
    return this.#usedBytes;
  }

  async acquire<T = unknown>(input: AcquireInput): Promise<AcquireResult<T>> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(input.key, now);
    if (existing !== undefined) {
      // 刷新 LRU 顺序
      this.#entries.delete(input.key);
      this.#entries.set(input.key, existing);
      return { acquired: false, record: freezeEntry<T>(existing) };
    }

    const bytes = estimateRecordBytes(
      input.key,
      input.lockToken,
      input.fingerprint,
      undefined,
      undefined,
    );
    this.#ensureCapacity(now, bytes, "acquire", false);
    const created: IdempotencyRecord<T> = {
      key: input.key,
      state: "processing",
      lockToken: input.lockToken,
      ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
      createdAt: now,
      updatedAt: now,
      expiresAt: now + input.lockTtl,
    };
    const entry: StoredEntry = { record: created, rawBodyBytes: undefined, bytes };
    this.#entries.set(input.key, entry);
    this.#usedBytes += bytes;
    return { acquired: true, record: freezeEntry<T>(entry) };
  }

  async complete<T = unknown>(input: CompleteInput<T>): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(input.key, now);
    if (
      existing === undefined ||
      existing.record.state !== "processing" ||
      existing.record.lockToken !== input.lockToken
    ) {
      return false;
    }

    const incomingRaw = getRawBodyBytes(input.value);
    const rawBodyBytes = incomingRaw !== undefined ? new Uint8Array(incomingRaw) : undefined;
    const storedValue: unknown =
      input.value === undefined
        ? undefined
        : rawBodyBytes !== undefined
          ? cloneRawResponse(input.value, rawBodyBytes)
          : cloneValue(input.value);

    const fingerprint = input.fingerprint ?? existing.record.fingerprint;
    const newBytes = estimateRecordBytes(
      input.key,
      input.lockToken,
      fingerprint,
      storedValue,
      rawBodyBytes,
    );
    const byteDelta = newBytes - existing.bytes;
    if (byteDelta > 0) {
      this.#ensureCapacity(now, byteDelta, "complete", true, input.key);
    }

    const completed: IdempotencyRecord<T> = {
      key: input.key,
      state: "completed",
      lockToken: input.lockToken,
      ...(fingerprint === undefined ? {} : { fingerprint }),
      ...(storedValue === undefined ? {} : { value: storedValue as T }),
      createdAt: existing.record.createdAt,
      updatedAt: now,
      expiresAt: now + input.ttl,
    };
    this.#entries.delete(input.key);
    this.#usedBytes = Math.max(0, this.#usedBytes - existing.bytes);
    const nextEntry: StoredEntry = { record: completed, rawBodyBytes, bytes: newBytes };
    this.#entries.set(input.key, nextEntry);
    this.#usedBytes += newBytes;
    return true;
  }

  async release(key: string, lockToken: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(key, now);
    if (
      existing === undefined ||
      existing.record.state !== "processing" ||
      existing.record.lockToken !== lockToken
    ) {
      return false;
    }
    return this.#deleteEntry(key, existing);
  }

  async extend(key: string, lockToken: string, lockTtl: number): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const existing = this.#readActive(key, now);
    if (
      existing === undefined ||
      existing.record.state !== "processing" ||
      existing.record.lockToken !== lockToken
    ) {
      return false;
    }
    existing.record = {
      ...existing.record,
      updatedAt: now,
      expiresAt: now + lockTtl,
    };
    this.#entries.delete(key);
    this.#entries.set(key, existing);
    return true;
  }

  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined> {
    this.#assertOpen();
    const existing = this.#readActive(key, this.#clock.now());
    return existing === undefined ? undefined : freezeEntry<T>(existing);
  }

  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const existing = this.#readActive(key, this.#clock.now());
    if (existing === undefined) return false;
    return this.#deleteEntry(key, existing);
  }

  /** 清空内存中的所有记录（主要用于测试复位）。 */
  clear(): void {
    this.#entries.clear();
    this.#usedBytes = 0;
  }

  /** 幂等关闭存储并释放内部表与后台清理定时器。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#sweepTimer !== undefined) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    this.#entries.clear();
    this.#usedBytes = 0;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("MemoryIdempotencyStore is closed.");
    }
  }

  #deleteEntry(key: string, entry: StoredEntry): boolean {
    if (this.#entries.delete(key)) {
      this.#usedBytes = Math.max(0, this.#usedBytes - entry.bytes);
      return true;
    }
    return false;
  }

  #readActive(key: string, now: number): StoredEntry | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.record.expiresAt <= now) {
      this.#deleteEntry(key, entry);
      return undefined;
    }
    return entry;
  }

  #sweepExpired(now: number): void {
    for (const [k, entry] of this.#entries) {
      if (entry.record.expiresAt <= now) {
        this.#deleteEntry(k, entry);
      }
    }
  }

  #ensureCapacity(
    now: number,
    neededBytes: number,
    operation: "acquire" | "complete",
    replacingExisting: boolean,
    excludeKey?: string,
  ): void {
    const needsEntrySlot = !replacingExisting && this.#entries.size >= this.#maxEntries;
    const needsByteSpace = this.#usedBytes + neededBytes > this.#maxBytes;
    if (!needsEntrySlot && !needsByteSpace) return;

    // 1. 优先清理所有已过期记录
    this.#sweepExpired(now);

    const hasRoom = (): boolean =>
      (replacingExisting || this.#entries.size < this.#maxEntries) &&
      this.#usedBytes + neededBytes <= this.#maxBytes;

    if (hasRoom()) return;

    // 2. 优先淘汰最早的 completed 记录，严格保护未过期的在途 processing 锁
    for (const [k, entry] of this.#entries) {
      if (k === excludeKey) continue;
      if (entry.record.state === "completed") {
        this.#deleteEntry(k, entry);
        if (hasRoom()) return;
      }
    }

    // 3. 绝不淘汰活跃的未过期 processing 锁；若仍无空间则显式拒绝以防止并发双执行
    throw new IdempotencyStoreError(
      this.name,
      operation,
      `MemoryIdempotencyStore capacity exceeded (entries=${this.#entries.size}/${this.#maxEntries}, bytes=${this.#usedBytes}/${this.#maxBytes}); refusing to evict active processing locks.`,
    );
  }
}
