import type { LogContext } from "@sunxjs/core";
import { getLogContext, runWithLogContext } from "./context.ts";
import { hasHeaderIgnoreCase, SAFE_REQUEST_ID_RE, setProp } from "./internal.ts";
import { createTraceparentHeader, generateSpanId, generateTraceId } from "./trace.ts";
import { isString } from "@sunxjs/core/internal";

/** 与 `@sunxjs/schedule` `ScheduleExecutionWrapContext` 结构兼容的调度执行上下文（零额外包依赖）。 */
export interface ScheduleTraceContext {
  readonly scheduleId: string;
  readonly name: string;
  readonly runId: string;
  readonly attempt: number;
}

/** 与 `@sunxjs/schedule` `ScheduleExecutionWrapper` 结构兼容的执行包装函数签名。 */
export type ScheduleTraceWrapper = <T>(
  context: ScheduleTraceContext,
  next: () => Promise<T>,
) => Promise<T>;

/** `scheduleTraceWrapper()` 可选配置。 */
export interface ScheduleTraceWrapperOptions {
  /** 为每次定时任务执行追加自定义日志上下文字段（回调异常自动隔离）。 */
  readonly extraContext?: (context: ScheduleTraceContext) => LogContext | undefined;
}

/** 与 `@sunxjs/email` `EmailBeforeSendContext` 结构兼容的发送前邮件上下文（零额外包依赖）。 */
export interface EmailTraceContext {
  readonly headers: Record<string, string>;
}

/** 与 `@sunxjs/email` `EmailBeforeSendHook` 结构兼容的邮件追踪头注入钩子签名。 */
export type EmailTraceHook = (message: EmailTraceContext) => void;

/** `emailTraceHook()` 可选配置。 */
export interface EmailTraceHookOptions {
  /** 注入 W3C Trace Context 的邮件头名，默认 `"traceparent"`。 */
  readonly traceHeader?: string;
  /** 注入请求关联 ID 的邮件头名，默认 `"X-Request-Id"`。 */
  readonly requestIdHeader?: string;
}

/**
 * 零依赖定时任务链路追踪包装器，可直接传入 `ScheduleModule.forRoot({ wrapExecution: scheduleTraceWrapper() })`：
 * 每次调度执行自动开启全新 W3C `traceId` 与 `spanId`，并将
 * `{ traceId, spanId, scheduleId, scheduleName, runId, attempt }` 绑定到 `AsyncLocalStorage`，
 * 使任务内所有下游服务、队列入队与发信日志无需传参即可共享同一条链路上下文。
 */
export function scheduleTraceWrapper(
  options: ScheduleTraceWrapperOptions = {},
): ScheduleTraceWrapper {
  const extraContext = options.extraContext;
  return <T>(context: ScheduleTraceContext, next: () => Promise<T>): Promise<T> => {
    const fields: Record<string, unknown> = {
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      scheduleId: context.scheduleId,
      scheduleName: context.name,
      runId: context.runId,
      attempt: context.attempt,
    };

    if (extraContext !== undefined) {
      try {
        const extra = extraContext(context);
        if (extra && typeof extra === "object") {
          for (const key of Object.keys(extra)) {
            const value = extra[key];
            if (value !== undefined) {
              setProp(fields, key, value);
            }
          }
        }
      } catch {
        // 自定义上下文钩子异常不得阻断定时任务执行。
      }
    }

    return runWithLogContext(fields, next);
  };
}

/**
 * 零依赖邮件发送前追踪头注入钩子，可直接传入 `EmailModule.forRoot({ onBeforeSend: emailTraceHook() })`：
 * 从当前活跃 `AsyncLocalStorage` 上下文读取链路信息，在邮件尚未显式设置对应头时自动附加
 * `traceparent` 与 `X-Request-Id`（大小写不敏感判重，不覆盖调用方显式指定的头）。
 */
export function emailTraceHook(options: EmailTraceHookOptions = {}): EmailTraceHook {
  const traceHeader = options.traceHeader ?? "traceparent";
  const requestIdHeader = options.requestIdHeader ?? "X-Request-Id";

  return (message: EmailTraceContext): void => {
    const source = getLogContext();
    if (!source || !message || typeof message.headers !== "object" || message.headers === null) {
      return;
    }

    const headers = message.headers;
    if (!hasHeaderIgnoreCase(headers, traceHeader)) {
      const traceparent = createTraceparentHeader(source);
      if (traceparent !== undefined) {
        setProp(headers, traceHeader, traceparent);
      }
    }

    if (!hasHeaderIgnoreCase(headers, requestIdHeader)) {
      const requestId = isString(source.requestId) ? source.requestId.trim() : undefined;
      if (requestId && SAFE_REQUEST_ID_RE.test(requestId)) {
        setProp(headers, requestIdHeader, requestId);
      }
    }
  };
}
