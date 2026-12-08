/**
 * 稳定错误码；发布后不重命名、不复用。`SXI10xxx` 归 `@sunx/idempotency`。
 * 调用方应使用 `code` 或 `instanceof` 判断错误，不要匹配消息文本。
 */
export const IDEMPOTENCY_ERROR_CODES = Object.freeze({
  Idempotency: "SXI10000",
  Configuration: "SXI10001",
  KeyMissing: "SXI10002",
  InvalidKey: "SXI10003",
  Conflict: "SXI10004",
  PayloadMismatch: "SXI10005",
  Store: "SXI10006",
  Closed: "SXI10007",
  ResponseTooLarge: "SXI10008",
} as const);

/** `@sunx/idempotency` 全部错误码联合类型。 */
export type IdempotencyErrorCode =
  (typeof IDEMPOTENCY_ERROR_CODES)[keyof typeof IDEMPOTENCY_ERROR_CODES];

/** 所有幂等模块错误的基类；`cause` 保留底层存储或协议异常。 */
export class IdempotencyError extends Error {
  readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.Idempotency;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IdempotencyError";
  }
}

/** 配置选项、TTL、装饰器参数或存储实例不合法时抛出。 */
export class IdempotencyConfigurationError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.Configuration;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IdempotencyConfigurationError";
  }
}

/** 强制要求幂等键但请求未提供（或自定义键解析返回空值）时抛出。 */
export class IdempotencyKeyMissingError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.KeyMissing;
  /** 缺失的请求头名称（当通过请求头提取键时提供）。 */
  readonly header?: string;

  constructor(
    message = "Idempotency key is required.",
    options?: ErrorOptions & { readonly header?: string },
  ) {
    super(message, options);
    this.name = "IdempotencyKeyMissingError";
    if (options?.header !== undefined) {
      this.header = options.header;
    }
  }
}

/** 幂等键为空白、超长或包含控制字符（如 `\r`、`\n`、`\0`）时抛出。 */
export class IdempotencyKeyError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.InvalidKey;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IdempotencyKeyError";
  }
}

/** 并发重复请求命中仍在处理中的记录，或在 `lock-only` 模式下命中已完成记录时抛出。 */
export class IdempotencyConflictError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.Conflict;
  /** 触发冲突的幂等键。 */
  readonly key: string;
  /** 冲突原因：`"in-flight"` 表示首个请求仍在执行；`"completed"` 表示 `lock-only` 模式下已完成。 */
  readonly reason: "in-flight" | "completed";

  constructor(
    key: string,
    reason: "in-flight" | "completed" = "in-flight",
    message?: string,
    options?: ErrorOptions,
  ) {
    super(
      message ??
        (reason === "in-flight"
          ? `A request with idempotency key "${key}" is currently in progress.`
          : `A request with idempotency key "${key}" has already been completed.`),
      options,
    );
    this.name = "IdempotencyConflictError";
    this.key = key;
    this.reason = reason;
  }
}

/** 相同幂等键对应了不同的请求参数/指纹时抛出（防止客户端误复用 Key 导致静默错误）。 */
export class IdempotencyPayloadMismatchError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.PayloadMismatch;
  /** 触发指纹冲突的幂等键。 */
  readonly key: string;

  constructor(key: string, message?: string, options?: ErrorOptions) {
    super(
      message ??
        `Idempotency key "${key}" was already used with a different request payload or fingerprint.`,
      options,
    );
    this.name = "IdempotencyPayloadMismatchError";
    this.key = key;
  }
}

/** 底层幂等存储（如 Redis 或自定义 Store）读写失败时抛出。 */
export class IdempotencyStoreError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.Store;
  /** 发生异常的存储名称（如 `"redis"`、`"memory"`）。 */
  readonly store: string;
  /** 失败的存储操作名（如 `"acquire"`、`"complete"`、`"release"`、`"extend"`）。 */
  readonly operation: string;

  constructor(store: string, operation: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IdempotencyStoreError";
    this.store = store;
    this.operation = operation;
  }
}

/** 在已关闭的 `IdempotencyService` 或 `IdempotencyStore` 上执行操作时抛出。 */
export class IdempotencyClosedError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.Closed;

  constructor(message = "Idempotency service or store is closed.", options?: ErrorOptions) {
    super(message, options);
    this.name = "IdempotencyClosedError";
  }
}

/** 响应体超过 `maxResponseBytes` 且配置 `onResponseTooLarge: "error"` 时抛出。 */
export class IdempotencyResponseTooLargeError extends IdempotencyError {
  override readonly code: IdempotencyErrorCode = IDEMPOTENCY_ERROR_CODES.ResponseTooLarge;
  /** 实际响应体字节数。 */
  readonly size: number;
  /** 允许缓存的最大字节数。 */
  readonly maxBytes: number;

  constructor(size: number, maxBytes: number, message?: string, options?: ErrorOptions) {
    super(
      message ??
        `Response body size (${size} bytes) exceeds idempotency maxResponseBytes (${maxBytes} bytes).`,
      options,
    );
    this.name = "IdempotencyResponseTooLargeError";
    this.size = size;
    this.maxBytes = maxBytes;
  }
}
