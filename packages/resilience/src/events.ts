import type { CircuitState } from "./errors.ts";

/**
 * `@sunxjs/resilience` 通过 Core `EventBus` 发布的稳定事件名。
 * 遵循 `<domain>.<subject>.<action>`（过去时）跨包命名规范。
 */
export const RESILIENCE_EVENTS = Object.freeze({
  TimeoutOccurred: "resilience.timeout.occurred",
  RetryAttempted: "resilience.retry.attempted",
  RetryExhausted: "resilience.retry.exhausted",
  CircuitOpened: "resilience.circuit.opened",
  CircuitHalfOpened: "resilience.circuit.halfOpened",
  CircuitClosed: "resilience.circuit.closed",
  CircuitIsolated: "resilience.circuit.isolated",
  CircuitRejected: "resilience.circuit.rejected",
  BulkheadRejected: "resilience.bulkhead.rejected",
  RateLimitRejected: "resilience.rateLimit.rejected",
  FallbackTriggered: "resilience.fallback.triggered",
  HedgeSpawned: "resilience.hedge.spawned",
} as const);

/** `@sunxjs/resilience` 事件名联合类型。 */
export type ResilienceEventName = (typeof RESILIENCE_EVENTS)[keyof typeof RESILIENCE_EVENTS];

export interface ResilienceTimeoutEvent {
  readonly policy: string;
  readonly timeoutMs: number;
  readonly durationMs: number;
  readonly strategy: "aggressive" | "cooperative";
}

export interface ResilienceRetryAttemptedEvent {
  readonly policy: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly reason: "error" | "result";
}

export interface ResilienceRetryExhaustedEvent {
  readonly policy: string;
  readonly attempts: number;
  readonly budgetDenied: boolean;
}

export interface ResilienceCircuitStateEvent {
  readonly policy: string;
  readonly from: CircuitState;
  readonly to: CircuitState;
  readonly failureRate?: number;
  readonly totalCalls?: number;
  readonly openDurationMs?: number;
}

export interface ResilienceCircuitRejectedEvent {
  readonly policy: string;
  readonly state: Exclude<CircuitState, "closed">;
  readonly retryAfterMs: number;
}

export interface ResilienceBulkheadRejectedEvent {
  readonly policy: string;
  readonly active: number;
  readonly queued: number;
  readonly maxConcurrent: number;
  readonly maxQueue: number;
  readonly reason: "capacity" | "queue-timeout" | "disposed";
}

export interface ResilienceRateLimitRejectedEvent {
  readonly policy: string;
  readonly key: string;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterMs: number;
  readonly resetAt: number;
}

export interface ResilienceFallbackTriggeredEvent {
  readonly policy: string;
  readonly durationMs: number;
}

export interface ResilienceHedgeSpawnedEvent {
  readonly policy: string;
  readonly hedgeIndex: number;
  readonly delayMs: number;
}

/** 供 Core `EventBus` 使用的强类型事件负载映射表。 */
export interface ResilienceEventPayloadMap {
  readonly [RESILIENCE_EVENTS.TimeoutOccurred]: ResilienceTimeoutEvent;
  readonly [RESILIENCE_EVENTS.RetryAttempted]: ResilienceRetryAttemptedEvent;
  readonly [RESILIENCE_EVENTS.RetryExhausted]: ResilienceRetryExhaustedEvent;
  readonly [RESILIENCE_EVENTS.CircuitOpened]: ResilienceCircuitStateEvent;
  readonly [RESILIENCE_EVENTS.CircuitHalfOpened]: ResilienceCircuitStateEvent;
  readonly [RESILIENCE_EVENTS.CircuitClosed]: ResilienceCircuitStateEvent;
  readonly [RESILIENCE_EVENTS.CircuitIsolated]: ResilienceCircuitStateEvent;
  readonly [RESILIENCE_EVENTS.CircuitRejected]: ResilienceCircuitRejectedEvent;
  readonly [RESILIENCE_EVENTS.BulkheadRejected]: ResilienceBulkheadRejectedEvent;
  readonly [RESILIENCE_EVENTS.RateLimitRejected]: ResilienceRateLimitRejectedEvent;
  readonly [RESILIENCE_EVENTS.FallbackTriggered]: ResilienceFallbackTriggeredEvent;
  readonly [RESILIENCE_EVENTS.HedgeSpawned]: ResilienceHedgeSpawnedEvent;
}
