import { packageLogger, type Logger } from "@sunxjs/core";
import type { QueueObservation, QueueObservationKind, QueueObserver } from "@sunxjs/queue";
import { getLogContext, runWithLogContext, updateLogContext } from "../context.ts";
import { isStructuredLogger } from "../logger/index.ts";
import { createTraceparentHeader } from "../trace.ts";

export {
  type QueueLogContextOptions,
  injectQueueTraceHeaders,
  runJobWithLogContext,
  withJobLogContext,
  queueTraceInterceptor,
} from "./context.ts";

export { createTraceparentHeader, getLogContext, runWithLogContext, updateLogContext };

/** `queueLoggingObserver()` 配置选项。 */
export interface QueueLoggingObserverOptions {
  /** 写入日志的 `package` 名称，默认 `"queue"`。 */
  readonly packageName?: string;
  /** 高频入队/开始事件是否输出 `debug` 日志，默认 `true`。 */
  readonly logLifecycleDebug?: boolean;
  /**
   * 仅记录指定类型的观测事件（例如 `["completed"]` 或 `["deadLettered", "timedOut"]`）。
   * 注意：`QueueManager` 内部已按自身 `logger` 输出失败、重试、死信及 debug 生命周期日志；
   * 若接入同一 Logger，请使用 `events` 筛选互补事件或传入独立审计 Logger，避免重复记录。
   */
  readonly events?: readonly QueueObservationKind[];
}

const QUEUE_OBS_FIELDS = [
  ["queue", "string"],
  ["jobId", "string"],
  ["jobName", "string"],
  ["attempt", "number"],
  ["maxAttempts", "number"],
  ["delayMs", "number"],
  ["durationMs", "number"],
  ["reason", "string"],
] as const;

const QUEUE_OBS_ERROR_FIELDS = [
  ["queue", "string"],
  ["jobId", "string"],
  ["jobName", "string"],
  ["attempt", "number"],
  ["maxAttempts", "number"],
  ["delayMs", "number"],
  ["durationMs", "number"],
  ["reason", "string"],
  "error",
] as const;

/**
 * 可插拔的队列结构化日志观测器（实现 `@sunxjs/queue` `QueueObserver`）。
 * 按约定输出稳定的 `queue.job.<kind>` 事件与 camelCase 字段，并完全隔离日志异常。
 *
 * 注意：`QueueManager` 内部已向其 `logger` 输出失败、重试、死信及 `debug` 级别生命周期日志；
 * 请避免用同一个 Logger 无过滤地重复挂载本观测器——如需补充 `info` 级完成审计或独立日志通道，
 * 建议配合 `events` 选项（如 `{ events: ["completed"] }`）或传入独立审计 Logger。
 */
export function queueLoggingObserver(
  logger: Logger,
  options: QueueLoggingObserverOptions = {},
): QueueObserver {
  const log = packageLogger(logger, options.packageName ?? "queue");
  const structuredLog =
    isStructuredLogger(log) && typeof log.template === "function" ? log : undefined;
  const logLifecycleDebug = options.logLifecycleDebug ?? true;
  const allowedEvents = options.events ? new Set<QueueObservationKind>(options.events) : undefined;

  const templates =
    structuredLog !== undefined
      ? {
          enqueued: structuredLog.template("debug", QUEUE_OBS_FIELDS, {
            event: "queue.job.enqueued",
          }),
          started: structuredLog.template("debug", QUEUE_OBS_FIELDS, {
            event: "queue.job.started",
          }),
          completed: structuredLog.template("info", QUEUE_OBS_FIELDS, {
            event: "queue.job.completed",
          }),
          retrying: structuredLog.template("warn", QUEUE_OBS_FIELDS, {
            event: "queue.job.retrying",
          }),
          failed: structuredLog.template("error", QUEUE_OBS_ERROR_FIELDS, {
            event: "queue.job.failed",
          }),
          deadLettered: structuredLog.template("error", QUEUE_OBS_ERROR_FIELDS, {
            event: "queue.job.deadLettered",
          }),
          timedOut: structuredLog.template("error", QUEUE_OBS_ERROR_FIELDS, {
            event: "queue.job.timedOut",
          }),
        }
      : undefined;

  return {
    record(observation: QueueObservation): void {
      const kind = observation.kind;
      if (allowedEvents !== undefined && !allowedEvents.has(kind)) {
        return;
      }
      if ((kind === "enqueued" || kind === "started") && !logLifecycleDebug) {
        return;
      }

      if (structuredLog !== undefined && templates !== undefined) {
        try {
          switch (kind) {
            case "enqueued":
              if (!structuredLog.isLevelEnabled("debug")) return;
              templates.enqueued(
                `Job "${observation.jobName}" enqueued.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
              );
              break;
            case "started":
              if (!structuredLog.isLevelEnabled("debug")) return;
              templates.started(
                `Job "${observation.jobName}" started.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
              );
              break;
            case "completed":
              if (!structuredLog.isLevelEnabled("info")) return;
              templates.completed(
                `Job "${observation.jobName}" completed.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
              );
              break;
            case "retrying":
              if (!structuredLog.isLevelEnabled("warn")) return;
              templates.retrying(
                `Job "${observation.jobName}" scheduled for retry.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
              );
              break;
            case "failed":
              if (!structuredLog.isLevelEnabled("error")) return;
              templates.failed(
                `Job "${observation.jobName}" failed.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
                observation.error,
              );
              break;
            case "deadLettered":
              if (!structuredLog.isLevelEnabled("error")) return;
              templates.deadLettered(
                `Job "${observation.jobName}" deadLettered.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
                observation.error,
              );
              break;
            case "timedOut":
              if (!structuredLog.isLevelEnabled("error")) return;
              templates.timedOut(
                `Job "${observation.jobName}" timedOut.`,
                observation.queue,
                observation.jobId,
                observation.jobName,
                observation.attempt,
                observation.maxAttempts,
                observation.delayMs,
                observation.durationMs,
                observation.reason,
                observation.error,
              );
              break;
          }
        } catch {
          // 日志是旁路能力，异常绝不影响队列运行时。
        }
        return;
      }

      const fields: Record<string, unknown> = {
        event: `queue.job.${kind}`,
        queue: observation.queue,
        jobId: observation.jobId,
        jobName: observation.jobName,
      };
      if (observation.attempt !== undefined) fields.attempt = observation.attempt;
      if (observation.maxAttempts !== undefined) fields.maxAttempts = observation.maxAttempts;
      if (observation.delayMs !== undefined) fields.delayMs = observation.delayMs;
      if (observation.durationMs !== undefined) fields.durationMs = observation.durationMs;
      if (observation.reason !== undefined) fields.reason = observation.reason;

      try {
        switch (kind) {
          case "enqueued":
          case "started":
            log.debug(`Job "${observation.jobName}" ${kind}.`, fields);
            break;
          case "completed":
            log.info(`Job "${observation.jobName}" completed.`, fields);
            break;
          case "retrying":
            log.warn(`Job "${observation.jobName}" scheduled for retry.`, fields);
            break;
          case "failed":
          case "deadLettered":
          case "timedOut":
            log.error(`Job "${observation.jobName}" ${kind}.`, observation.error, fields);
            break;
        }
      } catch {
        // 日志是旁路能力，异常绝不影响队列运行时。
      }
    },
  };
}
