import type { StorageAcl } from "../../contracts.ts";
import { StorageConfigurationError } from "../../errors.ts";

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

export function assertClientLike(client: S3ClientLike): void {
  const requiredMethods = ["file", "write", "stat", "exists", "delete", "list", "presign"] as const;
  for (const method of requiredMethods) {
    if (typeof (client as unknown as Record<string, unknown>)[method] !== "function") {
      throw new StorageConfigurationError(`S3StorageDriver client must implement ${method}().`);
    }
  }
}

export function isS3NotFoundError(error: unknown): boolean {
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

export function isS3InvalidRangeError(error: unknown): boolean {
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
