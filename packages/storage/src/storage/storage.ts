import type { Disposable, Logger, OnApplicationShutdown, OnModuleDestroy } from "@sunxjs/core";
import type {
  StorageCopyOptions,
  StorageData,
  StorageDriver,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectMetadata,
  StorageObserver,
  StoragePresignOptions,
  StoragePutOptions,
  StorageReadResult,
} from "../contracts.ts";
import {
  assertValidRange,
  enforceMaxObjectSize,
  streamToBytes,
  streamToJson,
  streamToText,
} from "../data.ts";
import {
  StorageCapabilityError,
  StorageClosedError,
  StorageConfigurationError,
  StorageDriverError,
  StorageError,
  StorageKeyError,
  StorageNotFoundError,
} from "../errors.ts";
import {
  assertStorageByteLength,
  normalizeStoragePrefix,
  type NormalizeStorageKeyOptions,
} from "../key.ts";
import { StorageOperations } from "./operations.ts";
import {
  assertPositiveInteger,
  DELETE_MANY_CONCURRENCY,
  hasCopyMetadataOverride,
  normalizeStorageConfig,
  TELEMETRY_ATTACH,
  TELEMETRY_SOURCE,
  VALID_PRESIGN_METHODS,
  type InternalStorageConfig,
  type SharedLifecycleState,
  type StorageOptions,
} from "./config.ts";

/**
 * 统一对象/文件存储门面：负责 Key 安全校验、前缀隔离、体积限制、错误包装、旁路观测与生命周期释放。
 * 请通过 `createStorage()`、`StorageManager` 或 `StorageModule` 创建。
 */
export class Storage
  implements OnApplicationShutdown, OnModuleDestroy, Disposable, AsyncDisposable
{
  readonly #operations: StorageOperations;

  readonly #driver: StorageDriver;
  readonly #ownsDriver: boolean;
  readonly #prefix: string;
  readonly #prefixWithSlash: string;
  readonly #maxKeyLength: number;
  readonly #maxObjectSize: number | undefined;
  readonly #allowLeadingSlash: boolean;
  readonly #keyOptions: NormalizeStorageKeyOptions;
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
    const listPrefixOptions = Object.freeze({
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

    this.#operations = new StorageOperations({
      listPrefixOptions: listPrefixOptions,
      driver: this.#driver,
      prefixWithSlash: this.#prefixWithSlash,
      maxKeyLength: this.#maxKeyLength,
      maxObjectSize: this.#maxObjectSize,
      keyOptions: this.#keyOptions,
      observers: this.#observers,
      logger: this.#logger,
    });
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
    return this.#operations.observed(
      "put",
      async () => {
        this.#assertOpen();
        const { logicalKey, physicalKey } = this.#operations.resolveKey(key);
        const guardedData = enforceMaxObjectSize(data, this.#maxObjectSize);
        try {
          const metadata = await this.#driver.put(physicalKey, guardedData, options);
          return this.#operations.toLogicalMetadata(metadata, logicalKey);
        } catch (error) {
          throw this.#operations.wrapDriverError("put", error);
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
    return this.#operations.observed(
      "get",
      () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        return this.#operations.getResolved(this.#operations.resolveKey(key), options);
      },
      (result) =>
        result === undefined
          ? { outcome: "miss" }
          : { outcome: "success", bytes: result.metadata.size },
    );
  }

  /** 读取对象流与元数据；对象不存在时抛出 `StorageNotFoundError`。 */
  async getOrThrow(key: string, options?: StorageGetOptions): Promise<StorageReadResult> {
    return this.#operations.observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const resolved = this.#operations.resolveKey(key);
        const result = await this.#operations.getResolved(resolved, options);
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
    return this.#operations.observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const result = await this.#operations.getResolved(
          this.#operations.resolveKey(key),
          options,
        );
        if (result === undefined) return undefined;
        try {
          return await streamToBytes(result.body);
        } catch (error) {
          throw this.#operations.wrapDriverError("get", error);
        }
      },
      (bytes) =>
        bytes === undefined ? { outcome: "miss" } : { outcome: "success", bytes: bytes.byteLength },
    );
  }

  /** 便捷读取 UTF-8 文本；不存在时返回 `undefined`。 */
  async getText(key: string, options?: StorageGetOptions): Promise<string | undefined> {
    return this.#operations.observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const result = await this.#operations.getResolved(
          this.#operations.resolveKey(key),
          options,
        );
        if (result === undefined) return undefined;
        try {
          return await streamToText(result.body);
        } catch (error) {
          throw this.#operations.wrapDriverError("get", error);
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
    return this.#operations.observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const resolved = this.#operations.resolveKey(key);
        const result = await this.#operations.getResolved(resolved, options);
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
          throw this.#operations.wrapDriverError("get", cause);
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
    return this.#operations.observed(
      "get",
      async () => {
        this.#assertOpen();
        assertValidRange(options?.range);
        const result = await this.#operations.getResolved(
          this.#operations.resolveKey(key),
          options,
        );
        return result?.body;
      },
      (stream) => (stream === undefined ? { outcome: "miss" } : { outcome: "success" }),
    );
  }

  /** 查询对象元数据；不存在时返回 `undefined`。 */
  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    return this.#operations.observed(
      "stat",
      async () => {
        this.#assertOpen();
        const { logicalKey, physicalKey } = this.#operations.resolveKey(key);
        try {
          const metadata = await this.#driver.stat(physicalKey);
          return metadata === undefined
            ? undefined
            : this.#operations.toLogicalMetadata(metadata, logicalKey);
        } catch (error) {
          throw this.#operations.wrapDriverError("stat", error);
        }
      },
      (metadata) =>
        metadata === undefined ? { outcome: "miss" } : { outcome: "success", bytes: metadata.size },
    );
  }

  /** 判断对象是否存在。 */
  async exists(key: string): Promise<boolean> {
    return this.#operations.observed(
      "exists",
      async () => {
        this.#assertOpen();
        const { physicalKey } = this.#operations.resolveKey(key);
        try {
          return await this.#driver.exists(physicalKey);
        } catch (error) {
          throw this.#operations.wrapDriverError("exists", error);
        }
      },
      (exists) => ({ outcome: exists ? "success" : "miss" }),
    );
  }

  /** 删除单个对象；若原本存在且删除成功返回 `true`，否则返回 `false`。 */
  async delete(key: string): Promise<boolean> {
    return this.#operations.observed(
      "delete",
      async () => {
        this.#assertOpen();
        const { physicalKey } = this.#operations.resolveKey(key);
        try {
          return await this.#driver.delete(physicalKey);
        } catch (error) {
          throw this.#operations.wrapDriverError("delete", error);
        }
      },
      (deleted) => ({ outcome: deleted ? "success" : "miss" }),
    );
  }

  /** 批量删除多个对象（自动去重），返回实际删除的对象数量。 */
  async deleteMany(keys: readonly string[]): Promise<number> {
    return this.#operations.observed(
      "deleteMany",
      async () => {
        this.#assertOpen();
        if (!Array.isArray(keys)) {
          throw new StorageConfigurationError("deleteMany keys must be an array of strings.");
        }
        if (keys.length === 0) return 0;

        const uniquePhysicalKeys = Array.from(
          new Set(keys.map((key) => this.#operations.resolveKey(key).physicalKey)),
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
          throw this.#operations.wrapDriverError("deleteMany", error);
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
    return this.#operations.observed(
      "copy",
      () => {
        this.#assertOpen();
        const source = this.#operations.resolveKey(sourceKey);
        const dest = this.#operations.resolveKey(destinationKey);
        return this.#operations.copyResolved(source, dest, options, "copy");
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
    return this.#operations.observed(
      "move",
      async () => {
        this.#assertOpen();
        const source = this.#operations.resolveKey(sourceKey);
        const dest = this.#operations.resolveKey(destinationKey);

        if (source.logicalKey === dest.logicalKey) {
          let existing: StorageObjectMetadata | undefined;
          try {
            existing = await this.#driver.stat(source.physicalKey);
          } catch (error) {
            throw this.#operations.wrapDriverError("move", error);
          }
          if (existing === undefined) {
            throw new StorageNotFoundError(source.logicalKey);
          }
          if (!hasCopyMetadataOverride(options)) {
            return this.#operations.toLogicalMetadata(existing, source.logicalKey);
          }
          return await this.#operations.copyResolved(source, dest, options, "move");
        }

        const copied = await this.#operations.copyResolved(source, dest, options, "move");
        try {
          await this.#driver.delete(source.physicalKey);
        } catch (error) {
          throw this.#operations.wrapDriverError("move", error);
        }
        return copied;
      },
      (metadata) => ({ outcome: "success", bytes: metadata.size }),
    );
  }

  /** 按前缀、分隔符与游标分页列举对象；结果中的 Key 与前缀已自动剥离当前命名空间前缀。 */
  async list(options?: StorageListOptions): Promise<StorageListResult> {
    return this.#operations.observed("list", async () => {
      this.#assertOpen();
      return this.#operations.list(options);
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
    return this.#operations.observed("presign", async () => {
      this.#assertOpen();
      const { physicalKey } = this.#operations.resolveKey(key);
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
        throw this.#operations.wrapDriverError("presign", error);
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
    return this.#operations.observed("close", () => this.#closeValue());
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
          throw this.#operations.wrapDriverError("close", error);
        }
      }
    })();
    return this.#closing;
  }

  #assertOpen(): void {
    if (this.closed) {
      throw new StorageClosedError();
    }
  }
}

Object.defineProperty(Storage.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "storage",
  enumerable: false,
});

/** 创建独立的 `Storage` 实例；未指定驱动时默认创建内存驱动。 */
export function createStorage(options: StorageOptions = {}): Storage {
  return new Storage(normalizeStorageConfig(options));
}
