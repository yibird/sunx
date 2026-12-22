import type { StructuredLogger } from "../types.ts";

/**
 * 全局 HTTP 结构化访问日志与分布式追踪中间件：
 * - 自动解析/生成标准 W3C `traceparent` 与 `x-request-id`，并与外层 `@sunxjs/observability` OTel Span 自动对齐；
 * - 支持省略 `logger` 参数（`httpLogging(options?)`），在请求期懒解析 `ctx.scope` 中的 `LOGGER`（缺失或失败时安全透传 `next()`）；
 * - 通过 `AsyncLocalStorage` 将 `{ requestId, traceId, spanId }` 透明注入整条请求调用链，
 *   下游所有单例 Service、`@sunxjs/cache`、`@sunxjs/storage`、`@sunxjs/email` 与 `ErrorFilter` 无需显式传参即可自动携带追踪字段；
 * - 优先使用 `@sunxjs/http` 被动 `ctx.onAbort()` 订阅取消事件，避免热路径急切分配 `AbortController`，
 *   并在 `finally` 精确退订；所有日志与钩子异常完全隔离。
 */
export interface HttpLogTemplates {
  readonly startedDebug: (msg: string, method: string, route: string, path: string) => void;
  readonly completedDebug: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    durationMs: number,
  ) => void;
  readonly completedInfo: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    durationMs: number,
  ) => void;
  readonly completedWarn: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    durationMs: number,
  ) => void;
  readonly completedError: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    durationMs: number,
  ) => void;
  readonly failedWarn: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    durationMs: number,
    errorCode?: string,
  ) => void;
  readonly failedError: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    durationMs: number,
    error?: unknown,
  ) => void;
  readonly abortedWarn: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    aborted: boolean,
    timedOut: boolean,
    durationMs: number,
  ) => void;
  readonly abortedError: (
    msg: string,
    method: string,
    route: string,
    path: string,
    status: number,
    aborted: boolean,
    timedOut: boolean,
    durationMs: number,
    error?: unknown,
  ) => void;
}

const HTTP_START_FIELDS = [
  ["method", "string"],
  ["route", "string"],
  ["path", "string"],
] as const;
const HTTP_DONE_FIELDS = [
  ["method", "string"],
  ["route", "string"],
  ["path", "string"],
  ["status", "number"],
  ["durationMs", "number"],
] as const;
const HTTP_FAILED_WARN_FIELDS = [
  ["method", "string"],
  ["route", "string"],
  ["path", "string"],
  ["status", "number"],
  ["durationMs", "number"],
  ["errorCode", "string"],
] as const;
const HTTP_FAILED_ERROR_FIELDS = [
  ["method", "string"],
  ["route", "string"],
  ["path", "string"],
  ["status", "number"],
  ["durationMs", "number"],
  "error",
] as const;
const HTTP_ABORT_WARN_FIELDS = [
  ["method", "string"],
  ["route", "string"],
  ["path", "string"],
  ["status", "number"],
  ["aborted", "boolean"],
  ["timedOut", "boolean"],
  ["durationMs", "number"],
] as const;
const HTTP_ABORT_ERROR_FIELDS = [
  ["method", "string"],
  ["route", "string"],
  ["path", "string"],
  ["status", "number"],
  ["aborted", "boolean"],
  ["timedOut", "boolean"],
  ["durationMs", "number"],
  "error",
] as const;

export function buildHttpLogTemplates(structuredHttpLog: StructuredLogger): HttpLogTemplates {
  return {
    startedDebug: structuredHttpLog.template("debug", HTTP_START_FIELDS, {
      event: "http.request.started",
    }),
    completedDebug: structuredHttpLog.template("debug", HTTP_DONE_FIELDS, {
      event: "http.request.completed",
    }),
    completedInfo: structuredHttpLog.template("info", HTTP_DONE_FIELDS, {
      event: "http.request.completed",
    }),
    completedWarn: structuredHttpLog.template("warn", HTTP_DONE_FIELDS, {
      event: "http.request.completed",
    }),
    completedError: structuredHttpLog.template("error", HTTP_DONE_FIELDS, {
      event: "http.request.completed",
    }),
    failedWarn: structuredHttpLog.template("warn", HTTP_FAILED_WARN_FIELDS, {
      event: "http.request.failed",
    }),
    failedError: structuredHttpLog.template("error", HTTP_FAILED_ERROR_FIELDS, {
      event: "http.request.failed",
    }),
    abortedWarn: structuredHttpLog.template("warn", HTTP_ABORT_WARN_FIELDS, {
      event: "http.request.aborted",
    }),
    abortedError: structuredHttpLog.template("error", HTTP_ABORT_ERROR_FIELDS, {
      event: "http.request.aborted",
    }),
  };
}
