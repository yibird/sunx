import type { EventBus } from "@sunxjs/core";
import { QUEUE_EVENTS, type QueueObservationKind, type QueueObserver } from "@sunxjs/queue";
import { createBoundedCache, tagTelemetrySource } from "../internal.ts";
import { safeTelemetry, type Telemetry, type TelemetryAttributes } from "../telemetry.ts";
import {
  type QueueTelemetryOptions,
  nonEmptyString,
  nonEmptyOrUnknown,
  payloadOf,
  resolveBaseAttributes,
  mergeAttributes,
  type JobMetricCaches,
  recordJobMetrics,
} from "./metrics.ts";

export type { QueueTelemetryOptions } from "./metrics.ts";

/**
 * 将 `@sunxjs/queue` 的 `QueueObserver` 观测记录转发到 Metrics（推荐配合 `QueueModule.forRoot({ observers: [queueTelemetry(telemetry)] })`）。
 * 遵循低基数原则，绝不记录 `jobId` 或原始负载；适配器同步抛错与异步拒绝均会被安全隔离。
 *
 * - 指标：`queue.jobs`、`queue.errors`、`queue.job.duration`（毫秒）、`queue.job.delay`（毫秒）。
 * - 属性：`queue.name`、`queue.job`（缺失或空字符串降级为 `"<unknown>"`）、
 *   `queue.outcome`（`enqueued` / `started` / `completed` / `retrying` / `failed` / `deadLettered` / `timedOut`），
 *   按需附加 `queue.driver`、自定义静态属性，以及 `queue.errors` 上的 `error.type`。
 */
export function queueTelemetry(
  telemetry: Telemetry,
  options: QueueTelemetryOptions = {},
): QueueObserver {
  const { base } = resolveBaseAttributes(options);
  const caches: JobMetricCaches = {
    attrs: createBoundedCache<TelemetryAttributes>(512),
    errorAttrs: createBoundedCache<TelemetryAttributes>(512),
  };

  return tagTelemetrySource(
    {
      record(observation): void {
        recordJobMetrics(telemetry, base, caches, {
          kind: observation.kind,
          queue: observation.queue,
          jobName: observation.jobName,
          durationMs: observation.durationMs,
          delayMs: observation.delayMs,
          error: observation.error,
        });
      },
    },
    telemetry,
  );
}

/**
 * 订阅 `@sunxjs/queue` 通过 Core `EventBus` 发布的全部任务与 Worker 生命周期事件并转发到 Metrics。
 * 返回的取消订阅函数严格幂等，可安全重复调用；应用关闭时 `EventBus` 也会自动清理订阅。
 *
 * - 指标：`queue.jobs`、`queue.errors`、`queue.job.duration`（毫秒）、`queue.job.delay`（毫秒）、`queue.worker.lifecycle`。
 * - 任务事件属性：`queue.name`、`queue.job`、`queue.outcome`，按需附加 `queue.driver` 与自定义静态属性；
 *   `JobTimedOut` 优先使用 `durationMs`，缺失时回退到 `timeout`。
 * - Worker 生命周期事件属性：`queue.name`、`queue.worker.action`（`started` / `stopped`），
 *   按需附加 `queue.driver`（优先使用 `options.driver`，未配置时采用事件负载中的 `driver`）与自定义静态属性。
 */
export function queueEventsTelemetry(
  events: EventBus,
  telemetry: Telemetry,
  options: QueueTelemetryOptions = {},
): () => void {
  const { driver: configuredDriver, base } = resolveBaseAttributes(options);
  const caches: JobMetricCaches = {
    attrs: createBoundedCache<TelemetryAttributes>(512),
    errorAttrs: createBoundedCache<TelemetryAttributes>(512),
  };
  const workerAttrsCache = createBoundedCache<TelemetryAttributes>(256);

  const reportJob =
    (kind: QueueObservationKind) =>
    (payload: unknown): void => {
      const record = payloadOf(payload);
      const durationMs =
        kind === "timedOut" && record.durationMs === undefined ? record.timeout : record.durationMs;
      recordJobMetrics(telemetry, base, caches, {
        kind,
        queue: record.queue,
        jobName: record.jobName,
        durationMs,
        delayMs: record.delayMs,
        error: record.error,
      });
    };

  const reportWorker =
    (action: "started" | "stopped") =>
    (payload: unknown): void => {
      const record = payloadOf(payload);
      const queueName = nonEmptyOrUnknown(record.queue);
      const resolvedDriver = configuredDriver ?? nonEmptyString(record.driver);
      const cacheKey = `${queueName}\0${action}\0${resolvedDriver ?? ""}`;
      let attributes = workerAttrsCache.get(cacheKey);
      if (attributes === undefined) {
        attributes = workerAttrsCache.set(
          cacheKey,
          mergeAttributes(base, {
            "queue.name": queueName,
            "queue.worker.action": action,
            ...(resolvedDriver === undefined ? {} : { "queue.driver": resolvedDriver }),
          }),
        );
      }
      safeTelemetry(() => telemetry.counter?.("queue.worker.lifecycle", 1, attributes));
    };

  const unsubscribers = [
    events.on(QUEUE_EVENTS.JobEnqueued, reportJob("enqueued")),
    events.on(QUEUE_EVENTS.JobStarted, reportJob("started")),
    events.on(QUEUE_EVENTS.JobCompleted, reportJob("completed")),
    events.on(QUEUE_EVENTS.JobRetrying, reportJob("retrying")),
    events.on(QUEUE_EVENTS.JobFailed, reportJob("failed")),
    events.on(QUEUE_EVENTS.JobDeadLettered, reportJob("deadLettered")),
    events.on(QUEUE_EVENTS.JobTimedOut, reportJob("timedOut")),
    events.on(QUEUE_EVENTS.WorkerStarted, reportWorker("started")),
    events.on(QUEUE_EVENTS.WorkerStopped, reportWorker("stopped")),
  ];

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
