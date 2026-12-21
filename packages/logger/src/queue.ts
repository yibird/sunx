import { packageLogger, type LogContext, type Logger } from "@sunxjs/core";
import type {
  JobContext,
  JobHandler,
  QueueInterceptor,
  QueueObservation,
  QueueObservationKind,
  QueueObserver,
} from "@sunxjs/queue";
import { getLogContext, runWithLogContext, updateLogContext } from "./context.ts";
import {
  getHeaderIgnoreCase,
  hasHeaderIgnoreCase,
  SAFE_REQUEST_ID_RE,
  setProp,
} from "./internal.ts";
import { isStructuredLogger } from "./logger.ts";
import { createTraceContext, createTraceparentHeader } from "./trace.ts";

export { createTraceparentHeader, getLogContext, runWithLogContext, updateLogContext };

/** `runJobWithLogContext()` / `withJobLogContext()` / `queueTraceInterceptor()` 配置选项。 */
export interface QueueLogContextOptions {
  /** 入队写入及消费读取 W3C Trace Context 的头键名，默认 `"traceparent"`。 */
  readonly traceHeader?: string;
  /** 入队写入及消费读取请求 ID 的头键名，默认 `"x-request-id"`。 */
  readonly requestIdHeader?: string;
  /** 消费阶段追加的静态或动态任务上下文字段（异常自动隔离）。 */
  readonly extraContext?: (job: JobContext<unknown>) => LogContext | undefined;
}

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

/** 将活跃上下文中的追踪头注入目标可变头字典（不覆盖显式同名头）。 */
function injectTraceHeadersInto(
  target: Record<string, string>,
  source: LogContext | undefined,
  traceHeader: string,
  requestIdHeader: string,
): void {
  if (!source) return;

  if (!hasHeaderIgnoreCase(target, traceHeader)) {
    const traceparent = createTraceparentHeader(source);
    if (traceparent) {
      setProp(target, traceHeader, traceparent);
    }
  }

  if (!hasHeaderIgnoreCase(target, requestIdHeader)) {
    const requestId = typeof source.requestId === "string" ? source.requestId.trim() : undefined;
    if (requestId && SAFE_REQUEST_ID_RE.test(requestId)) {
      setProp(target, requestIdHeader, requestId);
    }
  }
}

/**
 * 在任务入队时把当前活跃日志上下文中的 `traceparent` 与 `x-request-id` 注入 `EnqueueOptions.headers`，
 * 实现从 HTTP 请求到后台异步队列任务的全链路 `traceId` 透传。
 * 已显式提供的同名头不会被覆盖。
 */
export function injectQueueTraceHeaders(
  headers?: Readonly<Record<string, string>>,
  context?: LogContext,
): Record<string, string> {
  const out: Record<string, string> = headers ? { ...headers } : {};
  injectTraceHeadersInto(out, context ?? getLogContext(), "traceparent", "x-request-id");
  return out;
}

/**
 * 从 `JobContext.headers` 恢复上游 `traceparent`（生成当前消费节点的新 `spanId`）与 `x-request-id`，
 * 并绑定 `queue`/`jobId`/`jobName`/`attempt` 到 `AsyncLocalStorage` 后执行回调。
 * 适合在 `@Process()` 装饰器方法内部按需手动调用；推荐优先在模块级注册 `queueTraceInterceptor()` 消除样板代码。
 */
export function runJobWithLogContext<T, R>(
  job: JobContext<T>,
  fn: () => R,
  options: QueueLogContextOptions = {},
): R {
  const traceHeader = options.traceHeader ?? "traceparent";
  const requestIdHeader = options.requestIdHeader ?? "x-request-id";
  const incomingTrace = getHeaderIgnoreCase(job.headers, traceHeader);
  const trace = createTraceContext(incomingTrace);

  const fields: Record<string, unknown> = {
    traceId: trace.traceId,
    spanId: trace.spanId,
    traceFlags: trace.traceFlags,
    queue: job.queue,
    jobId: job.id,
    jobName: job.name,
    attempt: job.attempt,
  };

  if (trace.parentSpanId !== undefined) {
    fields.parentSpanId = trace.parentSpanId;
  }

  const incomingRequestId = getHeaderIgnoreCase(job.headers, requestIdHeader)?.trim();
  if (incomingRequestId && SAFE_REQUEST_ID_RE.test(incomingRequestId)) {
    fields.requestId = incomingRequestId;
  }

  if (options.extraContext) {
    try {
      const extra = options.extraContext(job as JobContext<unknown>);
      if (extra && typeof extra === "object") {
        for (const key of Object.keys(extra)) {
          const value = extra[key];
          if (value !== undefined) {
            setProp(fields, key, value);
          }
        }
      }
    } catch {
      // 自定义上下文钩子异常不得阻断任务消费。
    }
  }

  return runWithLogContext(fields, fn);
}

/** 包装 `JobHandler`，自动为每次任务消费建立完整的分布式链路日志上下文。 */
export function withJobLogContext<T>(
  handler: JobHandler<T>,
  options: QueueLogContextOptions = {},
): JobHandler<T> {
  return (job: JobContext<T>) => runJobWithLogContext(job, () => handler(job), options);
}

/**
 * 一行接入的全局队列链路追踪拦截器（实现 `@sunxjs/queue` `QueueInterceptor`），零单处理器样板代码：
 * 直接传入 `QueueModule.forRoot({ interceptors: [queueTraceInterceptor()] })`：
 * - `onEnqueue`：入队前自动从当前活跃 `AsyncLocalStorage` 注入 `traceparent` 与 `x-request-id`（不覆盖显式头）；
 * - `wrapExecution`：消费前自动通过 `runJobWithLogContext()` 还原上游 `traceId`、生成新 `spanId` 并绑定任务元字段
 *   （同时覆盖函数式 `registerWorker()` 与声明式 `@Processor`/`@Process`）。
 */
export function queueTraceInterceptor(options: QueueLogContextOptions = {}): QueueInterceptor {
  const traceHeader = options.traceHeader ?? "traceparent";
  const requestIdHeader = options.requestIdHeader ?? "x-request-id";

  return {
    onEnqueue(context): void {
      injectTraceHeadersInto(context.headers, getLogContext(), traceHeader, requestIdHeader);
    },
    wrapExecution<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T> {
      return runJobWithLogContext(job, next, options);
    },
  };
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
