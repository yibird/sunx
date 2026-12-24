import type {
  StorageCopyOptions,
  StorageData,
  StorageDriver,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectMetadata,
  StoragePresignOptions,
  StoragePutOptions,
  StorageReadResult,
} from "../contracts.ts";
import {
  assertValidRange,
  bytesToStream,
  computeEtag,
  freezeMetadata,
  toUint8Array,
} from "../data.ts";
import {
  StorageCapabilityError,
  StorageConfigurationError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "../errors.ts";
import {
  DEFAULT_MAX_KEY_LENGTH,
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
} from "../key.ts";
import {
  compareStorageKeys,
  decodeStorageCursor,
  encodeStorageCursor,
  normalizeListParams,
  paginateStorageList,
} from "../list.ts";
import { isFunc, isString } from "@sunxjs/core/internal";

/** `MemoryStorageDriver` 配置选项。 */
export interface MemoryStorageDriverOptions {
  /** 驱动标识名，默认 `"memory"`。 */
  readonly name?: string;
  /** 对象键与前缀的最大 UTF-8 字节长度，默认 `1024`。 */
  readonly maxKeyLength?: number;
  /** 内存总字节容量上限；超出时抛出 `StorageSizeLimitError`。 */
  readonly maxBytes?: number;
  /** 内存最大对象数量上限；超出时抛出 `StorageSizeLimitError`。 */
  readonly maxObjects?: number;
  /** 可选自定义预签名 URL 回调；未配置时 `presign()` 诚实抛出 `StorageCapabilityError`。 */
  readonly presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
}

interface StoredEntry {
  readonly bytes: Uint8Array;
  readonly metadata: StorageObjectMetadata;
}

function assertPositiveIntegerOption(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0) {
    throw new StorageConfigurationError(`${name} must be a positive integer.`);
  }
  return value;
}

/**
 * 零 I/O 内存存储驱动：基于 `Map` 存储字节切片与元数据，支持容量/数量上限、Range 读取、分页列举与可选预签名回调。
 * 适合单元测试、本地开发与短生命周期临时对象存储。
 */
export class MemoryStorageDriver implements StorageDriver {
  readonly name: string;
  readonly #maxKeyLength: number;
  readonly #maxBytes: number | undefined;
  readonly #maxObjects: number | undefined;
  readonly #presign:
    ((key: string, options?: StoragePresignOptions) => string | Promise<string>) | undefined;
  readonly #entries = new Map<string, StoredEntry>();
  #sortedKeys: string[] = [];
  #keysDirty = false;
  #usedBytes = 0;

  constructor(options: MemoryStorageDriverOptions = {}) {
    if (
      options.name !== undefined &&
      (!isString(options.name) || options.name.trim().length === 0)
    ) {
      throw new StorageConfigurationError("MemoryStorageDriver name must be a non-empty string.");
    }
    if (options.presign !== undefined && !isFunc(options.presign)) {
      throw new StorageConfigurationError("MemoryStorageDriver presign must be a function.");
    }
    this.name = options.name?.trim() || "memory";
    this.#maxKeyLength =
      assertPositiveIntegerOption(options.maxKeyLength, "maxKeyLength") ?? DEFAULT_MAX_KEY_LENGTH;
    this.#maxBytes = assertPositiveIntegerOption(options.maxBytes, "maxBytes");
    this.#maxObjects = assertPositiveIntegerOption(options.maxObjects, "maxObjects");
    this.#presign = options.presign;
  }

  /** 当前存储的对象数量（与 `objectCount` 相同）。 */
  get size(): number {
    return this.#entries.size;
  }

  /** 当前存储的对象数量。 */
  get objectCount(): number {
    return this.#entries.size;
  }

  /** 当前占用的总字节数。 */
  get usedBytes(): number {
    return this.#usedBytes;
  }

  /** 清空内存中的所有对象并归零容量计数。 */
  clear(): void {
    this.#entries.clear();
    this.#sortedKeys = [];
    this.#keysDirty = false;
    this.#usedBytes = 0;
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    const existing = this.#entries.get(normalizedKey);

    // 新增对象前先校验对象数量上限，避免先读完整体流才报错。
    if (
      existing === undefined &&
      this.#maxObjects !== undefined &&
      this.#entries.size >= this.#maxObjects
    ) {
      throw new StorageSizeLimitError(this.#maxObjects, this.#entries.size + 1);
    }

    const baseUsed = this.#usedBytes - (existing?.bytes.byteLength ?? 0);
    const availableBytes =
      this.#maxBytes === undefined ? undefined : Math.max(0, this.#maxBytes - baseUsed);

    let bytes: Uint8Array;
    try {
      bytes = await toUint8Array(data, availableBytes);
    } catch (error) {
      if (error instanceof StorageSizeLimitError && this.#maxBytes !== undefined) {
        const actualTotal =
          error.actualBytes === undefined ? undefined : baseUsed + error.actualBytes;
        throw new StorageSizeLimitError(this.#maxBytes, actualTotal, { cause: error });
      }
      throw error;
    }

    // 异步读取流期间可能发生并发写入，提交前基于最新容量再次校验。
    const latestExisting = this.#entries.get(normalizedKey);
    if (
      latestExisting === undefined &&
      this.#maxObjects !== undefined &&
      this.#entries.size >= this.#maxObjects
    ) {
      throw new StorageSizeLimitError(this.#maxObjects, this.#entries.size + 1);
    }
    const latestBaseUsed = this.#usedBytes - (latestExisting?.bytes.byteLength ?? 0);
    const nextUsedBytes = latestBaseUsed + bytes.byteLength;
    if (this.#maxBytes !== undefined && nextUsedBytes > this.#maxBytes) {
      throw new StorageSizeLimitError(this.#maxBytes, nextUsedBytes);
    }

    const metadata = freezeMetadata({
      key: normalizedKey,
      size: bytes.byteLength,
      contentType: options?.contentType ?? inferContentType(normalizedKey),
      etag: computeEtag(bytes),
      lastModified: new Date(),
      ...(options?.customMetadata === undefined ? {} : { customMetadata: options.customMetadata }),
    });

    this.#entries.set(normalizedKey, { bytes, metadata });
    if (latestExisting === undefined) this.#keysDirty = true;
    this.#usedBytes = nextUsedBytes;
    return metadata;
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    assertValidRange(options?.range);

    const entry = this.#entries.get(normalizedKey);
    if (!entry) return undefined;

    const slice =
      options?.range === undefined
        ? entry.bytes
        : entry.bytes.subarray(options.range.start, options.range.end);

    return Object.freeze({
      body: bytesToStream(slice),
      metadata: entry.metadata,
    });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    return this.#entries.get(normalizedKey)?.metadata;
  }

  async exists(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    return this.#entries.has(normalizedKey);
  }

  async delete(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    const existing = this.#entries.get(normalizedKey);
    if (!existing) return false;
    this.#entries.delete(normalizedKey);
    this.#keysDirty = true;
    this.#usedBytes -= existing.bytes.byteLength;
    return true;
  }

  async deleteMany(keys: readonly string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (await this.delete(key)) deleted++;
    }
    return deleted;
  }

  async copy(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedSource = normalizeStorageKey(sourceKey, { maxKeyLength: this.#maxKeyLength });
    const normalizedDest = normalizeStorageKey(destinationKey, {
      maxKeyLength: this.#maxKeyLength,
    });
    const source = this.#entries.get(normalizedSource);
    if (!source) {
      throw new StorageNotFoundError(normalizedSource);
    }

    const existingDest = this.#entries.get(normalizedDest);
    if (
      existingDest === undefined &&
      this.#maxObjects !== undefined &&
      this.#entries.size >= this.#maxObjects
    ) {
      throw new StorageSizeLimitError(this.#maxObjects, this.#entries.size + 1);
    }

    const nextUsedBytes =
      this.#usedBytes - (existingDest?.bytes.byteLength ?? 0) + source.bytes.byteLength;
    if (this.#maxBytes !== undefined && nextUsedBytes > this.#maxBytes) {
      throw new StorageSizeLimitError(this.#maxBytes, nextUsedBytes);
    }

    const copiedBytes = source.bytes.slice();
    const metadata = freezeMetadata({
      key: normalizedDest,
      size: copiedBytes.byteLength,
      contentType:
        options?.contentType ?? source.metadata.contentType ?? inferContentType(normalizedDest),
      etag: source.metadata.etag,
      lastModified: new Date(),
      ...(options?.customMetadata !== undefined
        ? { customMetadata: options.customMetadata }
        : source.metadata.customMetadata !== undefined
          ? { customMetadata: source.metadata.customMetadata }
          : {}),
    });

    this.#entries.set(normalizedDest, { bytes: copiedBytes, metadata });
    if (existingDest === undefined) this.#keysDirty = true;
    this.#usedBytes = nextUsedBytes;
    return metadata;
  }

  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const normalizedPrefix =
      options?.prefix === undefined
        ? ""
        : normalizeStoragePrefix(options.prefix, {
            maxKeyLength: this.#maxKeyLength,
            preserveTrailingSlash: true,
          });
    const { prefix, delimiter, limit, cursor } = normalizeListParams({
      ...options,
      prefix: normalizedPrefix,
    });

    if (delimiter.length > 1) {
      const entries = this.#entries.values();
      return paginateStorageList(
        (function* () {
          for (const entry of entries) {
            yield entry.metadata;
          }
        })(),
        { ...options, prefix: normalizedPrefix },
      );
    }

    const sortedKeys = this.#getSortedKeys();
    const after = cursor === undefined ? undefined : decodeStorageCursor(cursor);
    const startKey =
      after !== undefined && after > prefix ? after : prefix.length > 0 ? prefix : undefined;
    let index = startKey === undefined ? 0 : this.#lowerBound(sortedKeys, startKey);

    const objects: StorageObjectMetadata[] = [];
    const prefixes: string[] = [];
    let count = 0;
    let lastSortKey: string | undefined;
    let lastPrefix: string | undefined;
    let truncated = false;

    for (; index < sortedKeys.length; index++) {
      const key = sortedKeys[index]!;
      if (prefix.length > 0 && !key.startsWith(prefix)) break;

      if (delimiter.length === 1) {
        const rest = key.slice(prefix.length);
        const delimiterIndex = rest.indexOf(delimiter);
        if (delimiterIndex !== -1) {
          const commonPrefix = prefix + rest.slice(0, delimiterIndex + 1);
          if (lastPrefix === commonPrefix) continue;
          lastPrefix = commonPrefix;
          if (after !== undefined && commonPrefix <= after) continue;
          if (count >= limit) {
            truncated = true;
            break;
          }
          prefixes.push(commonPrefix);
          count++;
          lastSortKey = commonPrefix;
          continue;
        }
      }

      if (after !== undefined && key <= after) continue;
      if (count >= limit) {
        truncated = true;
        break;
      }
      const entry = this.#entries.get(key);
      if (!entry) continue;
      objects.push(freezeMetadata(entry.metadata));
      count++;
      lastSortKey = key;
    }

    const nextCursor =
      truncated && lastSortKey !== undefined ? encodeStorageCursor(lastSortKey) : undefined;

    return Object.freeze({
      objects: Object.freeze(objects),
      prefixes: Object.freeze(prefixes),
      ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
      truncated,
    });
  }

  presign(key: string, options?: StoragePresignOptions): string | Promise<string> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    if (!this.#presign) {
      throw new StorageCapabilityError("presign", this.name);
    }
    return this.#presign(normalizedKey, options);
  }

  close(): void {
    this.clear();
  }

  #getSortedKeys(): readonly string[] {
    if (this.#keysDirty) {
      this.#sortedKeys = Array.from(this.#entries.keys()).sort(compareStorageKeys);
      this.#keysDirty = false;
    }
    return this.#sortedKeys;
  }

  #lowerBound(keys: readonly string[], target: string): number {
    let low = 0;
    let high = keys.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareStorageKeys(keys[mid]!, target) < 0) low = mid + 1;
      else high = mid;
    }
    return low;
  }
}
