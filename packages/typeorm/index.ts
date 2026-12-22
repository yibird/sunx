// Module & options
export { TypeOrmModule } from "./src/module.ts";
export type {
  TypeOrmDataSourceFactory,
  TypeOrmModuleAsyncOptions,
  TypeOrmModuleExtraOptions,
  TypeOrmModuleOptions,
  TypeOrmOptionsFactory,
} from "./src/options.ts";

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
export { TypeOrmTransactionHost } from "./src/transaction/host.ts";
export type {
  AfterCommitCallback,
  TransactionOptions,
  TransactionalOptions,
} from "./src/transaction/types.ts";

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
} from "./src/decorators/hooks.ts";
export {
  Check,
  ChildEntity,
  Entity,
  Index,
  TableInheritance,
  Tree,
  Unique,
  ViewEntity,
} from "./src/decorators/entities.ts";
export {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Generated,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  VersionColumn,
  ViewColumn,
} from "./src/decorators/columns.ts";
export {
  JoinColumn,
  JoinTable,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  RelationId,
  TreeChildren,
  TreeLevelColumn,
  TreeParent,
} from "./src/decorators/relations.ts";
export { flushEntityDecorators, legacy } from "./src/decorators/adapter.ts";
export type {
  StandardClassDecorator,
  StandardClassOrPropertyDecorator,
  StandardDecorator,
  StandardMethodDecorator,
  StandardPropertyDecorator,
} from "./src/decorators/adapter.ts";
