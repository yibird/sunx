import type { ScopeContext } from "@sunxjs/core";
import { calculateBackoffDelay } from "../backoff.ts";
import type {
  DriverDelivery,
  JobContext,
  QueueBackoffOptions,
  QueueClock,
  QueueDriver,
  QueueInterceptor,
  QueueSerializer,
  QueueTimerHandle,
} from "../contracts.ts";
import { isUnrecoverableError, QueueDefinitionError, QueueTimeoutError } from "../errors.ts";
import { QUEUE_EVENTS } from "../events.ts";
import { executeJob } from "../execution.ts";
import { createStandaloneJobScope, errorReason } from "./helpers.ts";
import type { QueueTelemetry } from "./observability.ts";
import type { ActiveJobExecution, WorkerRuntime } from "./types.ts";

export interface JobDeliveryContext {
  readonly clock: QueueClock;
  readonly serializer: QueueSerializer;
  readonly driver: QueueDriver;
  readonly defaults: {
    readonly maxAttempts: number;
    readonly backoff: QueueBackoffOptions;
    readonly timeout?: number;
  };
  readonly executionInterceptors: readonly QueueInterceptor[];
  readonly inFlight: Set<ActiveJobExecution>;
  readonly shutdownSignal: AbortSignal;
  readonly telemetry: QueueTelemetry;
}

/** 可被停机信号提前打断的协作退避等待。 */
function waitInterruptible(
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

async function safeDisposeScope(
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
async function invokeWithInterceptors(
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

/**
 * 执行单条投递：反序列化、延迟创建 `ScopeContext("job")`、协作超时取消、
 * 退避重试/死信结算，并在底层物理执行真正结束后才释放 `inFlight` 计数。
 */
export async function handleJobDelivery(
  ctx: JobDeliveryContext,
  worker: WorkerRuntime,
  delivery: DriverDelivery,
): Promise<void> {
  const queue = worker.queue;
  const route = worker.routes.get(delivery.name) ?? worker.routes.get("*");

  if (!route) {
    const error = new QueueDefinitionError(
      `No @Process handler registered for job "${delivery.name}" on queue "${queue}".`,
    );
    await settleTerminalFailure(ctx, delivery, error, 0, true);
    return;
  }

  let data: unknown;
  try {
    data = ctx.serializer.deserialize(delivery.payload);
  } catch (cause) {
    await settleTerminalFailure(ctx, delivery, cause, 0, true);
    return;
  }

  const startedAt = ctx.clock.now();
  const startedMono = ctx.clock.monotonicNow();
  const maxAttempts =
    delivery.maxAttempts || route.maxAttempts || worker.maxAttempts || ctx.defaults.maxAttempts;
  const backoff = delivery.backoff ?? route.backoff ?? worker.backoff ?? ctx.defaults.backoff;
  const timeout = delivery.timeout ?? route.timeout ?? worker.timeout ?? ctx.defaults.timeout;

  // 延迟创建任务作用域：不访问 `job.scope` 的 Singleton/函数式 Worker 零作用域开销。
  let lazyScope: ScopeContext | undefined;
  const getScope = (): ScopeContext => {
    if (lazyScope === undefined) {
      lazyScope = route.moduleRef ? route.moduleRef.createScope("job") : createStandaloneJobScope();
    }
    return lazyScope;
  };
  const controller = new AbortController();

  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const activeEntry: ActiveJobExecution = { controller, settled };
  ctx.inFlight.add(activeEntry);

  const jobHeaders = Object.isFrozen(delivery.headers)
    ? delivery.headers
    : Object.freeze({ ...delivery.headers });
  const jobContext: JobContext<unknown> = Object.freeze({
    id: delivery.id,
    queue,
    name: delivery.name,
    data,
    headers: jobHeaders,
    attempt: delivery.attempt,
    maxAttempts,
    createdAt: delivery.createdAt,
    startedAt,
    signal: controller.signal,
    get scope(): ScopeContext {
      return getScope();
    },
    log: (message: string, context?: Record<string, unknown>) => {
      ctx.telemetry.logInfo("queue.job.log", message, {
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        ...context,
      });
    },
  });

  ctx.telemetry.emit(QUEUE_EVENTS.JobStarted, {
    queue,
    jobId: delivery.id,
    jobName: delivery.name,
    attempt: delivery.attempt,
    maxAttempts,
    startedAt,
  });
  if (ctx.telemetry.hasObservers) {
    ctx.telemetry.observe({
      kind: "started",
      queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempt: delivery.attempt,
      maxAttempts,
      timestamp: startedAt,
    });
  }
  if (ctx.telemetry.isDebugEnabled) {
    ctx.telemetry.logDebug(
      "queue.job.started",
      `Job "${delivery.name}" (${delivery.id}) started.`,
      {
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts,
      },
    );
  }

  let timedOut = false;
  let timeoutTimer: QueueTimerHandle | undefined;

  const physicalExecution = (async () => {
    try {
      await invokeWithInterceptors(ctx, jobContext, () =>
        Promise.resolve(route.invoke(jobContext)),
      );
    } finally {
      if (lazyScope !== undefined) {
        await safeDisposeScope(ctx.telemetry, lazyScope, queue, delivery.id);
      }
    }
  })();

  try {
    if (timeout !== undefined) {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutTimer = ctx.clock.setTimeout(() => {
          timeoutTimer = undefined;
          timedOut = true;
          const timeoutError = new QueueTimeoutError(queue, delivery.id, timeout);
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeout);
        timeoutTimer.unref?.();
      });
      physicalExecution.catch(() => {});
      await Promise.race([physicalExecution, timeoutPromise]);
    } else {
      await physicalExecution;
    }

    if (timeoutTimer !== undefined) {
      ctx.clock.clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }

    const finishedAt = ctx.clock.now();
    const durationMs = Math.max(0, Math.round(ctx.clock.monotonicNow() - startedMono));
    await delivery.ack();

    ctx.telemetry.emit(QUEUE_EVENTS.JobCompleted, {
      queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempt: delivery.attempt,
      durationMs,
      finishedAt,
    });
    if (ctx.telemetry.hasObservers) {
      ctx.telemetry.observe({
        kind: "completed",
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts,
        durationMs,
        timestamp: finishedAt,
      });
    }
    if (ctx.telemetry.isDebugEnabled) {
      ctx.telemetry.logDebug(
        "queue.job.completed",
        `Job "${delivery.name}" (${delivery.id}) completed.`,
        {
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          durationMs,
        },
      );
    }
  } catch (error) {
    if (timeoutTimer !== undefined) {
      ctx.clock.clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }

    const now = ctx.clock.now();
    const durationMs = Math.max(0, Math.round(ctx.clock.monotonicNow() - startedMono));

    if (timedOut && timeout !== undefined) {
      ctx.telemetry.emit(QUEUE_EVENTS.JobTimedOut, {
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        timeout,
        timestamp: now,
      });
      if (ctx.telemetry.hasObservers) {
        ctx.telemetry.observe({
          kind: "timedOut",
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          maxAttempts,
          durationMs,
          error,
          reason: errorReason(error),
          timestamp: now,
        });
      }
      ctx.telemetry.logError(
        "queue.job.timedOut",
        `Job "${delivery.name}" (${delivery.id}) timed out after ${timeout}ms.`,
        error,
        { queue, jobId: delivery.id, jobName: delivery.name, attempt: delivery.attempt, timeout },
      );
    }

    const unrecoverable = isUnrecoverableError(error);
    const willRetry = !unrecoverable && delivery.attempt < maxAttempts;

    if (willRetry) {
      const delayMs = calculateBackoffDelay(delivery.attempt, backoff);
      const reason = errorReason(error);
      ctx.telemetry.emit(QUEUE_EVENTS.JobRetrying, {
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        nextAttempt: delivery.attempt + 1,
        maxAttempts,
        delayMs,
        reason,
        timestamp: now,
      });
      if (ctx.telemetry.hasObservers) {
        ctx.telemetry.observe({
          kind: "retrying",
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          maxAttempts,
          delayMs,
          durationMs,
          error,
          reason,
          timestamp: now,
        });
      }
      ctx.telemetry.logWarn(
        "queue.job.retrying",
        `Job "${delivery.name}" (${delivery.id}) failed on attempt ${delivery.attempt}/${maxAttempts}; retrying in ${delayMs}ms.`,
        {
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          maxAttempts,
          delayMs,
          reason,
        },
      );

      let driverDelayMs = delayMs;
      if (!ctx.driver.capabilities.nativeRetry && !ctx.driver.capabilities.delay && delayMs > 0) {
        await waitInterruptible(ctx.clock, ctx.shutdownSignal, delayMs);
        driverDelayMs = 0;
      }

      await delivery.nack({
        requeue: true,
        delayMs: driverDelayMs,
        reason,
        error,
        unrecoverable: false,
      });
    } else {
      await settleTerminalFailure(ctx, delivery, error, durationMs, unrecoverable);
    }
  } finally {
    // 超时后物理执行可能仍在运行：必须等到它真正结束才从 inFlight 摘除并 resolveSettled。
    const release = (): void => {
      ctx.inFlight.delete(activeEntry);
      resolveSettled();
    };
    void physicalExecution.then(release, release);
  }
}
