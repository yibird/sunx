import type { LogContext, Logger } from "@sunxjs/core";
import { normalizeListParams } from "../list.ts";
import type {
  StorageListOptions,
  StorageListResult,
  StorageCopyOptions,
  StorageDriver,
  StorageGetOptions,
  StorageObjectMetadata,
  StorageObservation,
  StorageObserver,
  StorageOperation,
  StorageOperationOutcome,
  StoragePutOptions,
  StorageReadResult,
} from "../contracts.ts";
import { enforceMaxObjectSize, isMetadataFrozen } from "../data.ts";
import {
  StorageDriverError,
  StorageError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "../errors.ts";
import {
  normalizeStoragePrefix,
  type NormalizeStoragePrefixOptions,
  assertStorageByteLength,
  normalizeStorageKey,
  type NormalizeStorageKeyOptions,
} from "../key.ts";
import type { ResolvedKey } from "./config.ts";

interface StorageOperationsHost {
  readonly listPrefixOptions: NormalizeStoragePrefixOptions;
  readonly driver: StorageDriver;
  readonly prefixWithSlash: string;
  readonly maxKeyLength: number;
  readonly maxObjectSize: number | undefined;
  readonly keyOptions: NormalizeStorageKeyOptions;
  readonly observers: StorageObserver[];
  readonly logger: Logger;
}

export class StorageOperations {
  constructor(private readonly host: StorageOperationsHost) {}

  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const { delimiter, limit, cursor } = normalizeListParams(options);
    const normalizedListPrefix = normalizeStoragePrefix(
      options?.prefix,
      this.host.listPrefixOptions,
    );

    let physicalPrefix: string;
    if (this.host.prefixWithSlash === "") {
      physicalPrefix = normalizedListPrefix;
    } else {
      physicalPrefix =
        normalizedListPrefix === ""
          ? this.host.prefixWithSlash
          : `${this.host.prefixWithSlash}${normalizedListPrefix}`;
      assertStorageByteLength(physicalPrefix, this.host.maxKeyLength, "prefix");
    }

    let rawResult: StorageListResult;
    try {
      rawResult = await this.host.driver.list({
        ...(physicalPrefix.length > 0 ? { prefix: physicalPrefix } : {}),
        ...(delimiter.length > 0 ? { delimiter } : {}),
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });
    } catch (error) {
      throw this.wrapDriverError("list", error);
    }

    const boundary = this.host.prefixWithSlash;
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
      objects.push(this.toLogicalMetadata(item, logicalKey));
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
  }

  async getResolved(
    resolved: ResolvedKey,
    options?: StorageGetOptions,
  ): Promise<StorageReadResult | undefined> {
    try {
      const result = await this.host.driver.get(resolved.physicalKey, options);
      if (result === undefined) return undefined;
      return Object.freeze({
        body: result.body,
        metadata: this.toLogicalMetadata(result.metadata, resolved.logicalKey),
      });
    } catch (error) {
      throw this.wrapDriverError("get", error);
    }
  }

  async copyResolved(
    source: ResolvedKey,
    dest: ResolvedKey,
    options: StorageCopyOptions | undefined,
    operation: "copy" | "move",
  ): Promise<StorageObjectMetadata> {
    if (typeof this.host.driver.copy === "function") {
      if (this.host.maxObjectSize !== undefined) {
        let sourceMeta: StorageObjectMetadata | undefined;
        try {
          sourceMeta = await this.host.driver.stat(source.physicalKey);
        } catch (error) {
          throw this.wrapDriverError(operation, error);
        }
        if (sourceMeta === undefined) {
          throw new StorageNotFoundError(source.logicalKey);
        }
        if (sourceMeta.size > this.host.maxObjectSize) {
          throw new StorageSizeLimitError(this.host.maxObjectSize, sourceMeta.size);
        }
      }

      try {
        const metadata = await this.host.driver.copy(source.physicalKey, dest.physicalKey, options);
        return this.toLogicalMetadata(metadata, dest.logicalKey);
      } catch (error) {
        if (error instanceof StorageNotFoundError) {
          throw new StorageNotFoundError(source.logicalKey, { cause: error.cause });
        }
        throw this.wrapDriverError(operation, error);
      }
    }

    // 驱动未提供原生 copy 时，自动使用流式 get -> put 回退。
    let readResult: StorageReadResult | undefined;
    try {
      readResult = await this.host.driver.get(source.physicalKey);
    } catch (error) {
      throw this.wrapDriverError(operation, error);
    }
    if (readResult === undefined) {
      throw new StorageNotFoundError(source.logicalKey);
    }

    if (
      this.host.maxObjectSize !== undefined &&
      readResult.metadata.size > this.host.maxObjectSize
    ) {
      await readResult.body.cancel().catch(() => undefined);
      throw new StorageSizeLimitError(this.host.maxObjectSize, readResult.metadata.size);
    }

    const guardedBody = enforceMaxObjectSize(readResult.body, this.host.maxObjectSize);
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
      const metadata = await this.host.driver.put(dest.physicalKey, guardedBody, putOptions);
      return this.toLogicalMetadata(metadata, dest.logicalKey);
    } catch (error) {
      throw this.wrapDriverError(operation, error);
    }
  }

  resolveKey(key: string): ResolvedKey {
    const logicalKey = normalizeStorageKey(key, this.host.keyOptions);
    if (this.host.prefixWithSlash === "") {
      return { logicalKey, physicalKey: logicalKey };
    }
    const physicalKey = `${this.host.prefixWithSlash}${logicalKey}`;
    assertStorageByteLength(physicalKey, this.host.maxKeyLength, "key");
    return { logicalKey, physicalKey };
  }

  toLogicalMetadata(metadata: StorageObjectMetadata, logicalKey: string): StorageObjectMetadata {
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

  wrapDriverError(operation: StorageOperation, error: unknown): StorageError {
    if (error instanceof StorageError) {
      return error;
    }
    const wrapped = new StorageDriverError(operation, this.host.driver.name, { cause: error });
    this.#log(
      "error",
      `Storage ${operation} failed on driver "${this.host.driver.name}".`,
      {
        event: `storage.${operation}Failed`,
        driver: this.host.driver.name,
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
      if (level === "error") this.host.logger.error(message, error, context);
      else if (level === "warn") this.host.logger.warn(message, context);
      else this.host.logger.debug(message, context);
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
    const observers = this.host.observers;
    if (observers.length === 0) return;
    const observation: StorageObservation = Object.freeze({
      operation,
      driver: this.host.driver.name,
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

  async observed<T>(
    operation: StorageOperation,
    run: () => Promise<T>,
    classify: (value: T) => {
      readonly outcome: StorageOperationOutcome;
      readonly bytes?: number;
    } = () => ({
      outcome: "success",
    }),
  ): Promise<T> {
    if (this.host.observers.length === 0) {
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
