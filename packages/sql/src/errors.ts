/**
 * 所有 SQL 模块错误的基类；`cause` 保留底层 `Bun.SQL` 异常。
 * 调用方应使用 `instanceof` 区分具体错误类型，不要解析消息文本。
 */
export class SqlError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 连接配置、URL、连接名或模块参数不合法时抛出。 */
export class SqlConfigurationError extends SqlError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 数据库连接建立、启动校验或关闭失败时抛出，保留 `connectionName` 与 `cause`。 */
export class SqlConnectionError extends SqlError {
  constructor(
    readonly connectionName: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** 在已关闭的 `SqlManager` 上执行校验等受管操作时抛出。 */
export class SqlClosedError extends SqlError {
  constructor(
    readonly connectionName: string,
    message = `SQL connection "${connectionName}" is closed.`,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
