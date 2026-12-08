import type { StorageOperation } from "./contracts.ts";

/**
 * 稳定错误码；发布后不重命名、不复用。`SXT7xxx` 归 `@sunx/storage`。
 * 调用方应使用 `code` 或 `instanceof` 分类，不要解析消息文本。
 */
export const STORAGE_ERROR_CODES = Object.freeze({
  Storage: "SXT7000",
  Configuration: "SXT7001",
  Key: "SXT7002",
  NotFound: "SXT7003",
  Driver: "SXT7004",
  Capability: "SXT7005",
  SizeLimit: "SXT7006",
  Closed: "SXT7007",
} as const);

/** `@sunx/storage` 全部错误码联合类型。 */
export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[keyof typeof STORAGE_ERROR_CODES];

/** 所有存储模块错误的基类；`cause` 保留底层驱动或序列化错误。 */
export class StorageError extends Error {
  readonly code: StorageErrorCode = STORAGE_ERROR_CODES.Storage;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageError";
  }
}

/** 配置参数、磁盘名或驱动实例不合法时抛出。 */
export class StorageConfigurationError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.Configuration;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageConfigurationError";
  }
}

/** 对象 Key 或前缀非法、包含目录穿越/控制字符或超长时抛出。 */
export class StorageKeyError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.Key;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageKeyError";
  }
}

/** `getOrThrow` / `copy` / `move` 等要求对象存在但目标缺失时抛出。 */
export class StorageNotFoundError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.NotFound;

  constructor(
    readonly key: string,
    options?: ErrorOptions,
  ) {
    super(`Storage object "${key}" was not found.`, options);
    this.name = "StorageNotFoundError";
  }
}

/** 底层驱动 I/O 或网络操作失败时抛出，保留 `operation`、`driver` 与 `cause`。 */
export class StorageDriverError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.Driver;

  constructor(
    readonly operation: StorageOperation,
    readonly driver: string,
    options?: ErrorOptions,
  ) {
    super(`Storage ${operation} failed for driver "${driver}".`, options);
    this.name = "StorageDriverError";
  }
}

/** 驱动不支持所请求能力（例如未配置 `presign`）时抛出。 */
export class StorageCapabilityError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.Capability;

  constructor(
    readonly capability: string,
    readonly driver: string,
    options?: ErrorOptions,
  ) {
    super(`Storage driver "${driver}" does not support capability "${capability}".`, options);
    this.name = "StorageCapabilityError";
  }
}

/** 写入对象超过 `maxObjectSize` 或内存驱动容量/数量上限时抛出。 */
export class StorageSizeLimitError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.SizeLimit;

  constructor(
    readonly maxBytes: number,
    readonly actualBytes?: number,
    options?: ErrorOptions,
  ) {
    super(
      actualBytes === undefined
        ? `Storage size limit exceeded (limit: ${maxBytes}).`
        : `Storage size limit exceeded (actual: ${actualBytes}, limit: ${maxBytes}).`,
      options,
    );
    this.name = "StorageSizeLimitError";
  }
}

/** 在已关闭的 `Storage` 或 `StorageManager` 上执行操作时抛出。 */
export class StorageClosedError extends StorageError {
  override readonly code: StorageErrorCode = STORAGE_ERROR_CODES.Closed;

  constructor(message = "Storage is closed.", options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageClosedError";
  }
}
