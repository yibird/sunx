import type { TransactionPropagation } from "@sunxjs/sql";

export type { TransactionPropagation };

/**
 * `@sunxjs/drizzle` 发布的 `@sunxjs/core` `EventBus` 稳定事件名常量。
 * 遵循 `<domain>.<subject>.<action>` 规范；所有负载均为冻结普通对象。
 */
export const DRIZZLE_EVENTS = Object.freeze({
  DatabaseConnected: "drizzle.database.connected",
  DatabaseClosed: "drizzle.database.closed",
  TransactionStarted: "drizzle.transaction.started",
  TransactionCommitted: "drizzle.transaction.committed",
  TransactionRolledBack: "drizzle.transaction.rolledBack",
  TransactionAfterCommitFailed: "drizzle.transaction.afterCommitFailed",
} as const);

export type DrizzleEventName = (typeof DRIZZLE_EVENTS)[keyof typeof DRIZZLE_EVENTS];

export interface DrizzleDatabaseConnectedEvent {
  readonly connection: string;
  readonly dialect: string;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface DrizzleDatabaseClosedEvent {
  readonly connection: string;
  readonly dialect: string;
  readonly timestamp: number;
}

export interface DrizzleTransactionStartedEvent {
  readonly connection: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly timestamp: number;
}

export interface DrizzleTransactionCommittedEvent {
  readonly connection: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface DrizzleTransactionRolledBackEvent {
  readonly connection: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly durationMs: number;
  readonly reason: "error" | "aborted";
  readonly timestamp: number;
}

export interface DrizzleTransactionAfterCommitFailedEvent {
  readonly connection: string;
  readonly message: string;
  readonly timestamp: number;
}

export interface DrizzleEventPayloadMap {
  readonly [DRIZZLE_EVENTS.DatabaseConnected]: DrizzleDatabaseConnectedEvent;
  readonly [DRIZZLE_EVENTS.DatabaseClosed]: DrizzleDatabaseClosedEvent;
  readonly [DRIZZLE_EVENTS.TransactionStarted]: DrizzleTransactionStartedEvent;
  readonly [DRIZZLE_EVENTS.TransactionCommitted]: DrizzleTransactionCommittedEvent;
  readonly [DRIZZLE_EVENTS.TransactionRolledBack]: DrizzleTransactionRolledBackEvent;
  readonly [DRIZZLE_EVENTS.TransactionAfterCommitFailed]: DrizzleTransactionAfterCommitFailedEvent;
}
