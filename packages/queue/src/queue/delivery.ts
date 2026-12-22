import type { ScopeContext } from "@sunxjs/core";
import type { DriverDelivery, JobContext, QueueClock } from "../contracts.ts";
import { QUEUE_EVENTS } from "../events.ts";
import { executeJob } from "../execution.ts";
import { errorReason } from "./utils.ts";
import type { QueueTelemetry } from "./observability.ts";
import type { JobDeliveryContext } from "./worker-context.ts";

/** 可被停机信号提前打断的协作退避等待。 */
export function waitInterruptible(
  clock: QueueClock,
  shutdownSignal: AbortSignal,
  delayMs: number,
): Promise<void> {
  if (delayMs <= 0 || shutdownSignal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clock.clearTimeout(timer);
      resolve();
    };
    const timer = clock.setTimeout(() => {
      shutdownSignal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    shutdownSignal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function safeDisposeScope(
  telemetry: QueueTelemetry,
  scope: ScopeContext,
  queue: string,
  jobId: string,
): Promise<void> {
  try {
    await scope.dispose();
  } catch (cause) {
    telemetry.logError(
      "queue.job.scopeDisposeFailed",
      `Failed to dispose job scope for job "${jobId}" on queue "${queue}".`,
      cause,
      { queue, jobId },
    );
  }
}

/** 按洋葱模型组合所有 `wrapExecution` 拦截器，并隔离拦截器自身异常。 */
export async function invokeWithInterceptors(
  ctx: JobDeliveryContext,
  job: JobContext<unknown>,
  invoke: () => Promise<void>,
): Promise<void> {
  if (ctx.executionInterceptors.length === 0) return invoke();
  return executeJob(ctx.executionInterceptors, job, invoke, (phase, cause) => {
    ctx.telemetry.logError(
      "queue.interceptor.executionFailed",
      `Queue interceptor wrapExecution() failed ${phase} for job "${job.name}" (${job.id}).`,
      cause,
      { queue: job.queue, jobId: job.id, jobName: job.name, attempt: job.attempt },
    );
  });
}

/** 处理终态失败：发出事件、调用 `nack(requeue: false)`，支持 DLQ 时同步归档观测。 */
export async function settleTerminalFailure(
  ctx: JobDeliveryContext,
  delivery: DriverDelivery,
  error: unknown,
  durationMs: number,
  unrecoverable: boolean,
): Promise<void> {
  const finishedAt = ctx.clock.now();
  const reason = errorReason(error);
  const deadLetter = ctx.driver.capabilities.deadLetter;

  ctx.telemetry.emit(QUEUE_EVENTS.JobFailed, {
    queue: delivery.queue,
    jobId: delivery.id,
    jobName: delivery.name,
    attempt: delivery.attempt,
    maxAttempts: delivery.maxAttempts,
    durationMs,
    reason,
    unrecoverable,
    finishedAt,
  });
  if (ctx.telemetry.hasObservers) {
    ctx.telemetry.observe({
      kind: "failed",
      queue: delivery.queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempt: delivery.attempt,
      maxAttempts: delivery.maxAttempts,
      durationMs,
      error,
      reason,
      timestamp: finishedAt,
    });
  }
  ctx.telemetry.logError(
    "queue.job.failed",
    `Job "${delivery.name}" (${delivery.id}) failed permanently.`,
    error,
    {
      queue: delivery.queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempt: delivery.attempt,
      maxAttempts: delivery.maxAttempts,
      unrecoverable,
      durationMs,
    },
  );

  await delivery.nack({
    requeue: false,
    deadLetter,
    reason,
    error,
    unrecoverable,
  });

  if (deadLetter) {
    ctx.telemetry.emit(QUEUE_EVENTS.JobDeadLettered, {
      queue: delivery.queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempts: delivery.attempt,
      maxAttempts: delivery.maxAttempts,
      reason,
      failedAt: finishedAt,
    });
    if (ctx.telemetry.hasObservers) {
      ctx.telemetry.observe({
        kind: "deadLettered",
        queue: delivery.queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts: delivery.maxAttempts,
        error,
        reason,
        timestamp: finishedAt,
      });
    }
    ctx.telemetry.logWarn(
      "queue.job.deadLettered",
      `Job "${delivery.name}" (${delivery.id}) moved to dead-letter queue.`,
      {
        queue: delivery.queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempts: delivery.attempt,
        reason,
      },
    );
  }
}
