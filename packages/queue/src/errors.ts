/**
 * `@sunx/queue` 稳定错误码段（`SXQ8000`–`SXQ8999`）。
 * 发布后不重命名、不复用；调用方应优先按 `code` 或 `instanceof` 分支，而非匹配消息文本。
 */
export const QUEUE_ERROR_CODES = Object.freeze({
  Queue: "SXQ8000",
  Configuration: "SXQ8001",
  Definition: "SXQ8002",
  Driver: "SXQ8003",
  Serialization: "SXQ8004",
  Capability: "SXQ8005",
  Timeout: "SXQ8006",
  NotFound: "SXQ8007",
  Stopped: "SXQ8008",
  DuplicateProcessor: "SXQ8009",
} as const);

/** `@sunx/queue` 稳定错误码联合类型。 */
export type QueueErrorCode = (typeof QUEUE_ERROR_CODES)[keyof typeof QUEUE_ERROR_CODES];

/** 队列错误基类。 */
export class QueueError extends Error {
  readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Queue;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 模块或驱动配置非法时抛出。 */
export class QueueConfigurationError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Configuration;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 装饰器、队列名、任务名或处理器定义非法时抛出。 */
export class QueueDefinitionError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Definition;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** `QueueDriverError` 构造上下文选项。 */
export interface QueueDriverErrorOptions extends ErrorOptions {
  readonly driver?: string;
  readonly operation?: string;
  readonly queue?: string;
}

/** 底层队列驱动在入队、消费、确认或连接管理时失败。 */
export class QueueDriverError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Driver;
  readonly driver?: string;
  readonly operation?: string;
  readonly queue?: string;

  constructor(message: string, options?: QueueDriverErrorOptions) {
    super(message, options);
    this.driver = options?.driver;
    this.operation = options?.operation;
    this.queue = options?.queue;
  }
}

/** 任务负载序列化或反序列化失败时抛出。 */
export class QueueSerializationError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Serialization;

  constructor(
    readonly operation: "serialize" | "deserialize",
    message?: string,
    options?: ErrorOptions,
  ) {
    super(message ?? `Failed to ${operation} queue job payload.`, options);
  }
}

/** 当前驱动不支持所请求的能力（如 `delay`、`priority`、`jobLookup`、`deduplication` 等）时立即抛出。 */
export class QueueCapabilityError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Capability;

  constructor(
    readonly driver: string,
    readonly capability: string,
    readonly queue?: string,
  ) {
    const scope = queue ? ` for queue "${queue}"` : "";
    super(`Queue driver "${driver}" does not support capability "${capability}"${scope}.`);
  }
}

/** 任务执行超过超时阈值时构造，并同时作为 `job.signal.reason` 传递给协作处理器。 */
export class QueueTimeoutError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Timeout;

  constructor(
    readonly queue: string,
    readonly jobId: string,
    readonly timeout: number,
  ) {
    super(`Job "${jobId}" on queue "${queue}" timed out after ${timeout}ms.`);
  }
}

/** 指定的队列或任务不存在时抛出。 */
export class QueueNotFoundError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.NotFound;

  constructor(
    readonly queue: string,
    readonly jobId?: string,
  ) {
    super(
      jobId === undefined
        ? `Queue "${queue}" was not found.`
        : `Job "${jobId}" was not found on queue "${queue}".`,
    );
  }
}

/** 管理器或驱动处于停止中/已停止状态时尝试入队或启动消费。 */
export class QueueStoppedError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.Stopped;

  constructor(message = "The queue manager is stopping or stopped.") {
    super(message);
  }
}

/** 同一队列的同一任务名重复注册处理器时抛出。 */
export class DuplicateProcessorError extends QueueError {
  override readonly code: QueueErrorCode = QUEUE_ERROR_CODES.DuplicateProcessor;

  constructor(
    readonly queue: string,
    readonly jobName: string,
  ) {
    super(`Processor for queue "${queue}" and job "${jobName}" is already registered.`);
  }
}

/**
 * 不可恢复任务异常：抛出该错误（或任意带有 `{ unrecoverable: true }` 标记的错误对象）时，
 * 重试循环将立即跳过剩余重试次数，直接将任务标记为失败并投递至死信队列（若驱动支持 DLQ）。
 */
export class UnrecoverableJobError extends QueueError {
  readonly unrecoverable = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 判断异常是否声明为不可恢复失败（`UnrecoverableJobError` 或 `{ unrecoverable: true }`）。 */
export function isUnrecoverableError(error: unknown): boolean {
  if (error instanceof UnrecoverableJobError) return true;
  if (typeof error === "object" && error !== null && "unrecoverable" in error) {
    return (error as { unrecoverable?: unknown }).unrecoverable === true;
  }
  return false;
}
