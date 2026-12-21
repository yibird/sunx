const TRANSACTION_FINISHED_BRAND = Symbol.for("sunx:tx:finished");

/**
 * `@sunxjs/prisma` 领域异常基类。
 * 遵循 `design/conventions.md`：`name` 固定为类名（`new.target.name`）。
 */
export class PrismaError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 模块选项、数据源或 target 配置非法时抛出。 */
export class PrismaConfigurationError extends PrismaError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 当前应用中未找到指定名称的 Prisma 客户端时抛出。 */
export class PrismaClientNotFoundError extends PrismaError {
  readonly connection: string;

  constructor(connection: string, message?: string, options?: ErrorOptions) {
    super(
      message ??
        `Prisma client "${connection}" is not registered in this application. Register it with PrismaModule.forRoot({ name: "${connection}", ... }).`,
      options,
    );
    this.connection = connection;
  }
}

/** 事务传播、配置或装饰器使用违规时抛出。 */
export class PrismaTransactionError extends PrismaError {
  readonly connection?: string;

  constructor(message: string, options?: ErrorOptions & { readonly connection?: string }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.connection !== undefined) {
      this.connection = options.connection;
    }
  }
}

/** 在已提交或回滚的事务上下文上继续调用受限操作（如 `afterCommit()`）时抛出。 */
export class TransactionFinishedError extends PrismaTransactionError {
  constructor(
    message = "The transaction has already finished (committed or rolled back).",
    options?: ErrorOptions & { readonly connection?: string },
  ) {
    super(message, options);
    Object.defineProperty(this, TRANSACTION_FINISHED_BRAND, { value: true, enumerable: false });
  }
}

/** 对已关闭的 Prisma 客户端执行受限操作时抛出。 */
export class PrismaClosedError extends PrismaError {
  readonly connection?: string;

  constructor(
    message = "Prisma client is closed.",
    options?: ErrorOptions & { readonly connection?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.connection !== undefined) {
      this.connection = options.connection;
    }
  }
}

export type PrismaErrorKind =
  | "unique"
  | "foreignKey"
  | "missingReference"
  | "notNull"
  | "check"
  | "invalidValue"
  | "notFound"
  | "conflict"
  | "notConnected"
  | "contract"
  | "timeout";

export interface ClassifiedPrismaError {
  readonly kind: PrismaErrorKind;
  readonly code?: string;
  readonly message: string;
  readonly retryable: boolean;
}

const RETRYABLE_KINDS = new Set<PrismaErrorKind>(["conflict", "timeout"]);

/**
 * 识别 Prisma 8 结构化错误、`SqlQueryError`（及底层 `pg` / `node:sqlite` / `MySQL` 原因）与经典 Prisma `P20xx` 错误码。
 */
export function classifyPrismaError(error: unknown): PrismaErrorKind | undefined {
  if (!error || typeof error !== "object") return undefined;

  const rec = error as {
    readonly code?: unknown;
    readonly errcode?: unknown;
    readonly errno?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  const code = typeof rec.code === "string" ? rec.code : undefined;
  const errcode =
    typeof rec.errcode === "number"
      ? rec.errcode
      : typeof rec.errno === "number"
        ? rec.errno
        : undefined;
  const message = typeof rec.message === "string" ? rec.message : "";

  // 1. Prisma 8 structured error codes
  if (code) {
    if (code === "DRIVER.NOT_CONNECTED") return "notConnected";
    if (code === "DRIVER.TIMEOUT" || code.endsWith(".TIMEOUT")) return "timeout";
    if (code.startsWith("CONTRACT.")) return "contract";
    if (code === "P2002") return "unique";
    if (code === "P2003") return "foreignKey";
    if (code === "P2001" || code === "P2015" || code === "P2018" || code === "P2025") {
      return "notFound";
    }
    if (code === "P2011") return "notNull";
    if (code === "P2004") return "check";
    if (
      code === "P2000" ||
      code === "P2007" ||
      code === "P2014" ||
      code === "P2020" ||
      code === "P2023" ||
      code === "P2033"
    ) {
      return "invalidValue";
    }
    if (code === "P2034") return "conflict";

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

    // SQLite string codes
    if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
      return "unique";
    }
    if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") return "foreignKey";
    if (code === "SQLITE_CONSTRAINT_NOTNULL") return "notNull";
    if (code === "SQLITE_CONSTRAINT_CHECK") return "check";
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return "conflict";

    // MySQL string codes
    if (code === "ER_DUP_ENTRY") return "unique";
    if (code === "ER_ROW_IS_REFERENCED_2") return "foreignKey";
    if (code === "ER_NO_REFERENCED_ROW_2") return "missingReference";
    if (code === "ER_BAD_NULL_ERROR") return "notNull";
    if (code === "ER_CHECK_CONSTRAINT_VIOLATED") return "check";
    if (code === "ER_LOCK_DEADLOCK") return "conflict";
  }

  // 2. Numeric SQLite extended error codes (e.g. node:sqlite in Prisma 8) & MySQL errno
  if (errcode !== undefined) {
    if (errcode === 1555 || errcode === 2067 || errcode === 1062) return "unique";
    if (errcode === 787 || errcode === 1451) return "foreignKey";
    if (errcode === 1452) return "missingReference";
    if (errcode === 1299 || errcode === 1048) return "notNull";
    if (errcode === 275 || errcode === 3819) return "check";
    if (errcode === 5 || errcode === 6 || errcode === 1213) return "conflict";
  }

  // 3. Message fallbacks
  if (/UNIQUE constraint failed/i.test(message)) return "unique";
  if (/FOREIGN KEY constraint failed/i.test(message)) return "foreignKey";
  if (/NOT NULL constraint failed/i.test(message)) return "notNull";
  if (/CHECK constraint failed/i.test(message)) return "check";

  // 4. Unwrap cause (e.g. Prisma 8 SqlQueryError wraps driver error in .cause)
  if (rec.cause !== undefined && rec.cause !== error) {
    return classifyPrismaError(rec.cause);
  }

  return undefined;
}

/** 返回结构化的 Prisma 错误分类结果（含 `retryable` 标记），未识别时返回 `undefined`。 */
export function prismaErrors(error: unknown): ClassifiedPrismaError | undefined {
  const kind = classifyPrismaError(error);
  if (!kind) return undefined;
  const rec = error as {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  const causeCode =
    rec.cause &&
    typeof rec.cause === "object" &&
    typeof (rec.cause as { code?: unknown }).code === "string"
      ? (rec.cause as { code: string }).code
      : undefined;
  const code = typeof rec.code === "string" ? rec.code : causeCode;
  const message = typeof rec.message === "string" ? rec.message : String(error);
  return {
    kind,
    ...(code === undefined ? {} : { code }),
    message,
    retryable: RETRYABLE_KINDS.has(kind),
  };
}
