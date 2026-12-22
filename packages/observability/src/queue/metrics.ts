import type { QueueObservationKind } from "@sunxjs/queue";
import type { BoundedCache } from "../internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "../telemetry.ts";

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
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 提取非空低基数标签；缺失或空字符串统一降级为 `"<unknown>"`。 */
export function nonEmptyOrUnknown(value: unknown): string {
  return nonEmptyString(value) ?? "<unknown>";
}

/** 将任意事件负载安全归一化为普通键值对象，避免缺失或非对象负载导致异常。 */
export function payloadOf(value: unknown): Record<string, unknown> {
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
export function resolveBaseAttributes(options: QueueTelemetryOptions): {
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
export function mergeAttributes(
  base: TelemetryAttributes | undefined,
  builtIn: TelemetryAttributes,
): TelemetryAttributes {
  return Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn });
}

export interface JobMetricCaches {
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
export function recordJobMetrics(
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
