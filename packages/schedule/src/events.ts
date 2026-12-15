import type { ScheduleErrorInfo, ScheduleKind, ScheduleSource } from "./types.ts";

/**
 * 通过 Core `EventBus` 发布的稳定事件名常量。
 * 遵循点分隔 lowerCamelCase 命名与已完成事实过去时约定；负载均为冻结普通对象。
 * 监听器异常会被调度器隔离，不影响主调度流程。
 */
export const SCHEDULE_EVENTS = Object.freeze({
  ScheduleRegistered: "schedule.registered",
  ScheduleRemoved: "schedule.removed",
  SchedulePaused: "schedule.paused",
  ScheduleResumed: "schedule.resumed",
  ScheduleSkipped: "schedule.skipped",
  ScheduleStarted: "schedule.started",
  ScheduleSucceeded: "schedule.succeeded",
  ScheduleFailed: "schedule.failed",
  ScheduleTimedOut: "schedule.timedOut",
  SchedulerStarted: "scheduler.started",
  SchedulerStopping: "scheduler.stopping",
  SchedulerStopped: "scheduler.stopped",
} as const);

/** `@sunxjs/schedule` 发布的全部事件名联合类型。 */
export type ScheduleEvent = (typeof SCHEDULE_EVENTS)[keyof typeof SCHEDULE_EVENTS];

export interface ScheduleRegisteredEvent {
  readonly id: string;
  readonly kind: ScheduleKind;
  readonly source: ScheduleSource;
}

export interface ScheduleIdEvent {
  readonly id: string;
}

export interface ScheduleSkippedEvent {
  readonly id: string;
  readonly runId: string;
  readonly reason: "overlap" | "max-concurrency";
}

export interface ScheduleStartedEvent {
  readonly id: string;
  readonly runId: string;
  readonly kind: ScheduleKind;
  readonly scheduledAt: number;
  readonly startedAt: number;
}

export interface ScheduleSucceededEvent {
  readonly id: string;
  readonly runId: string;
  readonly durationMs: number;
}

export interface ScheduleFailedEvent {
  readonly id: string;
  readonly runId: string;
  readonly durationMs: number;
  readonly error: ScheduleErrorInfo;
}

export interface ScheduleTimedOutEvent {
  readonly id: string;
  readonly runId: string;
  readonly timeout: number;
}

export interface SchedulerStoppedEvent {
  readonly unfinished: readonly string[];
}

/** 供 `EventBus<ScheduleEventPayloadMap>` 使用的强类型事件负载映射。 */
export interface ScheduleEventPayloadMap {
  readonly [SCHEDULE_EVENTS.ScheduleRegistered]: ScheduleRegisteredEvent;
  readonly [SCHEDULE_EVENTS.ScheduleRemoved]: ScheduleIdEvent;
  readonly [SCHEDULE_EVENTS.SchedulePaused]: ScheduleIdEvent;
  readonly [SCHEDULE_EVENTS.ScheduleResumed]: ScheduleIdEvent;
  readonly [SCHEDULE_EVENTS.ScheduleSkipped]: ScheduleSkippedEvent;
  readonly [SCHEDULE_EVENTS.ScheduleStarted]: ScheduleStartedEvent;
  readonly [SCHEDULE_EVENTS.ScheduleSucceeded]: ScheduleSucceededEvent;
  readonly [SCHEDULE_EVENTS.ScheduleFailed]: ScheduleFailedEvent;
  readonly [SCHEDULE_EVENTS.ScheduleTimedOut]: ScheduleTimedOutEvent;
  readonly [SCHEDULE_EVENTS.SchedulerStarted]: Readonly<Record<string, never>>;
  readonly [SCHEDULE_EVENTS.SchedulerStopping]: Readonly<Record<string, never>>;
  readonly [SCHEDULE_EVENTS.SchedulerStopped]: SchedulerStoppedEvent;
}
