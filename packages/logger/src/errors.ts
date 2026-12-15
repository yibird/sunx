/** `@sunxjs/logger` 统一错误基类；暴露标准错误语义与底层 `cause`。 */
export class LoggerError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
  }
}

/** 日志配置错误（非法日志级别、轮转参数、空路径或非法脱敏配置）。 */
export class LoggerConfigurationError extends LoggerError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
  }
}

/** 传输器 I/O、轮转或刷盘错误。 */
export class LoggerTransportError extends LoggerError {
  readonly transport?: string;

  constructor(
    message: string,
    options?: { readonly transport?: string; readonly cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.transport = options?.transport;
  }
}

/** 对已关闭的日志传输器执行受限操作时抛出的错误。 */
export class LoggerClosedError extends LoggerError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
  }
}
