export { Sql, SqlModule } from "./src/module.ts";
export type {
  SqlExtraOptions,
  SqlModuleAsyncOptions,
  SqlModuleOptions,
  SqlUrlOptions,
} from "./src/options.ts";

export { DEFAULT_SQL_CLOSE_TIMEOUT, SqlManager } from "./src/manager.ts";
export type { SqlHealthResult, SqlManagerOptions } from "./src/manager.ts";

export { detectSqlAdapter } from "./src/trace/observation.ts";
export { sanitizeSql } from "./src/trace/sanitize.ts";
export { traceSql } from "./src/trace/index.ts";
export type {
  SqlAdapter,
  SqlObservation,
  SqlObserver,
  SqlOperation,
  SqlOperationOutcome,
  TraceSqlOptions,
} from "./src/trace/types.ts";

export { bindSqlHandle, unwrapSql } from "./src/handles.ts";

export { SQL_EVENTS } from "./src/events.ts";
export type { SqlEventName } from "./src/events.ts";

export {
  SqlClosedError,
  SqlConfigurationError,
  SqlConnectionError,
  SqlError,
} from "./src/errors.ts";

export {
  ACQUIRE_TIMEOUT_BRAND,
  classifySqlError,
  DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS,
  getSqliteTurnCoordinator,
  isAcquireTimeoutError,
  isTransactionFinishedError,
  SqliteTurnCoordinator,
  TRANSACTION_FINISHED_BRAND,
} from "./src/tx.ts";
export type { AfterCommitCallback, SqlErrorKind, TransactionPropagation } from "./src/tx.ts";
