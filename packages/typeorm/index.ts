// Module & options
export { TypeOrmModule } from "./src/module.ts";
export type {
  TypeOrmDataSourceFactory,
  TypeOrmModuleAsyncOptions,
  TypeOrmModuleExtraOptions,
  TypeOrmModuleOptions,
  TypeOrmOptionsFactory,
} from "./src/module.ts";

// Tokens
export {
  DEFAULT_DATA_SOURCE_NAME,
  getDataSourceToken,
  getEntityManagerToken,
  getRepositoryToken,
  getTransactionHostToken,
} from "./src/tokens.ts";
export type { RepositoryEntity } from "./src/tokens.ts";

// DI & Transaction decorators
export {
  InjectDataSource,
  InjectEntityManager,
  InjectRepository,
  InjectTransactionHost,
  Transactional,
} from "./src/di-decorators.ts";

// Transaction host
export { TypeOrmTransactionHost } from "./src/transaction.ts";
export type {
  AfterCommitCallback,
  TransactionOptions,
  TransactionalOptions,
} from "./src/transaction.ts";

// Native bun:sqlite driver & turn serializer
export { BunSqliteDriver } from "./src/sqlite-driver.ts";
export type {
  BunSqliteDriverOptions,
  BunSqliteRunResult,
  BunSqliteStatement,
} from "./src/sqlite-driver.ts";
export { DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS, SqliteTurnCoordinator } from "./src/sqlite-turns.ts";

// Health check helper
export { defaultPingQueryFor, typeormCheck } from "./src/health.ts";
export type { TypeOrmHealthCheckOptions } from "./src/health.ts";

// Errors & events
export {
  AcquireTimeoutError,
  AcquireTimeoutError as TypeOrmAcquireTimeoutError,
  TransactionFinishedError,
  TransactionFinishedError as TypeOrmTransactionFinishedError,
  TypeOrmClosedError,
  TypeOrmConfigurationError,
  TypeOrmDataSourceNotFoundError,
  TypeOrmError,
  TypeOrmInitializationError,
  TypeOrmTransactionError,
} from "./src/errors.ts";
export { TYPEORM_EVENTS } from "./src/events.ts";
export type {
  TransactionPropagation,
  TypeOrmDataSourceDestroyedEvent,
  TypeOrmDataSourceInitializedEvent,
  TypeOrmDataSourceRetryFailedEvent,
  TypeOrmEventName,
  TypeOrmEventPayloadMap,
  TypeOrmTransactionAfterCommitFailedEvent,
  TypeOrmTransactionCommittedEvent,
  TypeOrmTransactionRolledBackEvent,
  TypeOrmTransactionStartedEvent,
} from "./src/events.ts";

// TC39 Stage 3 adapted TypeORM entity decorators
export {
  AfterInsert,
  AfterLoad,
  AfterRemove,
  AfterUpdate,
  BeforeInsert,
  BeforeRemove,
  BeforeUpdate,
  Check,
  ChildEntity,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Generated,
  Index,
  JoinColumn,
  JoinTable,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationId,
  TableInheritance,
  Tree,
  TreeChildren,
  TreeLevelColumn,
  TreeParent,
  Unique,
  UpdateDateColumn,
  VersionColumn,
  ViewColumn,
  ViewEntity,
  flushEntityDecorators,
  legacy,
} from "./src/decorators.ts";
export type {
  StandardClassDecorator,
  StandardClassOrPropertyDecorator,
  StandardDecorator,
  StandardMethodDecorator,
  StandardPropertyDecorator,
} from "./src/decorators.ts";
