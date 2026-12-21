import {
  createLogger,
  packageLogger,
  type Disposable,
  type LogContext,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type {
  StorageCopyOptions,
  StorageData,
  StorageDriver,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectMetadata,
  StorageObservation,
  StorageObserver,
  StorageOperation,
  StorageOperationOutcome,
  StoragePresignMethod,
  StoragePresignOptions,
  StoragePutOptions,
  StorageReadResult,
} from "./contracts.ts";
import {
  assertValidRange,
  enforceMaxObjectSize,
  isMetadataFrozen,
  streamToBytes,
  streamToJson,
  streamToText,
} from "./data.ts";
import { MemoryStorageDriver } from "./drivers/memory.ts";
import {
  StorageCapabilityError,
  StorageClosedError,
  StorageConfigurationError,
  StorageDriverError,
  StorageError,
  StorageKeyError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "./errors.ts";
import {
  assertStorageByteLength,
  DEFAULT_MAX_KEY_LENGTH,
  normalizeStorageKey,
  normalizeStoragePrefix,
  type NormalizeStorageKeyOptions,
  type NormalizeStoragePrefixOptions,
} from "./key.ts";
import { normalizeListParams } from "./list.ts";

const DEFAULT_PRESIGN_EXPIRES_IN_SECONDS = 900;
const DELETE_MANY_CONCURRENCY = 16;
const VALID_PRESIGN_METHODS = new Set<StoragePresignMethod>(["GET", "PUT", "HEAD", "DELETE"]);

/** `Storage` 门面配置选项。 */
export interface StorageOptions {
  /** 底层存储驱动；未提供时自动创建并拥有一个 `MemoryStorageDriver`。 */
  readonly driver?: StorageDriver;
  /** 可选命名空间前缀（如 `"app"` 或 `"tenants/acme"`）；所有读写与列举均自动隔离在此前缀下。 */
  readonly prefix?: string;
  /** 逻辑 Key 与物理 Key 的最大 UTF-8 字节长度，默认 `1024`。 */
  readonly maxKeyLength?: number;
  /** 单次写入/复制的最大字节数限制；超出时抛出 `StorageSizeLimitError`。 */
  readonly maxObjectSize?: number;
  /** 是否允许对象 Key 带单个前导 `/` 并自动剥离，默认 `true`。 */
  readonly allowLeadingSlash?: boolean;
  /** `presign()` 默认过期秒数，默认 `900`（15 分钟）。 */
  readonly defaultPresignExpiresInSeconds?: number;
  /** 是否由 `Storage.close()` 接管底层驱动的关闭生命周期；默认仅接管内部自动创建的驱动。 */
  readonly ownsDriver?: boolean;
  /** 公共 API 操作观测钩子；同步异常与异步拒绝均会被隔离。 */
  readonly observer?: StorageObserver;
  /** 多个公共 API 操作观测钩子（与 `observer` 合并按顺序触发，彼此错误隔离）。 */
  readonly observers?: readonly StorageObserver[];
  /** Core Logger；未提供时使用静默 Logger。 */
  readonly logger?: Logger;
}

/** `StorageManager` 多磁盘配置选项；`default` 自动受限于已声明的磁盘名。 */
export interface StorageManagerOptions<Disks extends string = string> {
  /** 默认磁盘名称；仅配置单个磁盘或存在 `"default"` 磁盘时可省略。 */
  readonly default?: NoInfer<Disks>;
  /** 命名磁盘配置表，每项可为 `StorageOptions` 或已构造的 `Storage` 实例。 */
  readonly disks: Readonly<Record<Disks, StorageOptions | Storage>>;
  /** 全局默认观测器（未显式配置观测器的磁盘自动继承）。 */
  readonly observer?: StorageObserver;
  /** 全局默认多观测器列表（与 `observer` 合并，未显式配置观测器的磁盘自动继承）。 */
  readonly observers?: readonly StorageObserver[];
  /** 全局默认 Logger（未显式配置 Logger 的磁盘自动继承）。 */
  readonly logger?: Logger;
}

interface SharedLifecycleState {
  closed: boolean;
}

interface ResolvedKey {
  readonly logicalKey: string;
  readonly physicalKey: string;
}

interface InternalStorageConfig {
  readonly driver: StorageDriver;
  readonly ownsDriver: boolean;
  readonly prefix: string;
  readonly maxKeyLength: number;
  readonly maxObjectSize: number | undefined;
  readonly allowLeadingSlash: boolean;
  readonly defaultPresignExpiresInSeconds: number;
  readonly observers: readonly StorageObserver[];
  readonly logger: Logger;
  readonly lifecycle: SharedLifecycleState;
  readonly isScopedView: boolean;
}

function assertPositiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new StorageConfigurationError(`${name} must be a positive integer.`);
  }
  return resolved;
}

function assertDriver(driver: StorageDriver): void {
  if (typeof driver !== "object" || driver === null) {
    throw new StorageConfigurationError(
      "Storage driver must be an object implementing StorageDriver.",
    );
  }
  if (typeof driver.name !== "string" || driver.name.trim().length === 0) {
    throw new StorageConfigurationError("Storage driver must expose a non-empty string name.");
  }
  const methods = ["put", "get", "stat", "exists", "delete", "list"] as const;
  for (const method of methods) {
    if (typeof (driver as unknown as Record<string, unknown>)[method] !== "function") {
      throw new StorageConfigurationError(
        `Storage driver "${driver.name}" must implement ${method}().`,
      );
    }
  }
}

function assertValidObserver(observer: unknown, label: string): StorageObserver {
  if (typeof observer !== "object" || observer === null) {
    throw new StorageConfigurationError(`${label} must be an object.`);
  }
  const candidate = observer as StorageObserver;
  if (candidate.onOperation !== undefined && typeof candidate.onOperation !== "function") {
    throw new StorageConfigurationError(`${label}.onOperation must be a function.`);
  }
  return candidate;
}

/** 校验并合并单观测器 `observer` 与多观测器 `observers`，仅保留实现了 `onOperation` 的活跃项。 */
function normalizeObservers(
  observer: StorageObserver | undefined,
  observers: readonly StorageObserver[] | undefined,
): readonly StorageObserver[] {
  const active: StorageObserver[] = [];
  if (observer !== undefined) {
    const validated = assertValidObserver(observer, "Storage observer");
    if (typeof validated.onOperation === "function") {
      active.push(validated);
    }
  }
  if (observers !== undefined) {
    if (!Array.isArray(observers)) {
      throw new StorageConfigurationError("Storage observers must be an array.");
    }
    for (let i = 0; i < observers.length; i++) {
      const validated = assertValidObserver(observers[i], `Storage observers[${i}]`);
      if (typeof validated.onOperation === "function") {
        active.push(validated);
      }
    }
  }
  return Object.freeze(active);
}

function normalizeStorageConfig(
  options: StorageOptions,
  preScopedLogger?: Logger,
  preNormalizedObservers?: readonly StorageObserver[],
): InternalStorageConfig {
  if (typeof options !== "object" || options === null) {
    throw new StorageConfigurationError("Storage options must be an object.");
  }

  const maxKeyLength = assertPositiveInteger(
    options.maxKeyLength,
    DEFAULT_MAX_KEY_LENGTH,
    "maxKeyLength",
  );
  const allowLeadingSlash = options.allowLeadingSlash ?? true;
  if (typeof allowLeadingSlash !== "boolean") {
    throw new StorageConfigurationError("allowLeadingSlash must be a boolean.");
  }

  let maxObjectSize: number | undefined;
  if (options.maxObjectSize !== undefined) {
    maxObjectSize = assertPositiveInteger(options.maxObjectSize, 1, "maxObjectSize");
  }

  const defaultPresignExpiresInSeconds = assertPositiveInteger(
    options.defaultPresignExpiresInSeconds,
    DEFAULT_PRESIGN_EXPIRES_IN_SECONDS,
    "defaultPresignExpiresInSeconds",
  );

  let prefix: string;
  try {
    prefix = normalizeStoragePrefix(options.prefix, { maxKeyLength, allowLeadingSlash });
  } catch (cause) {
    throw new StorageConfigurationError("Invalid storage prefix.", { cause });
  }

  let driver: StorageDriver;
  let ownsDriver: boolean;
  if (options.driver === undefined) {
    driver = new MemoryStorageDriver({ maxKeyLength });
    ownsDriver = options.ownsDriver ?? true;
  } else {
    assertDriver(options.driver);
    driver = options.driver;
    ownsDriver = options.ownsDriver ?? false;
  }

  const observers =
    preNormalizedObservers ?? normalizeObservers(options.observer, options.observers);
  const logger =
    preScopedLogger !== undefined
      ? preScopedLogger
      : packageLogger(options.logger ?? createLogger({ level: "silent" }), "storage");

  return {
    driver,
    ownsDriver,
    prefix,
    maxKeyLength,
    maxObjectSize,
    allowLeadingSlash,
    defaultPresignExpiresInSeconds,
    observers,
    logger,
    lifecycle: { closed: false },
    isScopedView: false,
  };
}

function hasCopyMetadataOverride(options: StorageCopyOptions | undefined): boolean {
  if (!options) return false;
  return (
    options.contentType !== undefined ||
    options.contentDisposition !== undefined ||
    options.contentEncoding !== undefined ||
    options.acl !== undefined ||
    options.customMetadata !== undefined
  );
}

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/**
 * 统一对象/文件存储门面：负责 Key 安全校验、前缀隔离、体积限制、错误包装、旁路观测与生命周期释放。
 * 请通过 `createStorage()`、`StorageManager` 或 `StorageModule` 创建。
 */
export class Storage
  implements OnApplicationShutdown, OnModuleDestroy, Disposable, AsyncDisposable
{
  readonly #driver: StorageDriver;
  readonly #ownsDriver: boolean;
  readonly #prefix: string;
  readonly #prefixWithSlash: string;
  readonly #maxKeyLength: number;
  readonly #maxObjectSize: number | undefined;
  readonly #allowLeadingSlash: boolean;
  readonly #keyOptions: NormalizeStorageKeyOptions;
  readonly #listPrefixOptions: NormalizeStoragePrefixOptions;
  readonly #defaultPresignExpiresInSeconds: number;
  readonly #observers: StorageObserver[];
  #telemetrySources: Set<unknown> | undefined;
  readonly #logger: Logger;
  readonly #lifecycle: SharedLifecycleState;
  readonly #isScopedView: boolean;
  #viewClosed = false;
  #closing: Promise<void> | undefined;

  /** @internal 请使用 `createStorage()` 或 `StorageModule`；构造参数不属于稳定公共契约。 */
  constructor(config: InternalStorageConfig) {
    this.#driver = config.driver;
    this.#ownsDriver = config.ownsDriver;
    this.#prefix = config.prefix;
    this.#prefixWithSlash = config.prefix === "" ? "" : `${config.prefix}/`;
    this.#maxKeyLength = config.maxKeyLength;
    this.#maxObjectSize = config.maxObjectSize;
    this.#allowLeadingSlash = config.allowLeadingSlash;
    this.#keyOptions = Object.freeze({
      maxKeyLength: config.maxKeyLength,
      allowLeadingSlash: config.allowLeadingSlash,
    });
    this.#listPrefixOptions = Object.freeze({
      maxKeyLength: config.maxKeyLength,
      allowLeadingSlash: config.allowLeadingSlash,
      preserveTrailingSlash: true,
    });
    this.#defaultPresignExpiresInSeconds = config.defaultPresignExpiresInSeconds;
    // 子视图直接共享父实例的观测器数组引用，独立磁盘各自拥有独立副本。
    this.#observers = config.isScopedView
      ? (config.observers as StorageObserver[])
      : [...config.observers];
    this.#logger = config.logger;
    this.#lifecycle = config.lifecycle;
    this.#isScopedView = config.isScopedView;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `StorageObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: StorageObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onOperation !== "function"
    ) {
      throw new StorageConfigurationError("Storage observer must implement onOperation().");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#observers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }

  /** 底层驱动名称。 */
  get driverName(): string {
    return this.#driver.name;
  }

  /** 当前实例绑定的命名空间前缀（无前缀时为 `""`）。 */
  get prefix(): string {
    return this.#prefix;
  }

  /** 当前实例（或其父级 Storage）是否已关闭。 */
  get closed(): boolean {
    return this.#viewClosed || this.#lifecycle.closed;
  }

  /** 写入或覆盖对象，返回冻结的逻辑元数据。 */
  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    return this.#observed(
      "put",
      async () => {
        this.#assertOpen();
        const { logicalKey, physicalKey } = this.#resolveKey(key);
        const guardedData = enforceMaxObjectSize(data, this.#maxObjectSize);
        try {
          const metadata = await this.#driver.put(physicalKey, guardedData, options);
          return this.#toLogicalMetadata(metadata, logicalKey);
        } catch (error) {
          throw this.#wrapDriverError("put", error);
        }
      },
      (metadata) => ({ outcome: "success", bytes: metadata.size }),
    );
  }

  /** 将值序列化为 JSON UTF-8 写入对象（默认 `contentType: "application/json; charset=utf-8"`）。 */
  async putJson(
    key: string,
    value: unknown,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    if (value === undefined) {
      throw new StorageConfigurationError("Storage putJson value cannot be undefined.");
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch (cause) {
      throw new StorageError(`Failed to serialize JSON for storage object "${key}".`, { cause });
    }
    if (serialized === undefined) {
      throw new StorageConfigurationError("Storage putJson value must be JSON-serializable.");
    }
    return this.put(key, serialized, {
      contentType: "application/json; charset=utf-8",
      ...options,
    });
  }

  /** 读取对象流与元数据；对象不存在时返回 `undefined`。 */
  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    return this.#observed(
      "get",
      () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        return this.#getResolved(this.#resolveKey(key), options);
      },
      (result) =>
        result === undefined
          ? { outcome: "miss" }
          : { outcome: "success", bytes: result.metadata.size },
    );
  }

  /** 读取对象流与元数据；对象不存在时抛出 `StorageNotFoundError`。 */
  async getOrThrow(key: string, options?: StorageGetOptions): Promise<StorageReadResult> {
    return this.#observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const resolved = this.#resolveKey(key);
        const result = await this.#getResolved(resolved, options);
        if (result === undefined) {
          throw new StorageNotFoundError(resolved.logicalKey);
        }
        return result;
      },
      (result) => ({ outcome: "success", bytes: result.metadata.size }),
    );
  }

  /** 便捷读取完整字节数组；不存在时返回 `undefined`。 */
  async getBytes(key: string, options?: StorageGetOptions): Promise<Uint8Array | undefined> {
    return this.#observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const result = await this.#getResolved(this.#resolveKey(key), options);
        if (result === undefined) return undefined;
        try {
          return await streamToBytes(result.body);
        } catch (error) {
          throw this.#wrapDriverError("get", error);
        }
      },
      (bytes) =>
        bytes === undefined ? { outcome: "miss" } : { outcome: "success", bytes: bytes.byteLength },
    );
  }

  /** 便捷读取 UTF-8 文本；不存在时返回 `undefined`。 */
  async getText(key: string, options?: StorageGetOptions): Promise<string | undefined> {
    return this.#observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const result = await this.#getResolved(this.#resolveKey(key), options);
        if (result === undefined) return undefined;
        try {
          return await streamToText(result.body);
        } catch (error) {
          throw this.#wrapDriverError("get", error);
        }
      },
      (text) =>
        text === undefined
          ? { outcome: "miss" }
          : { outcome: "success", bytes: Buffer.byteLength(text, "utf8") },
    );
  }

  /** 便捷读取并解析 JSON；不存在时返回 `undefined`，JSON 格式非法时抛出 `StorageError`。 */
  async getJson<T = unknown>(key: string, options?: StorageGetOptions): Promise<T | undefined> {
    return this.#observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const resolved = this.#resolveKey(key);
        const result = await this.#getResolved(resolved, options);
        if (result === undefined) return undefined;
        try {
          return await streamToJson<T>(result.body);
        } catch (cause) {
          if (cause instanceof SyntaxError) {
            throw new StorageError(
              `Failed to parse JSON for storage object "${resolved.logicalKey}".`,
              { cause },
            );
          }
          throw this.#wrapDriverError("get", cause);
        }
      },
      (value) => (value === undefined ? { outcome: "miss" } : { outcome: "success" }),
    );
  }

  /** 直接获取对象字节流；不存在时返回 `undefined`。 */
  async getStream(
    key: string,
    options?: StorageGetOptions,
  ): Promise<ReadableStream<Uint8Array> | undefined> {
    return this.#observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const result = await this.#getResolved(this.#resolveKey(key), options);
        return result?.body;
      },
      (stream) => (stream === undefined ? { outcome: "miss" } : { outcome: "success" }),
    );
  }

  /** 查询对象元数据；不存在时返回 `undefined`。 */
  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    return this.#observed(
      "stat",
      async () => {
        this.#assertOpen();
        const { logicalKey, physicalKey } = this.#resolveKey(key);
        try {
          const metadata = await this.#driver.stat(physicalKey);
          return metadata === undefined ? undefined : this.#toLogicalMetadata(metadata, logicalKey);
        } catch (error) {
          throw this.#wrapDriverError("stat", error);
        }
      },
      (metadata) =>
        metadata === undefined ? { outcome: "miss" } : { outcome: "success", bytes: metadata.size },
    );
  }

  /** 判断对象是否存在。 */
  async exists(key: string): Promise<boolean> {
    return this.#observed(
      "exists",
      async () => {
        this.#assertOpen();
        const { physicalKey } = this.#resolveKey(key);
        try {
          return await this.#driver.exists(physicalKey);
        } catch (error) {
          throw this.#wrapDriverError("exists", error);
        }
      },
      (exists) => ({ outcome: exists ? "success" : "miss" }),
    );
  }

  /** 删除单个对象；若原本存在且删除成功返回 `true`，否则返回 `false`。 */
  async delete(key: string): Promise<boolean> {
    return this.#observed(
      "delete",
      async () => {
        this.#assertOpen();
        const { physicalKey } = this.#resolveKey(key);
        try {
          return await this.#driver.delete(physicalKey);
        } catch (error) {
          throw this.#wrapDriverError("delete", error);
        }
      },
      (deleted) => ({ outcome: deleted ? "success" : "miss" }),
    );
  }

  /** 批量删除多个对象（自动去重），返回实际删除的对象数量。 */
  async deleteMany(keys: readonly string[]): Promise<number> {
    return this.#observed(
      "deleteMany",
      async () => {
        this.#assertOpen();
        if (!Array.isArray(keys)) {
          throw new StorageConfigurationError("deleteMany keys must be an array of strings.");
        }
        if (keys.length === 0) return 0;

        const uniquePhysicalKeys = Array.from(
          new Set(keys.map((key) => this.#resolveKey(key).physicalKey)),
        );

        try {
          if (typeof this.#driver.deleteMany === "function") {
            return await this.#driver.deleteMany(uniquePhysicalKeys);
          }
          // 驱动未实现原生 deleteMany 时，按有界并发分批删除以降低网络/磁盘往返延迟。
          let deleted = 0;
          for (let i = 0; i < uniquePhysicalKeys.length; i += DELETE_MANY_CONCURRENCY) {
            const batch = uniquePhysicalKeys.slice(i, i + DELETE_MANY_CONCURRENCY);
            const results = await Promise.all(
              batch.map((physicalKey) => this.#driver.delete(physicalKey)),
            );
            for (const removed of results) {
              if (removed) deleted++;
            }
          }
          return deleted;
        } catch (error) {
          throw this.#wrapDriverError("deleteMany", error);
        }
      },
      (count) => ({ outcome: count > 0 ? "success" : "miss" }),
    );
  }

  /** 复制对象到目标 Key（驱动未实现原生 `copy()` 时自动通过流式读取与写入回退）。 */
  async copy(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata> {
    return this.#observed(
      "copy",
      () => {
        this.#assertOpen();
        const source = this.#resolveKey(sourceKey);
        const dest = this.#resolveKey(destinationKey);
        return this.#copyResolved(source, dest, options, "copy");
      },
      (metadata) => ({ outcome: "success", bytes: metadata.size }),
    );
  }

  /** 移动对象：先复制到目标 Key，确认复制成功后才删除源对象；同 Key 移动不会误删自身。 */
  async move(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata> {
    return this.#observed(
      "move",
      async () => {
        this.#assertOpen();
        const source = this.#resolveKey(sourceKey);
        const dest = this.#resolveKey(destinationKey);

        if (source.logicalKey === dest.logicalKey) {
          let existing: StorageObjectMetadata | undefined;
          try {
            existing = await this.#driver.stat(source.physicalKey);
          } catch (error) {
            throw this.#wrapDriverError("move", error);
          }
          if (existing === undefined) {
            throw new StorageNotFoundError(source.logicalKey);
          }
          if (!hasCopyMetadataOverride(options)) {
            return this.#toLogicalMetadata(existing, source.logicalKey);
          }
          return await this.#copyResolved(source, dest, options, "move");
        }

        const copied = await this.#copyResolved(source, dest, options, "move");
        try {
          await this.#driver.delete(source.physicalKey);
        } catch (error) {
          throw this.#wrapDriverError("move", error);
        }
        return copied;
      },
      (metadata) => ({ outcome: "success", bytes: metadata.size }),
    );
  }

  /** 按前缀、分隔符与游标分页列举对象；结果中的 Key 与前缀已自动剥离当前命名空间前缀。 */
  async list(options?: StorageListOptions): Promise<StorageListResult> {
    return this.#observed("list", async () => {
      this.#assertOpen();
      const { delimiter, limit, cursor } = normalizeListParams(options);
      const normalizedListPrefix = normalizeStoragePrefix(options?.prefix, this.#listPrefixOptions);

      let physicalPrefix: string;
      if (this.#prefixWithSlash === "") {
        physicalPrefix = normalizedListPrefix;
      } else {
        physicalPrefix =
          normalizedListPrefix === ""
            ? this.#prefixWithSlash
            : `${this.#prefixWithSlash}${normalizedListPrefix}`;
        assertStorageByteLength(physicalPrefix, this.#maxKeyLength, "prefix");
      }

      let rawResult: StorageListResult;
      try {
        rawResult = await this.#driver.list({
          ...(physicalPrefix.length > 0 ? { prefix: physicalPrefix } : {}),
          ...(delimiter.length > 0 ? { delimiter } : {}),
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        });
      } catch (error) {
        throw this.#wrapDriverError("list", error);
      }

      const boundary = this.#prefixWithSlash;
      const boundaryLength = boundary.length;

      const objects: StorageObjectMetadata[] = [];
      for (const item of rawResult.objects) {
        let logicalKey: string;
        if (boundaryLength === 0) {
          logicalKey = item.key;
        } else {
          if (!item.key.startsWith(boundary)) continue;
          logicalKey = item.key.slice(boundaryLength);
        }
        if (logicalKey.length === 0) continue;
        objects.push(this.#toLogicalMetadata(item, logicalKey));
      }

      const prefixes: string[] = [];
      for (const rawPrefix of rawResult.prefixes) {
        let logicalPrefix: string;
        if (boundaryLength === 0) {
          logicalPrefix = rawPrefix;
        } else {
          if (!rawPrefix.startsWith(boundary)) continue;
          logicalPrefix = rawPrefix.slice(boundaryLength);
        }
        if (logicalPrefix.length === 0) continue;
        prefixes.push(logicalPrefix);
      }

      return Object.freeze({
        objects: Object.freeze(objects),
        prefixes: Object.freeze(prefixes),
        ...(rawResult.cursor === undefined ? {} : { cursor: rawResult.cursor }),
        truncated: Boolean(rawResult.truncated),
      });
    });
  }

  /** 自动按游标分页遍历全部匹配对象元数据，适合批量扫描而不必手写分页循环。 */
  async *listAll(
    options?: Omit<StorageListOptions, "cursor">,
  ): AsyncIterable<StorageObjectMetadata> {
    this.#assertOpen();
    let cursor: string | undefined;
    while (true) {
      const page = await this.list({ ...options, ...(cursor === undefined ? {} : { cursor }) });
      for (const item of page.objects) {
        yield item;
      }
      if (!page.truncated || !page.cursor || page.cursor === cursor) {
        break;
      }
      cursor = page.cursor;
    }
  }

  /** 生成预签名 URL；若底层驱动不支持则诚实抛出 `StorageCapabilityError`。 */
  async presign(key: string, options?: StoragePresignOptions): Promise<string> {
    return this.#observed("presign", async () => {
      this.#assertOpen();
      const { physicalKey } = this.#resolveKey(key);
      if (typeof this.#driver.presign !== "function") {
        throw new StorageCapabilityError("presign", this.#driver.name);
      }

      const method = options?.method ?? "GET";
      if (!VALID_PRESIGN_METHODS.has(method)) {
        throw new StorageConfigurationError(`Unsupported presign method "${String(method)}".`);
      }

      const expiresInSeconds = assertPositiveInteger(
        options?.expiresInSeconds,
        this.#defaultPresignExpiresInSeconds,
        "expiresInSeconds",
      );

      let url: string;
      try {
        url = await this.#driver.presign(physicalKey, {
          ...options,
          method,
          expiresInSeconds,
        });
      } catch (error) {
        throw this.#wrapDriverError("presign", error);
      }

      if (typeof url !== "string" || url.length === 0) {
        throw new StorageDriverError("presign", this.#driver.name, {
          cause: new TypeError("Storage driver presign() must return a non-empty URL string."),
        });
      }
      return url;
    });
  }

  /**
   * 返回绑定子前缀的轻量 `Storage` 视图：
   * - 共享同一底层驱动与根生命周期（根实例关闭时所有子视图立即失效）；
   * - 关闭子视图仅关闭视图自身，不会关闭父级或底层驱动。
   */
  scope(prefix: string): Storage {
    this.#assertOpen();
    const normalizedSubPrefix = normalizeStoragePrefix(prefix, this.#keyOptions);
    if (normalizedSubPrefix.length === 0) {
      throw new StorageKeyError("Storage scope prefix must be a non-empty string.");
    }

    let combinedPrefix: string;
    if (this.#prefixWithSlash === "") {
      combinedPrefix = normalizedSubPrefix;
    } else {
      combinedPrefix = `${this.#prefixWithSlash}${normalizedSubPrefix}`;
      assertStorageByteLength(combinedPrefix, this.#maxKeyLength, "prefix");
    }

    return new Storage({
      driver: this.#driver,
      ownsDriver: false,
      prefix: combinedPrefix,
      maxKeyLength: this.#maxKeyLength,
      maxObjectSize: this.#maxObjectSize,
      allowLeadingSlash: this.#allowLeadingSlash,
      defaultPresignExpiresInSeconds: this.#defaultPresignExpiresInSeconds,
      observers: this.#observers,
      logger: this.#logger,
      lifecycle: this.#lifecycle,
      isScopedView: true,
    });
  }

  /** 幂等关闭当前实例；仅关闭由当前根实例拥有的底层驱动。 */
  close(): Promise<void> {
    return this.#observed("close", () => this.#closeValue());
  }

  /** Core 生命周期：应用停止阶段关闭存储资源。 */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  /** Core 生命周期：模块销毁阶段兜底释放资源。 */
  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  /** Core `Disposable` 契约：支持作用域与手工资源释放。 */
  dispose(): Promise<void> {
    return this.close();
  }

  /** 标准 `AsyncDisposable` 契约：支持 `await using` 自动释放存储资源。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #closeValue(): Promise<void> {
    if (this.#closing) return this.#closing;

    if (this.#isScopedView) {
      this.#viewClosed = true;
      this.#closing = Promise.resolve();
      return this.#closing;
    }

    this.#lifecycle.closed = true;
    this.#closing = (async () => {
      if (this.#ownsDriver && typeof this.#driver.close === "function") {
        try {
          await this.#driver.close();
        } catch (error) {
          throw this.#wrapDriverError("close", error);
        }
      }
    })();
    return this.#closing;
  }

  async #getResolved(
    resolved: ResolvedKey,
    options?: StorageGetOptions,
  ): Promise<StorageReadResult | undefined> {
    try {
      const result = await this.#driver.get(resolved.physicalKey, options);
      if (result === undefined) return undefined;
      return Object.freeze({
        body: result.body,
        metadata: this.#toLogicalMetadata(result.metadata, resolved.logicalKey),
      });
    } catch (error) {
      throw this.#wrapDriverError("get", error);
    }
  }

  async #copyResolved(
    source: ResolvedKey,
    dest: ResolvedKey,
    options: StorageCopyOptions | undefined,
    operation: "copy" | "move",
  ): Promise<StorageObjectMetadata> {
    if (typeof this.#driver.copy === "function") {
      if (this.#maxObjectSize !== undefined) {
        let sourceMeta: StorageObjectMetadata | undefined;
        try {
          sourceMeta = await this.#driver.stat(source.physicalKey);
        } catch (error) {
          throw this.#wrapDriverError(operation, error);
        }
        if (sourceMeta === undefined) {
          throw new StorageNotFoundError(source.logicalKey);
        }
        if (sourceMeta.size > this.#maxObjectSize) {
          throw new StorageSizeLimitError(this.#maxObjectSize, sourceMeta.size);
        }
      }

      try {
        const metadata = await this.#driver.copy(source.physicalKey, dest.physicalKey, options);
        return this.#toLogicalMetadata(metadata, dest.logicalKey);
      } catch (error) {
        if (error instanceof StorageNotFoundError) {
          throw new StorageNotFoundError(source.logicalKey, { cause: error.cause });
        }
        throw this.#wrapDriverError(operation, error);
      }
    }

    // 驱动未提供原生 copy 时，自动使用流式 get -> put 回退。
    let readResult: StorageReadResult | undefined;
    try {
      readResult = await this.#driver.get(source.physicalKey);
    } catch (error) {
      throw this.#wrapDriverError(operation, error);
    }
    if (readResult === undefined) {
      throw new StorageNotFoundError(source.logicalKey);
    }

    if (this.#maxObjectSize !== undefined && readResult.metadata.size > this.#maxObjectSize) {
      await readResult.body.cancel().catch(() => undefined);
      throw new StorageSizeLimitError(this.#maxObjectSize, readResult.metadata.size);
    }

    const guardedBody = enforceMaxObjectSize(readResult.body, this.#maxObjectSize);
    const putOptions: StoragePutOptions = {
      contentType: options?.contentType ?? readResult.metadata.contentType,
      ...(options?.contentDisposition === undefined
        ? {}
        : { contentDisposition: options.contentDisposition }),
      ...(options?.contentEncoding === undefined
        ? {}
        : { contentEncoding: options.contentEncoding }),
      ...(options?.acl === undefined ? {} : { acl: options.acl }),
      ...(options?.customMetadata !== undefined
        ? { customMetadata: options.customMetadata }
        : readResult.metadata.customMetadata !== undefined
          ? { customMetadata: readResult.metadata.customMetadata }
          : {}),
    };

    try {
      const metadata = await this.#driver.put(dest.physicalKey, guardedBody, putOptions);
      return this.#toLogicalMetadata(metadata, dest.logicalKey);
    } catch (error) {
      throw this.#wrapDriverError(operation, error);
    }
  }

  #assertOpen(): void {
    if (this.closed) {
      throw new StorageClosedError();
    }
  }

  #resolveKey(key: string): ResolvedKey {
    const logicalKey = normalizeStorageKey(key, this.#keyOptions);
    if (this.#prefixWithSlash === "") {
      return { logicalKey, physicalKey: logicalKey };
    }
    const physicalKey = `${this.#prefixWithSlash}${logicalKey}`;
    assertStorageByteLength(physicalKey, this.#maxKeyLength, "key");
    return { logicalKey, physicalKey };
  }

  #toLogicalMetadata(metadata: StorageObjectMetadata, logicalKey: string): StorageObjectMetadata {
    if (metadata.key === logicalKey && isMetadataFrozen(metadata)) {
      return metadata;
    }
    const customMetadata =
      metadata.customMetadata === undefined
        ? undefined
        : Object.isFrozen(metadata.customMetadata)
          ? metadata.customMetadata
          : Object.freeze({ ...metadata.customMetadata });

    const frozen: {
      key: string;
      size: number;
      contentType?: string;
      etag?: string;
      lastModified?: Date;
      customMetadata?: Readonly<Record<string, string>>;
    } = {
      key: logicalKey,
      size: metadata.size,
    };
    if (metadata.contentType !== undefined) frozen.contentType = metadata.contentType;
    if (metadata.etag !== undefined) frozen.etag = metadata.etag;
    if (metadata.lastModified !== undefined) {
      frozen.lastModified = Object.isFrozen(metadata)
        ? metadata.lastModified
        : new Date(metadata.lastModified.getTime());
    }
    if (customMetadata !== undefined) frozen.customMetadata = customMetadata;
    return Object.freeze(frozen);
  }

  #wrapDriverError(operation: StorageOperation, error: unknown): StorageError {
    if (error instanceof StorageError) {
      return error;
    }
    const wrapped = new StorageDriverError(operation, this.#driver.name, { cause: error });
    this.#log(
      "error",
      `Storage ${operation} failed on driver "${this.#driver.name}".`,
      {
        event: `storage.${operation}Failed`,
        driver: this.#driver.name,
        operation,
      },
      error,
    );
    return wrapped;
  }

  #log(
    level: "debug" | "warn" | "error",
    message: string,
    context: LogContext,
    error?: unknown,
  ): void {
    try {
      if (level === "error") this.#logger.error(message, error, context);
      else if (level === "warn") this.#logger.warn(message, context);
      else this.#logger.debug(message, context);
    } catch {
      // 日志属于旁路能力，异常绝不能影响主流程。
    }
  }

  #report(
    operation: StorageOperation,
    outcome: StorageOperationOutcome,
    startedAt: number,
    bytes?: number,
    error?: unknown,
  ): void {
    const observers = this.#observers;
    if (observers.length === 0) return;
    const observation: StorageObservation = Object.freeze({
      operation,
      driver: this.#driver.name,
      outcome,
      durationMs: Math.max(0, performance.now() - startedAt),
      ...(bytes === undefined ? {} : { bytes }),
      ...(error === undefined ? {} : { error }),
    });
    for (const observer of observers) {
      try {
        const maybePromise = observer.onOperation!(observation);
        if (
          maybePromise !== undefined &&
          typeof (maybePromise as PromiseLike<void>).then === "function"
        ) {
          void Promise.resolve(maybePromise).catch(() => {
            // 隔离异步观测回调拒绝，避免产生 unhandledRejection。
          });
        }
      } catch {
        // 隔离同步观测回调异常，确保其余观测器继续接收事件。
      }
    }
  }

  async #observed<T>(
    operation: StorageOperation,
    run: () => Promise<T>,
    classify: (value: T) => {
      readonly outcome: StorageOperationOutcome;
      readonly bytes?: number;
    } = () => ({
      outcome: "success",
    }),
  ): Promise<T> {
    if (this.#observers.length === 0) {
      return run();
    }
    const startedAt = performance.now();
    try {
      const value = await run();
      const { outcome, bytes } = classify(value);
      this.#report(operation, outcome, startedAt, bytes);
      return value;
    } catch (error) {
      this.#report(operation, "error", startedAt, undefined, error);
      throw error;
    }
  }
}

/** 创建独立的 `Storage` 实例；未指定驱动时默认创建内存驱动。 */
export function createStorage(options: StorageOptions = {}): Storage {
  return new Storage(normalizeStorageConfig(options));
}

/**
 * 多磁盘存储注册表：管理默认磁盘与多个命名磁盘（如 `avatars`、`exports`、`temp`），
 * 并随应用生命周期幂等释放由管理器创建的磁盘资源。
 */
export class StorageManager<Disks extends string = string>
  implements OnApplicationShutdown, OnModuleDestroy, Disposable, AsyncDisposable
{
  readonly #defaultName: Disks;
  readonly #disks = new Map<string, Storage>();
  readonly #ownedDisks = new Set<Storage>();
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: StorageManagerOptions<Disks>) {
    if (
      !options ||
      typeof options !== "object" ||
      !options.disks ||
      typeof options.disks !== "object"
    ) {
      throw new StorageConfigurationError("StorageManager requires a non-empty disks map.");
    }

    const entries = Object.entries(options.disks) as [string, StorageOptions | Storage][];
    if (entries.length === 0) {
      throw new StorageConfigurationError("StorageManager requires at least one disk.");
    }

    const baseLogger = options.logger;
    // 统一在管理器层包裹一次 package: "storage"，避免多磁盘重复调用 child() 或双重包裹。
    const scopedBaseLogger =
      baseLogger === undefined ? undefined : packageLogger(baseLogger, "storage");
    const baseObservers = normalizeObservers(options.observer, options.observers);

    for (const [rawName, diskConfig] of entries) {
      const name = rawName.trim();
      if (name.length === 0 || name !== rawName) {
        throw new StorageConfigurationError(`Invalid storage disk name "${rawName}".`);
      }
      if (diskConfig instanceof Storage) {
        this.#disks.set(name, diskConfig);
      } else {
        if (typeof diskConfig !== "object" || diskConfig === null) {
          throw new StorageConfigurationError(`Storage disk "${name}" options must be an object.`);
        }
        const preScopedLogger =
          diskConfig.logger === undefined || diskConfig.logger === baseLogger
            ? scopedBaseLogger
            : undefined;
        const preNormalizedObservers =
          diskConfig.observer === undefined && diskConfig.observers === undefined
            ? baseObservers
            : undefined;
        const storage = new Storage(
          normalizeStorageConfig(diskConfig, preScopedLogger, preNormalizedObservers),
        );
        this.#disks.set(name, storage);
        this.#ownedDisks.add(storage);
      }
    }

    let resolvedDefault: string;
    if (options.default !== undefined) {
      if (typeof options.default !== "string" || !this.#disks.has(options.default)) {
        throw new StorageConfigurationError(
          `Default storage disk "${String(options.default)}" is not defined in disks.`,
        );
      }
      resolvedDefault = options.default;
    } else if (this.#disks.has("default")) {
      resolvedDefault = "default";
    } else if (this.#disks.size === 1) {
      resolvedDefault = entries[0]![0];
    } else {
      throw new StorageConfigurationError(
        'StorageManager requires an explicit "default" disk name when multiple disks are configured.',
      );
    }

    this.#defaultName = resolvedDefault as Disks;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期向所有注册磁盘按需挂载 `StorageObserver`。 */
  [TELEMETRY_ATTACH](observer: StorageObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onOperation !== "function"
    ) {
      throw new StorageConfigurationError("Storage observer must implement onOperation().");
    }
    for (const storage of this.#disks.values()) {
      storage[TELEMETRY_ATTACH](observer);
    }
  }

  /** 默认磁盘名称。 */
  get defaultName(): Disks {
    return this.#defaultName;
  }

  /** 管理器是否已关闭。 */
  get closed(): boolean {
    return this.#closed;
  }

  /** 返回默认磁盘实例；管理器关闭后访问抛出 `StorageClosedError`。 */
  get default(): Storage {
    return this.disk(this.#defaultName);
  }

  /** 按名称获取磁盘实例；省略名称时返回默认磁盘。 */
  disk(name?: Disks): Storage {
    if (this.#closed) {
      throw new StorageClosedError("StorageManager is closed.");
    }
    const targetName = name ?? this.#defaultName;
    const storage = this.#disks.get(targetName);
    if (!storage) {
      throw new StorageConfigurationError(`Storage disk "${targetName}" is not registered.`);
    }
    return storage;
  }

  /** 判断指定名称的磁盘是否已注册。 */
  has(name: string): name is Disks {
    return this.#disks.has(name);
  }

  /** 返回所有已注册磁盘名称的冻结列表。 */
  names(): readonly Disks[] {
    return Object.freeze(Array.from(this.#disks.keys()) as Disks[]);
  }

  /** 幂等关闭所有由本管理器创建的磁盘；外部传入的 `Storage` 实例不代为关闭。 */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#closing = (async () => {
      const errors: unknown[] = [];
      for (const storage of this.#ownedDisks) {
        try {
          await storage.close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Errors while closing storage manager disks.");
      }
    })();
    return this.#closing;
  }

  /** Core 生命周期：应用停止时关闭受管磁盘。 */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  /** Core 生命周期：模块销毁时兜底关闭受管磁盘。 */
  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  /** Core `Disposable` 契约。 */
  dispose(): Promise<void> {
    return this.close();
  }

  /** 标准 `AsyncDisposable` 契约：支持 `await using` 自动关闭受管磁盘。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

Object.defineProperty(Storage.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "storage",
  enumerable: false,
});

Object.defineProperty(StorageManager.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "storage",
  enumerable: false,
});

/** 创建多磁盘 `StorageManager` 实例；自动推导磁盘名称字面量联合类型。 */
export function createStorageManager<const Disks extends string>(
  options: StorageManagerOptions<Disks>,
): StorageManager<Disks> {
  return new StorageManager(options);
}
