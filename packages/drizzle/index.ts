// Module & options
export { DrizzleModule } from "./src/module.ts";
export type {
  DrizzleCommonOptions,
  DrizzleConnectionInput,
  DrizzleModuleAsyncOptions,
  DrizzleModuleFactoryOptions,
  DrizzleModuleOptions,
  DrizzleOptionsFactory,
} from "./src/options.ts";

// Tokens
export {
  DEFAULT_DRIZZLE_NAME,
  getDrizzleToken,
  getDrizzleTransactionHostToken,
} from "./src/tokens.ts";

// DI & Transaction decorators
export { InjectDrizzle, InjectTransactionHost, Transactional } from "./src/di-decorators.ts";

// Transaction host & helpers
export { DrizzleTransactionHost } from "./src/transaction/host.ts";
export { bunSqlOf, transactionAware } from "./src/transaction/proxy.ts";
export { installSqliteSyncTransactionGuard } from "./src/transaction/sqlite.ts";
export type { AfterCommitCallback } from "./src/transaction/host.ts";
export type {
  DrizzleTransactionOptions,
  DrizzleTransactionalOptions,
  DrizzleTxConfig,
} from "./src/transaction/types.ts";

// SQLite turn coordinator
export { SqliteTurnCoordinator, getSqliteTurnCoordinator } from "@sunxjs/sql";

// Health check & testing helpers
export { drizzleCheck } from "./src/health.ts";
export { drizzleInMemory } from "./src/testing.ts";
export type { DrizzleInMemoryDatabase, DrizzleInMemoryOptions } from "./src/testing.ts";

// Errors & events
export {
  AcquireTimeoutError,
  AcquireTimeoutError as DrizzleAcquireTimeoutError,
  DrizzleClosedError,
  DrizzleConfigurationError,
  DrizzleDatabaseNotFoundError,
  DrizzleError,
  DrizzleTransactionError,
  NoTransactionError,
  TransactionFinishedError,
  TransactionFinishedError as DrizzleTransactionFinishedError,
  classifySqlError,
} from "./src/errors.ts";
export type { SqlErrorKind } from "./src/errors.ts";

export { DRIZZLE_EVENTS } from "./src/events.ts";
export type {
  DrizzleDatabaseClosedEvent,
  DrizzleDatabaseConnectedEvent,
  DrizzleEventName,
  DrizzleEventPayloadMap,
  DrizzleTransactionAfterCommitFailedEvent,
  DrizzleTransactionCommittedEvent,
  DrizzleTransactionRolledBackEvent,
  DrizzleTransactionStartedEvent,
  TransactionPropagation,
} from "./src/events.ts";
