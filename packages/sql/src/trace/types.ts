/** 支持的数据库适配器标识。 */
export type SqlAdapter = "postgres" | "mysql" | "mariadb" | "sqlite" | "unknown";

/** 观测钩子记录的 SQL 操作类型。 */
export type SqlOperation =
  "query" | "unsafe" | "file" | "transaction" | "savepoint" | "distributed" | "connect" | "close";

/** SQL 操作执行结果状态。 */
export type SqlOperationOutcome = "ok" | "error" | "cancelled";

/**
 * 单次 SQL 操作的观测载荷。
 * 遵循安全与低基数原则：`statement` 经过脱敏，绝不包含绑定参数值。
 */
export interface SqlObservation {
  readonly operation: SqlOperation;
  readonly adapter: SqlAdapter;
  readonly outcome: SqlOperationOutcome;
  readonly durationMs: number;
  readonly connection?: string;
  /** 脱敏后的 SQL 语句骨架（或 `file()` 的文件名）；绝不包含绑定参数值。 */
  readonly statement?: string;
  /** SQL 首关键字（如 `SELECT`、`INSERT`、`UPDATE`、`DELETE`）。 */
  readonly command?: string;
  /** 返回行数或影响行数（仅成功时尽力从结果元数据读取）。 */
  readonly rowCount?: number;
  readonly error?: unknown;
}

/** 旁路观测钩子；同步异常与异步 Promise 拒绝都会被安全隔离。 */
export interface SqlObserver {
  onOperation(observation: SqlObservation): void | Promise<void>;
}

/** `traceSql()` 可选配置。 */
export interface TraceSqlOptions {
  /** 单个观测钩子。 */
  readonly observer?: SqlObserver;
  /** 多个观测钩子（与 `observer` 合并按顺序触发，彼此错误隔离）。 */
  readonly observers?: readonly SqlObserver[];
  /** 可选连接名称（附加到观测载荷 `connection` 字段）。 */
  readonly name?: string;
  /** 自定义 SQL 脱敏函数；默认使用内置 `sanitizeSql()`。 */
  readonly sanitize?: (sql: string) => string;
  /** 脱敏语句最大长度，默认 `1024`。 */
  readonly maxStatementLength?: number;
}
