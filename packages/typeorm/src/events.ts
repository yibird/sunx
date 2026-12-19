import type { IsolationLevel } from "typeorm/driver/types/IsolationLevel.js";

/**
 * `@sunxjs/typeorm` 发布的 `@sunxjs/core` `EventBus` 稳定事件名常量。
 * 遵循 `<domain>.<subject>.<action>` 规范；所有负载均为冻结的普通对象且不包含敏感凭据或 SQL 参数。
 */
export const TYPEORM_EVENTS = Object.freeze({
  DataSourceInitialized: "typeorm.dataSource.initialized",
  DataSourceRetryFailed: "typeorm.dataSource.retryFailed",
  DataSourceDestroyed: "typeorm.dataSource.destroyed",
  TransactionStarted: "typeorm.transaction.started",
  TransactionCommitted: "typeorm.transaction.committed",
  TransactionRolledBack: "typeorm.transaction.rolledBack",
  TransactionAfterCommitFailed: "typeorm.transaction.afterCommitFailed",
} as const);

export type TypeOrmEventName = (typeof TYPEORM_EVENTS)[keyof typeof TYPEORM_EVENTS];

export type TransactionPropagation = "required" | "nested" | "requiresNew";

export interface TypeOrmDataSourceInitializedEvent {
  readonly dataSource: string;
  readonly type: string;
  readonly attempts: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface TypeOrmDataSourceRetryFailedEvent {
  readonly dataSource: string;
  readonly type: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly message: string;
  readonly timestamp: number;
}

export interface TypeOrmDataSourceDestroyedEvent {
  readonly dataSource: string;
  readonly type: string;
  readonly timestamp: number;
}

export interface TypeOrmTransactionStartedEvent {
  readonly dataSource: string;
  readonly propagation: TransactionPropagation;
  readonly isolationLevel?: IsolationLevel;
  readonly depth: number;
  readonly timestamp: number;
}

export interface TypeOrmTransactionCommittedEvent {
  readonly dataSource: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface TypeOrmTransactionRolledBackEvent {
  readonly dataSource: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly durationMs: number;
  readonly reason: "error" | "aborted";
  readonly timestamp: number;
}

export interface TypeOrmTransactionAfterCommitFailedEvent {
  readonly dataSource: string;
  readonly message: string;
  readonly timestamp: number;
}

/** 强类型事件负载映射，便于与 `@sunxjs/core` `EventBus<TypeOrmEventPayloadMap>` 配合。 */
export interface TypeOrmEventPayloadMap {
  readonly [TYPEORM_EVENTS.DataSourceInitialized]: TypeOrmDataSourceInitializedEvent;
  readonly [TYPEORM_EVENTS.DataSourceRetryFailed]: TypeOrmDataSourceRetryFailedEvent;
  readonly [TYPEORM_EVENTS.DataSourceDestroyed]: TypeOrmDataSourceDestroyedEvent;
  readonly [TYPEORM_EVENTS.TransactionStarted]: TypeOrmTransactionStartedEvent;
  readonly [TYPEORM_EVENTS.TransactionCommitted]: TypeOrmTransactionCommittedEvent;
  readonly [TYPEORM_EVENTS.TransactionRolledBack]: TypeOrmTransactionRolledBackEvent;
  readonly [TYPEORM_EVENTS.TransactionAfterCommitFailed]: TypeOrmTransactionAfterCommitFailedEvent;
}
