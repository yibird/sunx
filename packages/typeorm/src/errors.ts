const TRANSACTION_FINISHED_BRAND = Symbol.for("sunx:tx:finished");
const ACQUIRE_TIMEOUT_BRAND = Symbol.for("sunx:tx:acquire-timeout");

/**
 * `@sunxjs/typeorm` 领域异常基类。
 * 遵循 `design/conventions.md`：`name` 固定为类名（`new.target.name`），
 * 调用方应通过 `instanceof` 与结构化字段分支，不要匹配错误消息文本。
 */
export class TypeOrmError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 模块、连接选项、实体或装饰器配置非法时抛出。 */
export class TypeOrmConfigurationError extends TypeOrmError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 未在当前应用中找到指定名称的 TypeORM `DataSource` 时抛出。 */
export class TypeOrmDataSourceNotFoundError extends TypeOrmError {
  readonly dataSource: string;

  constructor(dataSource: string, message?: string, options?: ErrorOptions) {
    super(
      message ??
        `TypeORM DataSource "${dataSource}" is not registered in this application. Register it with TypeOrmModule.forRoot({ name: "${dataSource}", ... }).`,
      options,
    );
    this.dataSource = dataSource;
  }
}

/** `DataSource.initialize()` 在耗尽重试次数后仍失败时抛出。 */
export class TypeOrmInitializationError extends TypeOrmError {
  readonly dataSource: string;
  readonly attempts: number;

  constructor(dataSource: string, attempts: number, message?: string, options?: ErrorOptions) {
    super(
      message ??
        `Failed to initialize TypeORM DataSource "${dataSource}" after ${attempts} attempt(s).`,
      options,
    );
    this.dataSource = dataSource;
    this.attempts = attempts;
  }
}

/** 事务传播、隔离级别或上下文约束违规时抛出。 */
export class TypeOrmTransactionError extends TypeOrmError {
  readonly dataSource?: string;

  constructor(message: string, options?: ErrorOptions & { readonly dataSource?: string }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.dataSource !== undefined) {
      this.dataSource = options.dataSource;
    }
  }
}

/** 对已经提交或回滚的事务上下文（如 `host.afterCommit()` 或已结束的事务 `EntityManager`）继续操作时抛出。 */
export class TransactionFinishedError extends TypeOrmTransactionError {
  constructor(
    message = "The transaction has already finished (committed or rolled back).",
    options?: ErrorOptions & { readonly dataSource?: string },
  ) {
    super(message, options);
    Object.defineProperty(this, TRANSACTION_FINISHED_BRAND, { value: true, enumerable: false });
  }
}

/** SQLite 单连接串行排队等待超过 `acquireTimeout` 时抛出。 */
export class AcquireTimeoutError extends TypeOrmTransactionError {
  override readonly dataSource: string;
  readonly timeoutMs: number;

  constructor(dataSource: string, timeoutMs: number, message?: string) {
    super(
      message ??
        `Timed out after ${timeoutMs}ms waiting to acquire the SQLite connection turn for DataSource "${dataSource}".`,
      { dataSource },
    );
    this.dataSource = dataSource;
    this.timeoutMs = timeoutMs;
    Object.defineProperty(this, ACQUIRE_TIMEOUT_BRAND, { value: true, enumerable: false });
  }
}

/** 对已销毁的托管资源执行受限操作时抛出。 */
export class TypeOrmClosedError extends TypeOrmError {
  readonly dataSource?: string;

  constructor(
    message = "TypeORM DataSource is closed.",
    options?: ErrorOptions & { readonly dataSource?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.dataSource !== undefined) {
      this.dataSource = options.dataSource;
    }
  }
}
