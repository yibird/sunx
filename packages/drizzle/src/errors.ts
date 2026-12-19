import { DrizzleQueryError } from "drizzle-orm/errors";

/**
 * `@sunxjs/drizzle` 领域异常基类。
 * 遵循 `design/conventions.md`：`name` 固定为类名（`new.target.name`）。
 */
export class DrizzleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 模块选项、数据源或驱动配置非法时抛出。 */
export class DrizzleConfigurationError extends DrizzleError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 当前应用中未找到指定名称的 Drizzle 数据库时抛出。 */
export class DrizzleDatabaseNotFoundError extends DrizzleError {
  readonly connection: string;

  constructor(connection: string, message?: string, options?: ErrorOptions) {
    super(
      message ??
        `Drizzle database "${connection}" is not registered in this application. Register it with DrizzleModule.forRoot({ name: "${connection}", ... }).`,
      options,
    );
    this.connection = connection;
  }
}

/** 事务传播、配置或异步 `bun:sqlite` 事务违规时抛出。 */
export class DrizzleTransactionError extends DrizzleError {
  readonly connection?: string;

  constructor(message: string, options?: ErrorOptions & { readonly connection?: string }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.connection !== undefined) {
      this.connection = options.connection;
    }
  }
}

/** 在已提交或回滚的事务上下文上继续调用受限操作（如 `afterCommit()`）时抛出。 */
export class TransactionFinishedError extends DrizzleTransactionError {
  constructor(
    message = "The transaction has already finished (committed or rolled back).",
    options?: ErrorOptions & { readonly connection?: string },
  ) {
    super(message, options);
  }
}

/** 在没有活跃 `Bun.SQL` 事务（或处于 `bun:sqlite`）时调用 `host.sql` / `bunSqlOf()` 时抛出。 */
export class NoTransactionError extends DrizzleTransactionError {
  constructor(
    message = "No active Bun.SQL transaction is available in the current context.",
    options?: ErrorOptions & { readonly connection?: string },
  ) {
    super(message, options);
  }
}

/** `bun:sqlite` 单连接排队等待超过 `acquireTimeout` 时抛出。 */
export class AcquireTimeoutError extends DrizzleTransactionError {
  override readonly connection: string;
  readonly timeoutMs: number;

  constructor(connection: string, timeoutMs: number, message?: string) {
    super(
      message ??
        `Timed out after ${timeoutMs}ms waiting to acquire the bun:sqlite transaction turn for database "${connection}".`,
      { connection },
    );
    this.connection = connection;
    this.timeoutMs = timeoutMs;
  }
}

/** 对已关闭的数据库资源执行操作时抛出。 */
export class DrizzleClosedError extends DrizzleError {
  readonly connection?: string;

  constructor(
    message = "Drizzle database is closed.",
    options?: ErrorOptions & { readonly connection?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.connection !== undefined) {
      this.connection = options.connection;
    }
  }
}

export type SqlErrorKind =
  "unique" | "foreignKey" | "missingReference" | "notNull" | "check" | "invalidValue" | "conflict";

/**
 * 识别 `DrizzleQueryError`（及其底层 `Bun.SQL` / `bun:sqlite` / `pg` / `mysql2` 错误原因），
 * 归类为稳定的语义错误类别，供业务与 HTTP 错误过滤器映射 `409` / `422` / `400`。
 */
export function classifySqlError(error: unknown): SqlErrorKind | undefined {
  const root =
    error instanceof DrizzleQueryError && error.cause !== undefined ? error.cause : error;
  if (!root || typeof root !== "object") return undefined;

  const record = root as {
    readonly code?: unknown;
    readonly errno?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  const code = typeof record.code === "string" ? record.code : undefined;
  const errno = typeof record.errno === "number" ? record.errno : undefined;
  const message = typeof record.message === "string" ? record.message : "";

  // PostgreSQL SQLSTATE
  if (code === "23505") return "unique";
  if (code === "23503") {
    return /is not present in table/i.test(message) ? "missingReference" : "foreignKey";
  }
  if (code === "23502") return "notNull";
  if (code === "23514") return "check";
  if (code === "22P02" || code === "22001" || code === "22003" || code === "22007") {
    return "invalidValue";
  }
  if (code === "40001" || code === "40P01") return "conflict";

  // MySQL / MariaDB
  if (errno === 1062 || code === "ER_DUP_ENTRY") return "unique";
  if (errno === 1451 || code === "ER_ROW_IS_REFERENCED_2") return "foreignKey";
  if (errno === 1452 || code === "ER_NO_REFERENCED_ROW_2") return "missingReference";
  if (errno === 1048 || code === "ER_BAD_NULL_ERROR") return "notNull";
  if (errno === 3819 || code === "ER_CHECK_CONSTRAINT_VIOLATED") return "check";
  if (errno === 1213 || code === "ER_LOCK_DEADLOCK") return "conflict";
  if (errno === 1406 || errno === 1264 || errno === 1366) return "invalidValue";

  // SQLite / bun:sqlite
  if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
    return "unique";
  }
  if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") return "foreignKey";
  if (code === "SQLITE_CONSTRAINT_NOTNULL") return "notNull";
  if (code === "SQLITE_CONSTRAINT_CHECK") return "check";
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return "conflict";

  // Message fallback for wrapped SQLite errors
  if (/UNIQUE constraint failed/i.test(message)) return "unique";
  if (/FOREIGN KEY constraint failed/i.test(message)) return "foreignKey";
  if (/NOT NULL constraint failed/i.test(message)) return "notNull";
  if (/CHECK constraint failed/i.test(message)) return "check";

  if (record.cause !== undefined && record.cause !== root) {
    return classifySqlError(record.cause);
  }
  return undefined;
}
