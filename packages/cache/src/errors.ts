/**
 * 稳定错误码集合；发布后不重命名、不复用。`SXC3xxx` 区间归 `@sunx/cache` 专属。
 * 调用方应依据 `error.code` 进行分支判断，不要依赖错误消息文本。
 */
export const CACHE_ERROR_CODES = Object.freeze({
  /** 通用缓存运行时错误（如在已关闭的 Cache/Store 上操作、Singleflight 重入死锁）。 */
  Cache: "SXC3000",
  /** 配置项非法、Store 能力缺失或非法参数值（如非法 TTL、写入 `undefined`）。 */
  Configuration: "SXC3001",
  /** 逻辑 Key、Pattern 或 namespace 格式/长度不合法。 */
  Key: "SXC3002",
  /** 底层 Store（L1/L2）读写删或枚举操作失败。 */
  Store: "SXC3003",
  /** 序列化或反序列化失败。 */
  Serialization: "SXC3004",
  /** 跨实例失效通知器（Notifier）订阅、发布、取消订阅或重连注册失败。 */
  Notifier: "SXC3005",
} as const);

/** `@sunx/cache` 稳定错误码联合类型。 */
export type CacheErrorCode = (typeof CACHE_ERROR_CODES)[keyof typeof CACHE_ERROR_CODES];

/**
 * 所有缓存模块错误的基类；`cause` 保留底层 Store/Serializer/Notifier 抛出的原始异常。
 * 日志输出与异常消息默认不拼接原始业务 Key，避免敏感信息泄露。
 */
export class CacheError extends Error {
  readonly code: CacheErrorCode = CACHE_ERROR_CODES.Cache;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CacheError";
  }
}

/** 配置校验失败、Store 能力不支持或调用参数非法时抛出的错误。 */
export class CacheConfigurationError extends CacheError {
  override readonly code: CacheErrorCode = CACHE_ERROR_CODES.Configuration;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CacheConfigurationError";
  }
}

/** 缓存 Key、Pattern 或 namespace 校验失败时抛出的错误。 */
export class CacheKeyError extends CacheError {
  override readonly code: CacheErrorCode = CACHE_ERROR_CODES.Key;

  constructor(message: string) {
    super(message);
    this.name = "CacheKeyError";
  }
}

/** 底层 Store 操作失败时抛出的错误，携带操作名（`operation`）与层级标识（`store`）。 */
export class CacheStoreError extends CacheError {
  override readonly code: CacheErrorCode = CACHE_ERROR_CODES.Store;

  constructor(
    readonly operation:
      | "get"
      | "set"
      | "del"
      | "has"
      | "getTtl"
      | "delByPattern"
      | "keys"
      | "clear"
      | "close",
    readonly store: string,
    options?: ErrorOptions,
  ) {
    super(`Cache ${operation} failed for store "${store}".`, options);
    this.name = "CacheStoreError";
  }
}

/** 序列化或反序列化失败时抛出的错误。 */
export class CacheSerializationError extends CacheError {
  override readonly code: CacheErrorCode = CACHE_ERROR_CODES.Serialization;

  constructor(
    readonly operation: "serialize" | "deserialize",
    options?: ErrorOptions,
  ) {
    super(`Cache ${operation} failed.`, options);
    this.name = "CacheSerializationError";
  }
}

/** 失效通知器（Notifier）订阅、发布、取消订阅或重连注册失败时抛出的错误。 */
export class CacheNotifierError extends CacheError {
  override readonly code: CacheErrorCode = CACHE_ERROR_CODES.Notifier;

  constructor(
    readonly operation: "subscribe" | "publish" | "unsubscribe" | "reconnect",
    options?: ErrorOptions,
  ) {
    super(`Cache notifier ${operation} failed.`, options);
    this.name = "CacheNotifierError";
  }
}
