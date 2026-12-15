/**
 * `@sunxjs/queue` 通过 `@sunxjs/core` `EventBus` 发布的稳定事件名。
 * 遵循跨包约定：点分隔 lowerCamelCase 段落，过去时动作；负载均为冻结普通对象，监听器异常由发布方隔离。
 */
export const QUEUE_EVENTS = Object.freeze({
  JobEnqueued: "queue.job.enqueued",
  JobStarted: "queue.job.started",
  JobCompleted: "queue.job.completed",
  JobRetrying: "queue.job.retrying",
  JobFailed: "queue.job.failed",
  JobDeadLettered: "queue.job.deadLettered",
  JobTimedOut: "queue.job.timedOut",
  WorkerStarted: "queue.worker.started",
  WorkerStopped: "queue.worker.stopped",
} as const);

/** `@sunxjs/queue` 事件名联合类型。 */
export type QueueEvent = (typeof QUEUE_EVENTS)[keyof typeof QUEUE_EVENTS];

/** `queue.job.enqueued` 事件负载。 */
export interface QueueJobEnqueuedEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly delayMs: number;
  readonly deduplicated: boolean;
  readonly timestamp: number;
}

/** `queue.job.started` 事件负载。 */
export interface QueueJobStartedEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly startedAt: number;
}

/** `queue.job.completed` 事件负载。 */
export interface QueueJobCompletedEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt: number;
  readonly durationMs: number;
  readonly finishedAt: number;
}

/** `queue.job.retrying` 事件负载。 */
export interface QueueJobRetryingEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt: number;
  readonly nextAttempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly reason: string;
  readonly timestamp: number;
}

/** `queue.job.failed` 事件负载。 */
export interface QueueJobFailedEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly durationMs: number;
  readonly reason: string;
  readonly unrecoverable: boolean;
  readonly finishedAt: number;
}

/** `queue.job.deadLettered` 事件负载。 */
export interface QueueJobDeadLetteredEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly reason: string;
  readonly failedAt: number;
}

/** `queue.job.timedOut` 事件负载。 */
export interface QueueJobTimedOutEvent {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt: number;
  readonly timeout: number;
  readonly timestamp: number;
}

/** `queue.worker.started` 事件负载。 */
export interface QueueWorkerStartedEvent {
  readonly queue: string;
  readonly concurrency: number;
  readonly driver: string;
  readonly timestamp: number;
}

/** `queue.worker.stopped` 事件负载。 */
export interface QueueWorkerStoppedEvent {
  readonly queue: string;
  readonly driver: string;
  readonly timestamp: number;
}

/** 供类型化 `EventBus` 订阅端使用的事件负载映射表。 */
export interface QueueEventPayloadMap {
  readonly [QUEUE_EVENTS.JobEnqueued]: QueueJobEnqueuedEvent;
  readonly [QUEUE_EVENTS.JobStarted]: QueueJobStartedEvent;
  readonly [QUEUE_EVENTS.JobCompleted]: QueueJobCompletedEvent;
  readonly [QUEUE_EVENTS.JobRetrying]: QueueJobRetryingEvent;
  readonly [QUEUE_EVENTS.JobFailed]: QueueJobFailedEvent;
  readonly [QUEUE_EVENTS.JobDeadLettered]: QueueJobDeadLetteredEvent;
  readonly [QUEUE_EVENTS.JobTimedOut]: QueueJobTimedOutEvent;
  readonly [QUEUE_EVENTS.WorkerStarted]: QueueWorkerStartedEvent;
  readonly [QUEUE_EVENTS.WorkerStopped]: QueueWorkerStoppedEvent;
}
