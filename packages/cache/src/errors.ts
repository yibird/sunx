/**
 * 所有缓存模块错误的基类；`cause` 保留底层 Store/Serializer/Notifier 抛出的原始异常。
 * 调用方应使用 `instanceof` 区分具体错误类型，不要依赖错误消息文本。
 * 日志输出与异常消息默认不拼接原始业务 Key，避免敏感信息泄露。
 */
export class CacheError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CacheError";
  }
}

/** 配置校验失败、Store 能力不支持或调用参数非法时抛出的错误。 */
export class CacheConfigurationError extends CacheError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CacheConfigurationError";
  }
}

/** 缓存 Key、Pattern 或 namespace 校验失败时抛出的错误。 */
export class CacheKeyError extends CacheError {
  constructor(message: string) {
    super(message);
    this.name = "CacheKeyError";
  }
}

/** 底层 Store 操作失败时抛出的错误，携带操作名（`operation`）与层级标识（`store`）。 */
export class CacheStoreError extends CacheError {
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
  constructor(
    readonly operation: "subscribe" | "publish" | "unsubscribe" | "reconnect",
    options?: ErrorOptions,
  ) {
    super(`Cache notifier ${operation} failed.`, options);
    this.name = "CacheNotifierError";
  }
}
