import type { LogContext } from "@sunxjs/core";
import type { JobContext, JobHandler, QueueInterceptor } from "@sunxjs/queue";
import { getLogContext, runWithLogContext } from "../context.ts";
import {
  getHeaderIgnoreCase,
  hasHeaderIgnoreCase,
  SAFE_REQUEST_ID_RE,
  setProp,
} from "../internal.ts";
import { createTraceContext, createTraceparentHeader } from "../trace.ts";
import { isString } from "@sunxjs/core/internal";

/** `runJobWithLogContext()` / `withJobLogContext()` / `queueTraceInterceptor()` 配置选项。 */
export interface QueueLogContextOptions {
  /** 入队写入及消费读取 W3C Trace Context 的头键名，默认 `"traceparent"`。 */
  readonly traceHeader?: string;
  /** 入队写入及消费读取请求 ID 的头键名，默认 `"x-request-id"`。 */
  readonly requestIdHeader?: string;
  /** 消费阶段追加的静态或动态任务上下文字段（异常自动隔离）。 */
  readonly extraContext?: (job: JobContext<unknown>) => LogContext | undefined;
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
    const requestId = isString(source.requestId) ? source.requestId.trim() : undefined;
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
