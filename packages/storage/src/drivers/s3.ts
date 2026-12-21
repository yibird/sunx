import type {
  StorageAcl,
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
} from "../contracts.ts";
import {
  assertValidRange,
  bytesToStream,
  freezeMetadata,
  getKnownDataSize,
  isReadableStream,
} from "../data.ts";
import { StorageCapabilityError, StorageConfigurationError } from "../errors.ts";
import {
  DEFAULT_MAX_KEY_LENGTH,
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
} from "../key.ts";
import { normalizeListParams } from "../list.ts";

/** 默认预签名有效期秒数（15 分钟）。 */
const DEFAULT_PRESIGN_EXPIRES_IN_SECONDS = 900;

/** 批量删除默认有界并发数。 */
const DELETE_MANY_CONCURRENCY = 16;

const VALID_PRESIGN_METHODS = new Set<StoragePresignMethod>(["GET", "PUT", "HEAD", "DELETE"]);

/** S3 分片写入句柄最小契约（与 Bun `NetworkSink` 结构兼容）。 */
export interface S3WriterLike {
  write(chunk: string | Uint8Array | ArrayBuffer): number | Promise<number>;
  flush?(): number | Promise<number>;
  abort?(reason?: unknown): void | Promise<void>;
  end(error?: Error): number | Promise<number>;
}

/** S3 `stat()` 返回结构最小契约（与 Bun `S3Stats` 结构兼容）。 */
export interface S3StatsLike {
  readonly size: number;
  readonly lastModified?: Date;
  readonly etag?: string;
  readonly type?: string;
}

/** S3 文件对象最小契约（与 Bun `S3File` 结构兼容）。 */
export interface S3FileLike {
  slice(begin?: number, end?: number, contentType?: string): S3FileLike;
  writer(options?: Bun.S3Options): S3WriterLike;
  stream(): ReadableStream<Uint8Array>;
  exists(): Promise<boolean>;
  stat(): Promise<S3StatsLike>;
  delete(): Promise<void>;
  presign(options?: Bun.S3FilePresignOptions): string;
}

/** S3 列举单项元数据最小契约。 */
export interface S3ListItemLike {
  readonly key: string;
  readonly size?: number;
  readonly eTag?: string;
  readonly lastModified?: string;
}

/** S3 列举响应最小契约（与 Bun `S3ListObjectsResponse` 结构兼容）。 */
export interface S3ListResponseLike {
  readonly contents?: readonly S3ListItemLike[];
  readonly commonPrefixes?: readonly { readonly prefix: string }[];
  readonly isTruncated?: boolean;
  readonly nextContinuationToken?: string;
}

/**
 * S3 客户端最小契约（`Bun.S3Client` 原生实现该接口）。
 * 支持通过 `options.client` 注入共享客户端或零网络单测 Mock。
 */
export interface S3ClientLike {
  file(path: string, options?: Bun.S3Options): S3FileLike;
  write(
    path: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
    options?: Bun.S3Options,
  ): Promise<number>;
  stat(path: string, options?: Bun.S3Options): Promise<S3StatsLike>;
  exists(path: string, options?: Bun.S3Options): Promise<boolean>;
  delete(path: string, options?: Bun.S3Options): Promise<void>;
  list(input?: Bun.S3ListObjectsOptions | null): Promise<S3ListResponseLike>;
  presign(path: string, options?: Bun.S3FilePresignOptions): string;
}

/** `S3StorageDriver` 配置选项。 */
export interface S3StorageDriverOptions {
  /** 驱动标识名，默认 `"s3"`。 */
  readonly name?: string;
  /** 对象键与前缀的最大 UTF-8 字节长度，默认 `1024`。 */
  readonly maxKeyLength?: number;
  /** 注入已有 `Bun.S3Client` 或兼容 Mock 客户端；注入时驱动不拥有其生命周期。 */
  readonly client?: S3ClientLike;
  /** S3 存储桶名（未注入 `client` 时传入 `new Bun.S3Client()`，省略则回退环境变量）。 */
  readonly bucket?: string;
  readonly region?: string;
  readonly endpoint?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly sessionToken?: string;
  readonly virtualHostedStyle?: boolean;
  /** 默认对象 ACL。 */
  readonly acl?: StorageAcl;
  /** 默认存储类型（如 `STANDARD`、`STANDARD_IA`）。 */
  readonly storageClass?: Bun.S3Options["storageClass"];
  /** 分片上传单片字节大小（Bun 默认 5 MiB）。 */
  readonly partSize?: number;
  /** 分片并发上传数（Bun 默认 5）。 */
  readonly queueSize?: number;
  /** 上传失败重试次数（Bun 默认 3）。 */
  readonly retry?: number;
  /** Requester Pays 存储桶确认标记。 */
  readonly requestPayer?: boolean;
  /**
   * 删除前是否跳过额外的 `HEAD` 存在性检查（默认 `false` 以严格返回对象是否原本存在）；
   * 设为 `true` 时直接发送 `DELETE` 并返回 `true`，可将删除请求数减半。
   */
  readonly skipExistenceCheckOnDelete?: boolean;
}

function assertClientLike(client: S3ClientLike): void {
  const requiredMethods = ["file", "write", "stat", "exists", "delete", "list", "presign"] as const;
  for (const method of requiredMethods) {
    if (typeof (client as unknown as Record<string, unknown>)[method] !== "function") {
      throw new StorageConfigurationError(`S3StorageDriver client must implement ${method}().`);
    }
  }
}

function isS3NotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  const code = record.code;
  if (
    code === "NoSuchKey" ||
    code === "NotFound" ||
    code === "ERR_S3_NO_SUCH_KEY" ||
    code === "ENOENT"
  ) {
    return true;
  }
  const name = record.name;
  if (name === "NoSuchKey" || name === "NotFound") return true;
  if (record.status === 404 || record.statusCode === 404) return true;
  const meta = record.$metadata;
  if (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>).httpStatusCode === 404
  ) {
    return true;
  }
  return false;
}

function isS3InvalidRangeError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  if (record.code === "InvalidRange" || record.name === "InvalidRange") return true;
  if (record.status === 416 || record.statusCode === 416) return true;
  const meta = record.$metadata;
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>).httpStatusCode === 416
  );
}

function prependChunkStream(
  firstChunk: Uint8Array,
  reader: {
    read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  },
): ReadableStream<Uint8Array> {
  let sentFirst = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        if (firstChunk.byteLength > 0) {
          controller.enqueue(firstChunk);
          return;
        }
      }
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        controller.close();
        return;
      }
      if (value !== undefined && value.byteLength > 0) {
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
}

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
      (typeof options.name !== "string" || options.name.trim().length === 0)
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
      typeof options.skipExistenceCheckOnDelete !== "boolean"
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
        ArrayBuffer.isView(data) && !(data instanceof Uint8Array)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : data;
      const written = await this.#client.write(normalizedKey, payload, writeOptions);
      size = typeof written === "number" && written >= 0 ? written : (getKnownDataSize(data) ?? 0);
    }

    return freezeMetadata({
      key: normalizedKey,
      size,
      contentType,
      lastModified: new Date(),
    });
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    assertValidRange(options?.range);

    let targetFile = this.#client.file(normalizedKey);
    if (options?.range !== undefined) {
      const { start, end } = options.range;
      // 对明确空范围直接返回空流，避免触发非法 S3 Range 请求。
      if (end !== undefined && start === end) {
        return Object.freeze({
          body: bytesToStream(new Uint8Array(0)),
          metadata: freezeMetadata({
            key: normalizedKey,
            size: 0,
            contentType: inferContentType(normalizedKey),
          }),
        });
      }
      targetFile = end === undefined ? targetFile.slice(start) : targetFile.slice(start, end);
    }

    // 单次 GET 往返：直接消费流首块以识别 404/NoSuchKey，避免先发 HEAD 再发 GET。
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
        return Object.freeze({
          body: bytesToStream(new Uint8Array(0)),
          metadata: freezeMetadata({
            key: normalizedKey,
            size: 0,
            contentType: inferContentType(normalizedKey),
          }),
        });
      }
      throw error;
    }

    if (first.done) {
      reader.releaseLock();
      return Object.freeze({
        body: bytesToStream(new Uint8Array(0)),
        metadata: freezeMetadata({
          key: normalizedKey,
          size: 0,
          contentType: inferContentType(normalizedKey),
        }),
      });
    }

    const firstChunk = first.value ?? new Uint8Array(0);
    return Object.freeze({
      body: prependChunkStream(firstChunk, reader),
      metadata: freezeMetadata({
        key: normalizedKey,
        size: firstChunk.byteLength,
        contentType: inferContentType(normalizedKey),
      }),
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
        const chunk =
          value instanceof Uint8Array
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
      const abortError = error instanceof Error ? error : new Error(String(error));
      if (typeof writer.abort === "function") {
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
