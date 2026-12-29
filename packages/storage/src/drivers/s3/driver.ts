import type {
  StorageData,
  StorageDriver,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectMetadata,
  StoragePresignMethod,
  StoragePresignOptions,
  StoragePutOptions,
  StorageReadResult,
} from "../../contracts.ts";
import {
  assertValidRange,
  bytesToStream,
  freezeMetadata,
  getKnownDataSize,
  isReadableStream,
} from "../../data.ts";
import { StorageCapabilityError, StorageConfigurationError } from "../../errors.ts";
import {
  DEFAULT_MAX_KEY_LENGTH,
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
} from "../../key.ts";
import { normalizeListParams } from "../../list.ts";
import {
  type S3StatsLike,
  type S3ClientLike,
  type S3StorageDriverOptions,
  assertClientLike,
  isS3NotFoundError,
  isS3InvalidRangeError,
} from "./client.ts";
import { prependChunkStream } from "./upload.ts";
import {
  isBoolean,
  isError,
  isFunc,
  isNumber,
  isString,
  isUint8Array,
} from "@sunxjs/core/internal";

/** 默认预签名有效期秒数（15 分钟）。 */
const DEFAULT_PRESIGN_EXPIRES_IN_SECONDS = 900;

/** 批量删除默认有界并发数。 */
const DELETE_MANY_CONCURRENCY = 16;

const VALID_PRESIGN_METHODS = new Set<StoragePresignMethod>(["GET", "PUT", "HEAD", "DELETE"]);

/**
 * S3 兼容对象存储驱动：基于 Bun 1.4+ 原生 `Bun.S3Client`（零第三方运行时依赖）。
 * 兼容 AWS S3、Cloudflare R2、MinIO、阿里云 OSS 与腾讯云 COS；支持注入 `S3ClientLike` 以便共享客户端或离线测试。
 */
export class S3StorageDriver implements StorageDriver {
  readonly name: string;
  readonly #maxKeyLength: number;
  readonly #client: S3ClientLike;
  readonly #ownsClient: boolean;
  readonly #skipExistenceCheckOnDelete: boolean;
  readonly #defaultWriteOptions: Bun.S3Options;

  constructor(options: S3StorageDriverOptions = {}) {
    if (
      options.name !== undefined &&
      (!isString(options.name) || options.name.trim().length === 0)
    ) {
      throw new StorageConfigurationError("S3StorageDriver name must be a non-empty string.");
    }
    if (
      options.maxKeyLength !== undefined &&
      (!Number.isInteger(options.maxKeyLength) || options.maxKeyLength <= 0)
    ) {
      throw new StorageConfigurationError(
        "S3StorageDriver maxKeyLength must be a positive integer.",
      );
    }
    if (
      options.partSize !== undefined &&
      (!Number.isInteger(options.partSize) || options.partSize <= 0)
    ) {
      throw new StorageConfigurationError("S3StorageDriver partSize must be a positive integer.");
    }
    if (
      options.queueSize !== undefined &&
      (!Number.isInteger(options.queueSize) || options.queueSize <= 0)
    ) {
      throw new StorageConfigurationError("S3StorageDriver queueSize must be a positive integer.");
    }
    if (options.retry !== undefined && (!Number.isInteger(options.retry) || options.retry < 0)) {
      throw new StorageConfigurationError("S3StorageDriver retry must be a non-negative integer.");
    }
    if (
      options.skipExistenceCheckOnDelete !== undefined &&
      !isBoolean(options.skipExistenceCheckOnDelete)
    ) {
      throw new StorageConfigurationError(
        "S3StorageDriver skipExistenceCheckOnDelete must be a boolean.",
      );
    }

    this.name = options.name?.trim() || "s3";
    this.#maxKeyLength = options.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
    this.#skipExistenceCheckOnDelete = options.skipExistenceCheckOnDelete ?? false;

    const defaultWriteOptions: Bun.S3Options = {
      ...(options.acl === undefined ? {} : { acl: options.acl }),
      ...(options.storageClass === undefined ? {} : { storageClass: options.storageClass }),
      ...(options.partSize === undefined ? {} : { partSize: options.partSize }),
      ...(options.queueSize === undefined ? {} : { queueSize: options.queueSize }),
      ...(options.retry === undefined ? {} : { retry: options.retry }),
      ...(options.requestPayer === undefined ? {} : { requestPayer: options.requestPayer }),
    };
    this.#defaultWriteOptions = defaultWriteOptions;

    if (options.client !== undefined) {
      assertClientLike(options.client);
      this.#client = options.client;
      this.#ownsClient = false;
    } else {
      const clientOptions: Bun.S3Options = {
        ...defaultWriteOptions,
        ...(options.bucket === undefined ? {} : { bucket: options.bucket }),
        ...(options.region === undefined ? {} : { region: options.region }),
        ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        ...(options.accessKeyId === undefined ? {} : { accessKeyId: options.accessKeyId }),
        ...(options.secretAccessKey === undefined
          ? {}
          : { secretAccessKey: options.secretAccessKey }),
        ...(options.sessionToken === undefined ? {} : { sessionToken: options.sessionToken }),
        ...(options.virtualHostedStyle === undefined
          ? {}
          : { virtualHostedStyle: options.virtualHostedStyle }),
      };
      this.#client = new Bun.S3Client(clientOptions);
      this.#ownsClient = true;
    }
  }

  /** 标识底层 `S3Client` 是否由当前驱动创建并拥有（注入外部客户端时为 `false`）。 */
  get ownsClient(): boolean {
    return this.#ownsClient;
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    if (options?.customMetadata !== undefined && Object.keys(options.customMetadata).length > 0) {
      throw new StorageCapabilityError("customMetadata", this.name);
    }
    const contentType = options?.contentType ?? inferContentType(normalizedKey);
    const writeOptions: Bun.S3Options = {
      ...this.#defaultWriteOptions,
      ...(contentType === undefined ? {} : { type: contentType }),
      ...(options?.contentDisposition === undefined
        ? {}
        : { contentDisposition: options.contentDisposition }),
      ...(options?.contentEncoding === undefined
        ? {}
        : { contentEncoding: options.contentEncoding }),
      ...(options?.acl === undefined ? {} : { acl: options.acl }),
    };

    let size: number;
    if (isReadableStream(data)) {
      size = await this.#uploadStream(normalizedKey, data, writeOptions);
    } else {
      const payload =
        ArrayBuffer.isView(data) && !isUint8Array(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : data;
      const written = await this.#client.write(normalizedKey, payload, writeOptions);
      size = isNumber(written) && written >= 0 ? written : (getKnownDataSize(data) ?? 0);
    }

    return freezeMetadata({
      key: normalizedKey,
      size,
      contentType,
      lastModified: new Date(),
    });
  }

  /**
   * 读取对象内容流与完整对象元数据（`metadata.size` 始终表示完整对象字节大小，含 Range 与空范围）。
   *
   * `Bun.S3File.stream()` 仅返回 `ReadableStream<Uint8Array>` 而不暴露 `Content-Length` / `Content-Range`
   * 响应头，且驱动禁止为了获知长度而全量缓冲对象体；因此采用显式 `stat()`（`HEAD`）回退：
   * - 缺失对象、0 字节对象、空范围（`start === end`）及越界范围（`start >= size`）均在单次 `HEAD`（1 RTT）内直接完成；
   * - 非空流式读取执行 `HEAD + GET`（2 RTT），不缓冲整个对象；并发覆盖写场景下 `metadata` 与 `body` 分别对应 `HEAD` 与 `GET` 时刻的快照；
   * - 若 Range 请求在 `HEAD` 与 `GET` 之间遭遇对象并发缩容或删除而返回 `416`，则补发一次 `HEAD`（共 3 RTT）刷新最新 `metadata`（对象已消失时返回 `undefined`）。
   */
  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    assertValidRange(options?.range);

    const metadata = await this.#statNormalized(normalizedKey);
    if (metadata === undefined) return undefined;

    if (metadata.size === 0) {
      return Object.freeze({
        body: bytesToStream(new Uint8Array(0)),
        metadata,
      });
    }

    let targetFile = this.#client.file(normalizedKey);
    if (options?.range !== undefined) {
      const { start, end } = options.range;
      // 对明确空范围或越界范围直接返回空流并保留完整对象 metadata.size，避免多余的 416 请求。
      if (start >= metadata.size || (end !== undefined && start === end)) {
        return Object.freeze({
          body: bytesToStream(new Uint8Array(0)),
          metadata,
        });
      }
      targetFile = end === undefined ? targetFile.slice(start) : targetFile.slice(start, end);
    }

    // 仅预读首块以在返回流前识别 HEAD 与 GET 之间的并发删除（404）或缩容（416），不缓冲整个对象。
    const reader = targetFile.stream().getReader();
    let first: { readonly done: boolean; readonly value?: Uint8Array };
    try {
      first = await reader.read();
    } catch (error) {
      try {
        reader.releaseLock();
      } catch {
        // 忽略已释放锁。
      }
      if (isS3NotFoundError(error)) return undefined;
      if (options?.range !== undefined && isS3InvalidRangeError(error)) {
        const latest = await this.#statNormalized(normalizedKey);
        if (latest === undefined) return undefined;
        return Object.freeze({
          body: bytesToStream(new Uint8Array(0)),
          metadata: latest,
        });
      }
      throw error;
    }

    if (first.done) {
      try {
        reader.releaseLock();
      } catch {
        // 忽略已释放锁。
      }
      return Object.freeze({
        body: bytesToStream(new Uint8Array(0)),
        metadata,
      });
    }

    if (first.value !== undefined && !isUint8Array(first.value)) {
      try {
        reader.releaseLock();
      } catch {
        // 忽略已释放锁。
      }
      throw new TypeError("S3 stream yielded a non-Uint8Array chunk.");
    }

    const firstChunk = first.value ?? new Uint8Array(0);
    return Object.freeze({
      body: prependChunkStream(firstChunk, reader),
      metadata,
    });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    return this.#statNormalized(normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength }));
  }

  async exists(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    return await this.#client.exists(normalizedKey);
  }

  async delete(key: string): Promise<boolean> {
    return this.#deleteNormalized(normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength }));
  }

  async deleteMany(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const uniqueKeys = Array.from(
      new Set(keys.map((key) => normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength }))),
    );
    let deleted = 0;
    for (let i = 0; i < uniqueKeys.length; i += DELETE_MANY_CONCURRENCY) {
      const batch = uniqueKeys.slice(i, i + DELETE_MANY_CONCURRENCY);
      const results = await Promise.all(batch.map((key) => this.#deleteNormalized(key)));
      for (const removed of results) {
        if (removed) deleted++;
      }
    }
    return deleted;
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

    const input: Bun.S3ListObjectsOptions = {
      maxKeys: limit,
      ...(prefix.length > 0 ? { prefix } : {}),
      ...(delimiter.length > 0 ? { delimiter } : {}),
      ...(cursor !== undefined ? { continuationToken: cursor } : {}),
    };

    const response = await this.#client.list(input);
    const objects = (response.contents ?? []).map((item) =>
      freezeMetadata({
        key: item.key,
        size: item.size ?? 0,
        contentType: inferContentType(item.key),
        ...(item.eTag ? { etag: item.eTag } : {}),
        ...(item.lastModified ? { lastModified: new Date(item.lastModified) } : {}),
      }),
    );
    const prefixes = (response.commonPrefixes ?? []).map((entry) => entry.prefix);
    const truncated = Boolean(response.isTruncated);
    const nextCursor = truncated ? response.nextContinuationToken : undefined;

    return Object.freeze({
      objects: Object.freeze(objects),
      prefixes: Object.freeze(prefixes),
      ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
      truncated,
    });
  }

  presign(key: string, options?: StoragePresignOptions): string {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    const method = options?.method ?? "GET";
    if (!VALID_PRESIGN_METHODS.has(method)) {
      throw new StorageConfigurationError(`Unsupported presign method "${String(method)}".`);
    }

    const expiresInSeconds = options?.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRES_IN_SECONDS;
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds <= 0) {
      throw new StorageConfigurationError("presign expiresInSeconds must be a positive integer.");
    }

    const presignOptions: Bun.S3FilePresignOptions = {
      method,
      expiresIn: expiresInSeconds,
      ...(options?.acl !== undefined
        ? { acl: options.acl }
        : this.#defaultWriteOptions.acl !== undefined
          ? { acl: this.#defaultWriteOptions.acl }
          : {}),
      ...(options?.contentType === undefined ? {} : { type: options.contentType }),
      ...(options?.contentDisposition === undefined
        ? {}
        : { contentDisposition: options.contentDisposition }),
    };

    return this.#client.presign(normalizedKey, presignOptions);
  }

  /** `Bun.S3Client` 无持久连接句柄；保持幂等以兼容 `StorageDriver.close()` 契约。 */
  close(): void {
    // 外部注入客户端不被触碰，内置无状态客户端亦无需额外清理。
  }

  async #statNormalized(normalizedKey: string): Promise<StorageObjectMetadata | undefined> {
    let stats: S3StatsLike;
    try {
      stats = await this.#client.stat(normalizedKey);
    } catch (error) {
      if (isS3NotFoundError(error)) return undefined;
      throw error;
    }

    return freezeMetadata({
      key: normalizedKey,
      size: stats.size,
      contentType: stats.type || inferContentType(normalizedKey),
      ...(stats.etag ? { etag: stats.etag } : {}),
      ...(stats.lastModified ? { lastModified: stats.lastModified } : {}),
    });
  }

  async #deleteNormalized(normalizedKey: string): Promise<boolean> {
    if (!this.#skipExistenceCheckOnDelete) {
      // S3 DELETE 对不存在对象同样返回成功；默认先检查存在性以严格遵守 StorageDriver 契约。
      const existed = await this.#client.exists(normalizedKey);
      if (!existed) return false;
    }
    await this.#client.delete(normalizedKey);
    return true;
  }

  /** 通过 `file.writer()` 流式分片上传 `ReadableStream`，失败时显式中止分片上传。 */
  async #uploadStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    writeOptions: Bun.S3Options,
  ): Promise<number> {
    const writer = this.#client.file(key, writeOptions).writer(writeOptions);
    const reader = stream.getReader();
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = isUint8Array(value)
          ? value
          : new Uint8Array(
              (value as ArrayBufferView).buffer,
              (value as ArrayBufferView).byteOffset,
              (value as ArrayBufferView).byteLength,
            );
        if (chunk.byteLength > 0) {
          totalBytes += chunk.byteLength;
          await writer.write(chunk);
        }
      }
      await writer.end();
      return totalBytes;
    } catch (error) {
      await reader.cancel(error).catch(() => undefined);
      const abortError = isError(error) ? error : new Error(String(error));
      if (isFunc(writer.abort)) {
        await Promise.resolve(writer.abort(abortError)).catch(() => undefined);
      } else {
        await Promise.resolve(writer.end(abortError)).catch(() => undefined);
      }
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // 忽略已释放锁。
      }
    }
  }
}
