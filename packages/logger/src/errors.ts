/**
 * `@sunx/logger` 机器可读错误码表（编号段：`SXL1000`–`SXL1999`，见根目录 `design/conventions.md`）。
 * 已发布编号永久保留，不重命名、不复用。
 */
export const LOGGER_ERROR_CODES = {
  /** 日志配置、级别、路径或轮转选项非法。 */
  Configuration: "SXL1000",
  /** 传输器写入、刷盘、轮转或关闭过程中发生故障。 */
  Transport: "SXL1001",
  /** 尝试对已关闭的传输器执行受限显式操作。 */
  Closed: "SXL1002",
} as const;

export type LoggerErrorCode = (typeof LOGGER_ERROR_CODES)[keyof typeof LOGGER_ERROR_CODES];

/** `@sunx/logger` 统一错误基类；暴露稳定的只读 `code` 字段与底层 `cause`。 */
export class LoggerError extends Error {
  readonly code: LoggerErrorCode;

  constructor(code: LoggerErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
  }
}

/** 日志配置错误（非法日志级别、轮转参数、空路径或非法脱敏配置）。 */
export class LoggerConfigurationError extends LoggerError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(LOGGER_ERROR_CODES.Configuration, message, options);
  }
}

/** 传输器 I/O、轮转或刷盘错误。 */
export class LoggerTransportError extends LoggerError {
  readonly transport?: string;

  constructor(
    message: string,
    options?: { readonly transport?: string; readonly cause?: unknown },
  ) {
    super(LOGGER_ERROR_CODES.Transport, message, { cause: options?.cause });
    this.transport = options?.transport;
  }
}

/** 对已关闭的日志传输器执行受限操作时抛出的错误。 */
export class LoggerClosedError extends LoggerError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(LOGGER_ERROR_CODES.Closed, message, options);
  }
}
