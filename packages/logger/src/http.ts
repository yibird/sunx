import { packageLogger, type LogContext, type Logger } from "@sunxjs/core";
import {
  createStateKey,
  HttpError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import { getLogContext, runWithLogContext, updateLogContext } from "./context.ts";
import { SAFE_REQUEST_ID_RE, setProp } from "./internal.ts";
import type { ActiveLogLevel } from "./levels.ts";
import { isStructuredLogger } from "./logger.ts";
import {
  createTraceContextFromParsed,
  createTraceparentHeader,
  formatTraceparent,
  generateSpanId,
  isValidSpanId,
  isValidTraceId,
  parseTraceparent,
} from "./trace.ts";
import type { TraceContext } from "./types.ts";

export {
  createTraceparentHeader,
  formatTraceparent,
  getLogContext,
  parseTraceparent,
  runWithLogContext,
  updateLogContext,
};

const REQUEST_TRACE_STATE_KEY = createStateKey<HttpRequestTrace>("sunx.logger.http.trace");
const REQUEST_LOGGER_STATE_KEY = createStateKey<Logger>("sunx.logger.http.logger");

/** 绑定到单个 HTTP 请求的完整链路追踪信息。 */
export interface HttpRequestTrace extends TraceContext {
  readonly requestId: string;
  /** 可直接透传给下游服务或回写响应头的标准 W3C `traceparent` 字符串。 */
  readonly traceparent: string;
}

/** `httpLogging()` 中间件配置选项。 */
export interface HttpLoggingOptions {
  /**
   * 跳过指定请求的日志与追踪处理（例如 `/health`、`/ready`、`/metrics`）。
   * 回调异常会被安全隔离（按不忽略处理）。
   */
  readonly ignore?: (ctx: HttpContext) => boolean;
  /** 读取入站 W3C Trace Context 的请求头名，默认 `"traceparent"`。 */
  readonly traceHeader?: string;
  /** 读取/回写请求 ID 的头名，默认 `"x-request-id"`。 */
  readonly requestIdHeader?: string;
  /** 是否信任并复用合法入站 `x-request-id` 头，默认 `true`。 */
  readonly trustRequestId?: boolean;
  /** 生成新请求 ID 的工厂；默认使用 Bun 原生有序 `Bun.randomUUIDv7()`。 */
  readonly generateRequestId?: (ctx: HttpContext) => string;
  /** 是否在响应头回写 `x-request-id`，默认 `true`。 */
  readonly exposeRequestIdHeader?: boolean;
  /** 是否在响应头回写标准 `traceparent`，默认 `false`。 */
  readonly exposeTraceparentHeader?: boolean;
  /**
   * 自定义外部追踪解析器（例如显式桥接 OpenTelemetry `trace.getActiveSpan()`）。
   * 若省略且传入的是 `StructuredLogger`，中间件也会自动调用 `logger.readProviderContext()` 复用外层活跃 Span。
   */
  readonly resolveTrace?: (ctx: HttpContext) => Partial<TraceContext> | undefined;
  /** 是否在请求进入时输出一条 `debug` 级别的 `http.request.started` 日志，默认 `false`。 */
  readonly logStart?: boolean;
  /** 按 HTTP 状态码映射访问日志级别；默认 `>= 500` 为 `error`，`>= 400` 为 `warn`，其余为 `info`。 */
  readonly levelForStatus?: (status: number) => ActiveLogLevel;
  /** 是否在访问日志中记录 `userAgent`，默认 `false`。 */
  readonly includeUserAgent?: boolean;
  /** 是否在访问日志中记录 URL 查询串 `query`，默认 `false`（避免无意暴露查询参数令牌）。 */
  readonly includeQuery?: boolean;
  /** 追加自定义访问上下文字段（异常自动隔离）。 */
  readonly extraContext?: (ctx: HttpContext, response?: Response) => LogContext | undefined;
  /** 访问日志使用的 `package` 字段名，默认 `"http"`。 */
  readonly packageName?: string;
}

function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function defaultLevelForStatus(status: number): ActiveLogLevel {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "info";
}

function routeOf(ctx: HttpContext): string {
  return ctx.route?.path || "<unmatched>";
}

function pathnameFromUrl(url: string): string {
  const schemeEnd = url.indexOf("://");
  const pathStart = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  let pathEnd = url.length;
  const queryIndex = url.indexOf("?", pathStart);
  if (queryIndex !== -1 && queryIndex < pathEnd) pathEnd = queryIndex;
  const hashIndex = url.indexOf("#", pathStart);
  if (hashIndex !== -1 && hashIndex < pathEnd) pathEnd = hashIndex;
  return url.slice(pathStart, pathEnd);
}

function requestPathOf(ctx: HttpContext): string {
  const rawUrl = ctx.req?.url;
  if (typeof rawUrl === "string" && rawUrl.length > 0) {
    return pathnameFromUrl(rawUrl);
  }
  return ctx.path;
}

function isTimeoutReason(reason: unknown): boolean {
  if (reason instanceof HttpError) {
    return reason.status === 408 || reason.status === 504;
  }
  return (
    typeof reason === "object" &&
    reason !== null &&
    (reason as { name?: unknown }).name === "TimeoutError"
  );
}

/** 从入站头、外部 Trace 解析器或 Logger provider 确定本次请求的唯一 `HttpRequestTrace`。 */
function resolveRequestTrace(
  ctx: HttpContext,
  logger: Logger,
  options: HttpLoggingOptions,
  traceHeader: string,
  requestIdHeader: string,
  trustRequestId: boolean,
): HttpRequestTrace {
  // 1. 优先复用显式 `resolveTrace` 或 Logger 已激活的外部 provider（如 OTel `httpTelemetry` 激活的 Span）。
  // 若外部已提供有效 `traceId`，跳过重复解析入站 `traceparent` 请求头。
  let externalTrace: Partial<TraceContext> | undefined;
  if (options.resolveTrace) {
    externalTrace = safeCall(() => options.resolveTrace!(ctx));
  } else if (isStructuredLogger(logger)) {
    const provided = safeCall(() => logger.readProviderContext());
    if (provided && (typeof provided.traceId === "string" || typeof provided.spanId === "string")) {
      externalTrace = {
        traceId: typeof provided.traceId === "string" ? provided.traceId.toLowerCase() : undefined,
        spanId: typeof provided.spanId === "string" ? provided.spanId.toLowerCase() : undefined,
        traceFlags:
          typeof provided.traceFlags === "string" ? provided.traceFlags.toLowerCase() : undefined,
      };
    }
  }

  let baseTrace: TraceContext;
  if (externalTrace && isValidTraceId(externalTrace.traceId)) {
    const spanId = isValidSpanId(externalTrace.spanId) ? externalTrace.spanId : generateSpanId();
    baseTrace = {
      version: "00",
      traceId: externalTrace.traceId,
      spanId,
      ...(externalTrace.parentSpanId === undefined
        ? {}
        : { parentSpanId: externalTrace.parentSpanId }),
      traceFlags: externalTrace.traceFlags ?? "01",
    };
  } else {
    const incomingTraceHeader = ctx.headers.get(traceHeader);
    const incomingParsed = parseTraceparent(incomingTraceHeader);
    baseTrace = createTraceContextFromParsed(incomingParsed);
  }

  // 2. 解析或生成安全的 `requestId`。
  let requestId: string | undefined;
  if (trustRequestId) {
    const rawId = ctx.headers.get(requestIdHeader)?.trim();
    if (rawId && SAFE_REQUEST_ID_RE.test(rawId)) {
      requestId = rawId;
    }
  }
  if (!requestId) {
    const customId = options.generateRequestId
      ? safeCall(() => options.generateRequestId!(ctx))
      : undefined;
    requestId = typeof customId === "string" && customId.length > 0 ? customId : Bun.randomUUIDv7();
  }

  const traceparent = formatTraceparent(baseTrace);
  return {
    version: baseTrace.version,
    traceId: baseTrace.traceId,
    spanId: baseTrace.spanId,
    ...(baseTrace.parentSpanId === undefined ? {} : { parentSpanId: baseTrace.parentSpanId }),
    traceFlags: baseTrace.traceFlags,
    requestId,
    traceparent,
  };
}

/** 安全地向 `Response` 附加 1–2 个追踪响应头；若原 `Response` 头不可变（如 `Response.redirect`）则无损克隆。 */
function attachResponseHeaders(
  response: Response,
  name1: string,
  value1: string,
  name2?: string,
  value2?: string,
): Response {
  try {
    response.headers.set(name1, value1);
    if (name2 !== undefined && value2 !== undefined) {
      response.headers.set(name2, value2);
    }
    return response;
  } catch {
    const clonedHeaders = new Headers(response.headers);
    clonedHeaders.set(name1, value1);
    if (name2 !== undefined && value2 !== undefined) {
      clonedHeaders.set(name2, value2);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: clonedHeaders,
    });
  }
}

function writeAtLevel(
  log: Logger,
  level: ActiveLogLevel,
  message: string,
  context: LogContext,
  error?: unknown,
): void {
  safeCall(() => {
    if (level === "error") {
      log.error(message, error, context);
    } else if (level === "warn") {
      log.warn(message, context);
    } else if (level === "debug") {
      log.debug(message, context);
    } else {
      log.info(message, context);
    }
  });
}

/** 读取 `httpLogging()` 绑定到当前 HTTP 请求的追踪信息。 */
export function getRequestTrace(ctx: HttpContext): HttpRequestTrace | undefined {
  return typeof ctx.get === "function"
    ? ctx.get(REQUEST_TRACE_STATE_KEY)
    : (ctx.state.get(REQUEST_TRACE_STATE_KEY) as HttpRequestTrace | undefined);
}

/** 读取 `httpLogging()` 绑定到当前 HTTP 请求的请求级 Logger。 */
export function getRequestLogger(ctx: HttpContext): Logger | undefined {
  return typeof ctx.get === "function"
    ? ctx.get(REQUEST_LOGGER_STATE_KEY)
    : (ctx.state.get(REQUEST_LOGGER_STATE_KEY) as Logger | undefined);
}

/**
 * 全局 HTTP 结构化访问日志与分布式追踪中间件：
 * - 自动解析/生成标准 W3C `traceparent` 与 `x-request-id`，并与外层 `@sunxjs/observability` OTel Span 自动对齐；
 * - 通过 `AsyncLocalStorage` 将 `{ requestId, traceId, spanId }` 透明注入整条请求调用链，
 *   下游所有单例 Service、`@sunxjs/cache`、`@sunxjs/storage`、`@sunxjs/email` 与 `ErrorFilter` 无需显式传参即可自动携带追踪字段；
 * - 优先使用 `@sunxjs/http` 被动 `ctx.onAbort()` 订阅取消事件，避免热路径急切分配 `AbortController`，
 *   并在 `finally` 精确退订；所有日志与钩子异常完全隔离。
 */
export function httpLogging(logger: Logger, options: HttpLoggingOptions = {}): HttpMiddleware {
  const pkgName = options.packageName ?? "http";
  const httpLog = packageLogger(logger, pkgName);
  const structuredHttpLog = isStructuredLogger(httpLog) ? httpLog : undefined;
  const ignore = options.ignore;
  const traceHeader = options.traceHeader ?? "traceparent";
  const requestIdHeader = options.requestIdHeader ?? "x-request-id";
  const trustRequestId = options.trustRequestId ?? true;
  const exposeRequestIdHeader = options.exposeRequestIdHeader ?? true;
  const exposeTraceparentHeader = options.exposeTraceparentHeader ?? false;
  const logStart = options.logStart ?? false;
  const levelForStatus = options.levelForStatus ?? defaultLevelForStatus;
  const includeUserAgent = options.includeUserAgent ?? false;
  const includeQuery = options.includeQuery ?? false;
  const extraContext = options.extraContext;

  const isOutputEnabled = (level: ActiveLogLevel): boolean =>
    structuredHttpLog === undefined || structuredHttpLog.isLevelEnabled(level);

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (ignore !== undefined && safeCall(() => ignore(ctx)) === true) {
        return next();
      }

      const trace = resolveRequestTrace(
        ctx,
        logger,
        options,
        traceHeader,
        requestIdHeader,
        trustRequestId,
      );
      if (typeof ctx.set === "function") {
        ctx.set(REQUEST_TRACE_STATE_KEY, trace);
        ctx.set(REQUEST_LOGGER_STATE_KEY, httpLog);
      } else {
        ctx.state.set(REQUEST_TRACE_STATE_KEY, trace);
        ctx.state.set(REQUEST_LOGGER_STATE_KEY, httpLog);
      }

      const asyncFields: Record<string, unknown> = {
        requestId: trace.requestId,
        traceId: trace.traceId,
        spanId: trace.spanId,
        traceFlags: trace.traceFlags,
      };
      if (trace.parentSpanId !== undefined) {
        asyncFields.parentSpanId = trace.parentSpanId;
      }

      return runWithLogContext(asyncFields, async () => {
        const startedAt = performance.now();
        const actualPath = requestPathOf(ctx);

        const buildBaseFields = (response?: Response): Record<string, unknown> => {
          const fields: Record<string, unknown> = {
            method: ctx.method,
            route: routeOf(ctx),
            path: actualPath,
          };
          if (includeQuery) {
            const queryString = ctx.query.toString();
            if (queryString.length > 0) {
              fields.query = queryString;
            }
          }
          if (includeUserAgent) {
            const ua = ctx.headers.get("user-agent");
            if (ua) fields.userAgent = ua;
          }
          if (extraContext) {
            const extra = safeCall(() => extraContext(ctx, response));
            if (extra && typeof extra === "object") {
              for (const key of Object.keys(extra)) {
                const value = extra[key];
                if (value !== undefined) {
                  setProp(fields, key, value);
                }
              }
            }
          }
          return fields;
        };

        if (logStart && isOutputEnabled("debug")) {
          const startFields = buildBaseFields();
          startFields.event = "http.request.started";
          writeAtLevel(httpLog, "debug", `${ctx.method} ${actualPath} started`, startFields);
        }

        // 单次结算保护：保证正常响应、抛错与信号中止三条路径中最多输出一条结束日志。
        let finished = false;
        const onAbort = (reason?: unknown): void => {
          if (finished) return;
          finished = true;
          const timedOut = isTimeoutReason(reason);
          const status = reason instanceof HttpError ? reason.status : timedOut ? 504 : 499;
          const level: ActiveLogLevel = status >= 500 ? "error" : "warn";
          if (!isOutputEnabled(level)) return;
          const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
          const abortFields = buildBaseFields();
          abortFields.event = "http.request.aborted";
          abortFields.status = status;
          abortFields.aborted = true;
          abortFields.timedOut = timedOut;
          abortFields.durationMs = durationMs;
          writeAtLevel(
            httpLog,
            level,
            `${ctx.method} ${actualPath} ${timedOut ? "timed out" : "aborted"}`,
            abortFields,
            level === "error" ? reason : undefined,
          );
        };

        // 优先使用被动 ctx.onAbort 避免正常请求分配 AbortController；仅当自定义测试桩缺少 onAbort 时回退 ctx.signal。
        let unsubscribeAbort: (() => void) | undefined;
        let signalAbortHandler: (() => void) | undefined;
        if (typeof ctx.onAbort === "function") {
          unsubscribeAbort = ctx.onAbort(onAbort);
        } else {
          signalAbortHandler = () => onAbort(ctx.signal.reason);
          ctx.signal.addEventListener("abort", signalAbortHandler, { once: true });
        }

        try {
          let response = await next();
          if (exposeRequestIdHeader && exposeTraceparentHeader) {
            response = attachResponseHeaders(
              response,
              requestIdHeader,
              trace.requestId,
              traceHeader,
              trace.traceparent,
            );
          } else if (exposeRequestIdHeader) {
            response = attachResponseHeaders(response, requestIdHeader, trace.requestId);
          } else if (exposeTraceparentHeader) {
            response = attachResponseHeaders(response, traceHeader, trace.traceparent);
          }

          if (!finished) {
            finished = true;
            const status = response.status;
            const level = safeCall(() => levelForStatus(status)) ?? defaultLevelForStatus(status);
            if (isOutputEnabled(level)) {
              const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
              const doneFields = buildBaseFields(response);
              doneFields.event = "http.request.completed";
              doneFields.status = status;
              doneFields.durationMs = durationMs;
              writeAtLevel(httpLog, level, `${ctx.method} ${actualPath} ${status}`, doneFields);
            }
          }

          return response;
        } catch (error) {
          if (!finished) {
            finished = true;
            const status = error instanceof HttpError ? error.status : 500;
            const level = safeCall(() => levelForStatus(status)) ?? defaultLevelForStatus(status);
            if (isOutputEnabled(level)) {
              const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
              const errorFields = buildBaseFields();
              errorFields.event = "http.request.failed";
              errorFields.status = status;
              errorFields.durationMs = durationMs;
              if (error instanceof HttpError && level !== "error" && error.code !== undefined) {
                errorFields.errorCode = error.code;
              }
              writeAtLevel(
                httpLog,
                level,
                `${ctx.method} ${actualPath} failed (${status})`,
                errorFields,
                level === "error" ? error : undefined,
              );
            }
          }
          throw error;
        } finally {
          if (unsubscribeAbort !== undefined) {
            unsubscribeAbort();
          } else if (signalAbortHandler !== undefined) {
            ctx.signal.removeEventListener("abort", signalAbortHandler);
          }
        }
      });
    },
  };
}
