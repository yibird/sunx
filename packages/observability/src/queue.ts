import type { EventBus } from "@sunxjs/core";
import { QUEUE_EVENTS, type QueueObservationKind, type QueueObserver } from "@sunxjs/queue";
import { createBoundedCache, tagTelemetrySource, type BoundedCache } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `queueTelemetry()` 与 `queueEventsTelemetry()` 的可选配置项。 */
export interface QueueTelemetryOptions {
  /**
   * 队列驱动或实例标识（如 `"memory"`、`"redis"`、`"bullmq"`、`"rabbitmq"`）。
   * 提供非空字符串时会作为 `queue.driver` 标签附加到所有队列指标，便于在多驱动或集群场景中区分来源。
   */
  readonly driver?: string;
  /**
   * 附加到所有队列指标的低基数静态属性。
   * 内置 `queue.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

/** 提取非空字符串，空字符串或非字符串返回 `undefined`。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 提取非空低基数标签；缺失或空字符串统一降级为 `"<unknown>"`。 */
function nonEmptyOrUnknown(value: unknown): string {
  return nonEmptyString(value) ?? "<unknown>";
}

/** 将任意事件负载安全归一化为普通键值对象，避免缺失或非对象负载导致异常。 */
function payloadOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** 判断数值是否为有效的非负有限数（过滤负数、`NaN` 与 `Infinity`）。 */
function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 判断队列观测分类是否属于失败/异常终态（应计入 `queue.errors`）。 */
function isErrorOutcome(kind: QueueObservationKind): boolean {
  return kind === "failed" || kind === "deadLettered" || kind === "timedOut";
}

/**
 * 判断是否应记录延迟直方图 `queue.job.delay`：
 * - `retrying`：记录所有非负有限退避延迟（含 `0ms` 立即重试）；
 * - `enqueued`：仅记录 `delayMs > 0` 的延迟任务，避免大量非延迟入队的 `0` 稀释延迟分布。
 */
function shouldRecordDelay(kind: QueueObservationKind, delayMs: unknown): delayMs is number {
  if (!isNonNegativeFinite(delayMs)) return false;
  return kind === "retrying" || (kind === "enqueued" && delayMs > 0);
}

/** 初始化期一次性冻结静态基础属性快照，避免热路径重复合并且隔离外部后续修改。 */
function resolveBaseAttributes(options: QueueTelemetryOptions): {
  readonly driver: string | undefined;
  readonly base: TelemetryAttributes | undefined;
} {
  const driver = nonEmptyString(options.driver);
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined || driver !== undefined
      ? Object.freeze({
          ...options.attributes,
          ...(driver === undefined ? {} : { "queue.driver": driver }),
        })
      : undefined;
  return { driver, base };
}

/** 将静态基础属性与内置指标属性合并并冻结，确保内置属性始终优先生效。 */
function mergeAttributes(
  base: TelemetryAttributes | undefined,
  builtIn: TelemetryAttributes,
): TelemetryAttributes {
  return Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn });
}

interface JobMetricCaches {
  readonly attrs: BoundedCache<TelemetryAttributes>;
  readonly errorAttrs: BoundedCache<TelemetryAttributes>;
}

interface JobMetricInput {
  readonly kind: QueueObservationKind;
  readonly queue: unknown;
  readonly jobName: unknown;
  readonly durationMs?: unknown;
  readonly delayMs?: unknown;
  readonly error?: unknown;
}

/** 统一记录单次任务观测或任务事件对应的低基数队列指标，绝不记录 `jobId`。 */
function recordJobMetrics(
  telemetry: Telemetry,
  base: TelemetryAttributes | undefined,
  caches: JobMetricCaches,
  input: JobMetricInput,
): void {
  const queueName = nonEmptyOrUnknown(input.queue);
  const jobName = nonEmptyOrUnknown(input.jobName);
  const cacheKey = `${queueName}\0${jobName}\0${input.kind}`;
  let attributes = caches.attrs.get(cacheKey);
  if (attributes === undefined) {
    attributes = caches.attrs.set(
      cacheKey,
      mergeAttributes(base, {
        "queue.name": queueName,
        "queue.job": jobName,
        "queue.outcome": input.kind,
      }),
    );
  }

  safeTelemetry(() => telemetry.counter?.("queue.jobs", 1, attributes));

  const durationMs = input.durationMs;
  if (isNonNegativeFinite(durationMs)) {
    safeTelemetry(() => telemetry.histogram?.("queue.job.duration", durationMs, attributes));
  }

  const delayMs = input.delayMs;
  if (shouldRecordDelay(input.kind, delayMs)) {
    safeTelemetry(() => telemetry.histogram?.("queue.job.delay", delayMs, attributes));
  }

  if (isErrorOutcome(input.kind)) {
    const errorType = errorTypeOf(input.error);
    let errorAttributes: TelemetryAttributes;
    if (errorType === undefined) {
      errorAttributes = attributes;
    } else {
      const errKey = `${cacheKey}\0${errorType}`;
      const hit = caches.errorAttrs.get(errKey);
      errorAttributes =
        hit ??
        caches.errorAttrs.set(errKey, Object.freeze({ ...attributes, "error.type": errorType }));
    }
    safeTelemetry(() => telemetry.counter?.("queue.errors", 1, errorAttributes));
  }
}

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
