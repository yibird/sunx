/**
 * `@sunxjs/prisma` 发布的 `@sunxjs/core` `EventBus` 稳定事件名常量。
 * 遵循 `<domain>.<subject>.<action>` 规范；所有负载均为冻结普通对象。
 */
export const PRISMA_EVENTS = Object.freeze({
  ClientConnected: "prisma.client.connected",
  ClientClosed: "prisma.client.closed",
  TransactionStarted: "prisma.transaction.started",
  TransactionCommitted: "prisma.transaction.committed",
  TransactionRolledBack: "prisma.transaction.rolledBack",
  TransactionAfterCommitFailed: "prisma.transaction.afterCommitFailed",
} as const);

export type PrismaEventName = (typeof PRISMA_EVENTS)[keyof typeof PRISMA_EVENTS];
export type TransactionPropagation = "required" | "nested" | "requiresNew";

export interface PrismaClientConnectedEvent {
  readonly connection: string;
  readonly target: string;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface PrismaClientClosedEvent {
  readonly connection: string;
  readonly target: string;
  readonly timestamp: number;
}

export interface PrismaTransactionStartedEvent {
  readonly connection: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly timestamp: number;
}

export interface PrismaTransactionCommittedEvent {
  readonly connection: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface PrismaTransactionRolledBackEvent {
  readonly connection: string;
  readonly propagation: TransactionPropagation;
  readonly depth: number;
  readonly durationMs: number;
  readonly reason: "error" | "aborted";
  readonly timestamp: number;
}

export interface PrismaTransactionAfterCommitFailedEvent {
  readonly connection: string;
  readonly message: string;
  readonly timestamp: number;
}

export interface PrismaEventPayloadMap {
  readonly [PRISMA_EVENTS.ClientConnected]: PrismaClientConnectedEvent;
  readonly [PRISMA_EVENTS.ClientClosed]: PrismaClientClosedEvent;
  readonly [PRISMA_EVENTS.TransactionStarted]: PrismaTransactionStartedEvent;
  readonly [PRISMA_EVENTS.TransactionCommitted]: PrismaTransactionCommittedEvent;
  readonly [PRISMA_EVENTS.TransactionRolledBack]: PrismaTransactionRolledBackEvent;
  readonly [PRISMA_EVENTS.TransactionAfterCommitFailed]: PrismaTransactionAfterCommitFailedEvent;
}
