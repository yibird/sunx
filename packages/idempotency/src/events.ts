/**
 * `@sunxjs/idempotency` 通过 `@sunxjs/core` `EventBus` 发布的稳定事件名。
 * 遵循跨包约定：点分隔 lowerCamelCase 段落，过去时动作；负载均为冻结普通对象，监听器异常由发布方隔离。
 */
export const IDEMPOTENCY_EVENTS = Object.freeze({
  RecordAcquired: "idempotency.record.acquired",
  RecordReplayed: "idempotency.record.replayed",
  RecordCompleted: "idempotency.record.completed",
  RecordReleased: "idempotency.record.released",
  RecordConflict: "idempotency.record.conflict",
  RecordMismatch: "idempotency.record.mismatch",
  StoreFailed: "idempotency.store.failed",
} as const);

/** `@sunxjs/idempotency` 事件名联合类型。 */
export type IdempotencyEvent = (typeof IDEMPOTENCY_EVENTS)[keyof typeof IDEMPOTENCY_EVENTS];

/** `idempotency.record.acquired` 事件负载。 */
export interface IdempotencyRecordAcquiredEvent {
  readonly key: string;
  readonly store: string;
  readonly lockTtlMs: number;
  readonly timestamp: number;
}

/** `idempotency.record.replayed` 事件负载。 */
export interface IdempotencyRecordReplayedEvent {
  readonly key: string;
  readonly store: string;
  readonly waited: boolean;
  readonly durationMs: number;
  readonly timestamp: number;
}

/** `idempotency.record.completed` 事件负载。 */
export interface IdempotencyRecordCompletedEvent {
  readonly key: string;
  readonly store: string;
  readonly ttlMs: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

/** `idempotency.record.released` 事件负载。 */
export interface IdempotencyRecordReleasedEvent {
  readonly key: string;
  readonly store: string;
  readonly reason: string;
  readonly timestamp: number;
}

/** `idempotency.record.conflict` 事件负载。 */
export interface IdempotencyRecordConflictEvent {
  readonly key: string;
  readonly store: string;
  readonly reason: "in-flight" | "completed";
  readonly strategy: "reject" | "wait";
  readonly timestamp: number;
}

/** `idempotency.record.mismatch` 事件负载。 */
export interface IdempotencyRecordMismatchEvent {
  readonly key: string;
  readonly store: string;
  readonly timestamp: number;
}

/** `idempotency.store.failed` 事件负载。 */
export interface IdempotencyStoreFailedEvent {
  readonly key: string;
  readonly store: string;
  readonly operation: string;
  readonly failureMode: "fail-closed" | "fail-open";
  readonly reason: string;
  readonly timestamp: number;
}

/** 供类型化 `EventBus` 订阅端使用的事件负载映射表。 */
export interface IdempotencyEventPayloadMap {
  readonly [IDEMPOTENCY_EVENTS.RecordAcquired]: IdempotencyRecordAcquiredEvent;
  readonly [IDEMPOTENCY_EVENTS.RecordReplayed]: IdempotencyRecordReplayedEvent;
  readonly [IDEMPOTENCY_EVENTS.RecordCompleted]: IdempotencyRecordCompletedEvent;
  readonly [IDEMPOTENCY_EVENTS.RecordReleased]: IdempotencyRecordReleasedEvent;
  readonly [IDEMPOTENCY_EVENTS.RecordConflict]: IdempotencyRecordConflictEvent;
  readonly [IDEMPOTENCY_EVENTS.RecordMismatch]: IdempotencyRecordMismatchEvent;
  readonly [IDEMPOTENCY_EVENTS.StoreFailed]: IdempotencyStoreFailedEvent;
}
