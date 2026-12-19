export { Sql, SqlModule } from "./src/module.ts";
export type {
  SqlExtraOptions,
  SqlModuleAsyncOptions,
  SqlModuleOptions,
  SqlUrlOptions,
} from "./src/module.ts";

export { DEFAULT_SQL_CLOSE_TIMEOUT, SqlManager } from "./src/manager.ts";
export type { SqlHealthResult, SqlManagerOptions } from "./src/manager.ts";

export { detectSqlAdapter, sanitizeSql, traceSql } from "./src/trace.ts";
export type {
  SqlAdapter,
  SqlObservation,
  SqlObserver,
  SqlOperation,
  SqlOperationOutcome,
  TraceSqlOptions,
} from "./src/trace.ts";

export { bindSqlHandle, unwrapSql } from "./src/handles.ts";

export { SQL_EVENTS } from "./src/events.ts";
export type { SqlEventName } from "./src/events.ts";

export {
  SqlClosedError,
  SqlConfigurationError,
  SqlConnectionError,
  SqlError,
} from "./src/errors.ts";
