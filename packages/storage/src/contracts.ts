/**
 * `@sunxjs/storage` 公共契约定义：写入数据、对象元数据、读取范围、驱动接口与观测模型。
 */

/** 支持写入的对象负载类型。 */
export type StorageData =
  | string
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream<Uint8Array>;

/** 对象存储访问控制列表（与 S3 ACL 语义一致）。 */
export type StorageAcl =
  | "private"
  | "public-read"
  | "public-read-write"
  | "aws-exec-read"
  | "authenticated-read"
  | "bucket-owner-read"
  | "bucket-owner-full-control"
  | "log-delivery-write";

/** 对象元数据（返回时已冻结）。 */
export interface StorageObjectMetadata {
  /** 对象逻辑 Key（在驱动层为物理 Key，经 `Storage` 返回时已剥离命名空间前缀）。 */
  readonly key: string;
  /** 对象总字节大小（非负整数）。 */
  readonly size: number;
  /** MIME 内容类型（例如 `application/json; charset=utf-8`、`image/png`）。 */
  readonly contentType?: string;
  /** 实体标签（ETag），用于内容比对或条件请求。 */
  readonly etag?: string;
  /** 最后修改时间。 */
  readonly lastModified?: Date;
  /** 可选自定义键值元数据。 */
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/**
 * 字节范围读取选项（与 `Blob.slice` / `Uint8Array.subarray` 语义一致）：
 * `start` 为起始偏移（含，从 0 开始），`end` 为结束偏移（不含）；省略 `end` 则读至末尾。
 */
export interface StorageRange {
  readonly start: number;
  readonly end?: number;
}

/** `put()` 写入选项。 */
export interface StoragePutOptions {
  /** 显式指定 MIME 类型；省略时按扩展名自动推断。 */
  readonly contentType?: string;
  /** 响应下载时的 `Content-Disposition` 头（例如 `attachment; filename="a.pdf"`）。 */
  readonly contentDisposition?: string;
  /** 对象的 `Content-Encoding` 头（例如 `gzip`）。 */
  readonly contentEncoding?: string;
  /** 可选缓存控制头（由支持的驱动透传或保存）。 */
  readonly cacheControl?: string;
  /** 对象访问控制列表（主要供 S3 兼容驱动使用）。 */
  readonly acl?: StorageAcl;
  /** 自定义键值元数据。 */
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** `get()` 及便捷读取方法的选项。 */
export interface StorageGetOptions {
  /** 可选字节范围读取。 */
  readonly range?: StorageRange;
}

/** `copy()` / `move()` 选项。 */
export interface StorageCopyOptions {
  /** 覆盖目标对象的 MIME 类型。 */
  readonly contentType?: string;
  /** 覆盖目标对象的 `Content-Disposition` 头。 */
  readonly contentDisposition?: string;
  /** 覆盖目标对象的 `Content-Encoding` 头。 */
  readonly contentEncoding?: string;
  /** 覆盖目标对象的 ACL。 */
  readonly acl?: StorageAcl;
  /** 覆盖目标对象的自定义元数据。 */
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** `list()` 分页列举选项。 */
export interface StorageListOptions {
  /** 仅返回以该前缀开头的对象（可含尾斜杠以限定目录边界）。 */
  readonly prefix?: string;
  /** 分组分隔符（通常为 `"/"`），用于将更深层级折叠进 `prefixes`。 */
  readonly delimiter?: string;
  /** 单页返回的最大条目数（正整数，默认 1000）。 */
  readonly limit?: number;
  /** 上一页返回的分页游标。 */
  readonly cursor?: string;
}

/** `list()` 分页列举结果。 */
export interface StorageListResult {
  /** 当前页匹配的对象元数据列表。 */
  readonly objects: readonly StorageObjectMetadata[];
  /** 指定 `delimiter` 时折叠出的公共前缀列表。 */
  readonly prefixes: readonly string[];
  /** 若仍有下一页，返回下一页游标。 */
  readonly cursor?: string;
  /** 是否被截断（存在更多结果）。 */
  readonly truncated: boolean;
}

/** 预签名 URL 支持的 HTTP 方法。 */
export type StoragePresignMethod = "GET" | "PUT" | "HEAD" | "DELETE";

/** `presign()` 预签名 URL 选项。 */
export interface StoragePresignOptions {
  /** 允许的 HTTP 方法，默认 `"GET"`。 */
  readonly method?: StoragePresignMethod;
  /** 有效期秒数，默认 900（15 分钟）。 */
  readonly expiresInSeconds?: number;
  /** 约束上传或下载时的 `Content-Type`。 */
  readonly contentType?: string;
  /** 约束下载时的 `Content-Disposition`。 */
  readonly contentDisposition?: string;
  /** 约束上传时的 ACL。 */
  readonly acl?: StorageAcl;
}

/** `get()` 读取结果：包含可读字节流与对象元数据。 */
export interface StorageReadResult {
  readonly body: ReadableStream<Uint8Array>;
  readonly metadata: StorageObjectMetadata;
}

/**
 * 底层存储驱动极简契约。
 * 实现方负责将物理 Key 持久化至具体后端；前缀隔离、大小上限和旁路观测由 `Storage` 门面统一处理。
 */
export interface StorageDriver {
  /** 驱动稳定标识名（用于错误诊断与观测指标）。 */
  readonly name: string;
  /** 写入或覆盖对象，返回对象元数据。 */
  put(key: string, data: StorageData, options?: StoragePutOptions): Promise<StorageObjectMetadata>;
  /** 读取对象流与元数据；不存在返回 `undefined`。 */
  get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined>;
  /** 查询对象元数据；不存在返回 `undefined`。 */
  stat(key: string): Promise<StorageObjectMetadata | undefined>;
  /** 判断对象是否存在。 */
  exists(key: string): Promise<boolean>;
  /** 删除单个对象；若对象原本存在且已删除返回 `true`，否则返回 `false`。 */
  delete(key: string): Promise<boolean>;
  /** 可选原生批量删除，返回实际删除数量；未实现时由 `Storage` 自动回退逐个删除。 */
  deleteMany?(keys: readonly string[]): Promise<number>;
  /** 可选原生复制；未实现时由 `Storage` 自动以流式 `get + put` 回退。 */
  copy?(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata>;
  /** 按前缀、分隔符与游标分页列举对象。 */
  list(options?: StorageListOptions): Promise<StorageListResult>;
  /** 可选预签名 URL 生成；不支持时省略或抛出 `StorageCapabilityError`。 */
  presign?(key: string, options?: StoragePresignOptions): string | Promise<string>;
  /** 可选资源释放钩子；需保持幂等。 */
  close?(): Promise<void> | void;
}

/** 公共 API 操作名（用于错误分类与观测）。 */
export type StorageOperation =
  | "put"
  | "get"
  | "stat"
  | "exists"
  | "delete"
  | "deleteMany"
  | "copy"
  | "move"
  | "list"
  | "presign"
  | "close";

/** 操作观测结果分类。 */
export type StorageOperationOutcome = "success" | "miss" | "error";

/** 单次公共存储操作的只读观测记录（默认不包含原始业务 Key，避免高基数与敏感信息泄露）。 */
export interface StorageObservation {
  readonly operation: StorageOperation;
  readonly driver: string;
  readonly outcome: StorageOperationOutcome;
  readonly durationMs: number;
  readonly bytes?: number;
  readonly error?: unknown;
}

/** 公共存储操作观测器接口（适配 Metrics / Tracing）。 */
export interface StorageObserver {
  onOperation?(observation: StorageObservation): void | Promise<void>;
}
