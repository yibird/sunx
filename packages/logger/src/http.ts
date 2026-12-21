import { LOGGER, packageLogger, type LogContext, type Logger, type ModuleRef } from "@sunxjs/core";
import {
  createStateKey,
  HttpError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import {
  getLogContext,
  runWithLogContext,
  runWithOwnedLogContext,
  updateLogContext,
} from "./context.ts";
import { setProp } from "./internal.ts";
import type { ActiveLogLevel } from "./levels.ts";
import { HAS_CONTEXT_PROVIDERS_BRAND, isStructuredLogger } from "./logger.ts";
import {
  createTraceContextFromParsed,
  createTraceparentHeader,
  formatTraceparent,
  generateSpanId,
  isValidSpanId,
  isValidTraceId,
  parseTraceparent,
} from "./trace.ts";
import type { StructuredLogger, TraceContext } from "./types.ts";

export {
  createTraceparentHeader,
  formatTraceparent,
  getLogContext,
  parseTraceparent,
  runWithLogContext,
  updateLogContext,
};

const HTTP_MODULE_REF = Symbol.for("sunx:http:module-ref");
const REQUEST_TRACE_STATE_KEY = createStateKey<HttpRequestTrace>("sunx.logger.http.trace");
const REQUEST_LOGGER_STATE_KEY = createStateKey<Logger>("sunx.logger.http.logger");

interface RequestLogBinding {
  readonly trace: HttpRequestTrace;
  readonly logger: Logger;
}

const REQUEST_LOG_BINDINGS = new WeakMap<HttpContext, RequestLogBinding>();

/** 零正则校验并裁剪可信 `x-request-id`（1..128 位无空白可打印 ASCII 0x21..0x7e）。 */
function sanitizeRequestId(raw: string | null): string | undefined {
  if (raw === null || raw.length === 0) return undefined;
  let s = 0;
  let e = raw.length;
  while (s < e && raw.charCodeAt(s) <= 32) s++;
  while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
  const len = e - s;
  if (len < 1 || len > 128) return undefined;
  for (let i = s; i < e; i++) {
    const c = raw.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return undefined;
  }
  return s === 0 && e === raw.length ? raw : raw.slice(s, e);
}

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
  hasProviders: boolean,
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
  } else if (hasProviders) {
    const provided = safeCall(() => (logger as StructuredLogger).readProviderContext());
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
  let fastTraceparent: string | undefined;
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
    const incomingParsed =
      incomingTraceHeader !== null ? parseTraceparent(incomingTraceHeader) : undefined;
    baseTrace = createTraceContextFromParsed(incomingParsed);
    fastTraceparent = `00-${baseTrace.traceId}-${baseTrace.spanId}-${baseTrace.traceFlags}`;
  }

  // 2. 解析或生成安全的 `requestId`。
  let requestId: string | undefined;
  if (trustRequestId) {
    requestId = sanitizeRequestId(ctx.headers.get(requestIdHeader));
  }
  if (!requestId) {
    const customId = options.generateRequestId
      ? safeCall(() => options.generateRequestId!(ctx))
      : undefined;
    requestId = typeof customId === "string" && customId.length > 0 ? customId : Bun.randomUUIDv7();
  }

  const traceparent = fastTraceparent ?? formatTraceparent(baseTrace);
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
  try {
    if (level === "info") {
      log.info(message, context);
    } else if (level === "warn") {
      log.warn(message, context);
    } else if (level === "error") {
      log.error(message, error, context);
    } else {
      log.debug(message, context);
    }
  } catch {
    // 日志输出端异常必须完全隔离。
  }
}

/** 读取 `httpLogging()` 绑定到当前 HTTP 请求的追踪信息。 */
export function getRequestTrace(ctx: HttpContext): HttpRequestTrace | undefined {
  const bound = REQUEST_LOG_BINDINGS.get(ctx);
  if (bound !== undefined) return bound.trace;
  return typeof ctx.get === "function"
    ? ctx.get(REQUEST_TRACE_STATE_KEY)
    : (ctx.state.get(REQUEST_TRACE_STATE_KEY) as HttpRequestTrace | undefined);
}

/** 读取 `httpLogging()` 绑定到当前 HTTP 请求的请求级 Logger。 */
export function getRequestLogger(ctx: HttpContext): Logger | undefined {
  const bound = REQUEST_LOG_BINDINGS.get(ctx);
  if (bound !== undefined) return bound.logger;
  return typeof ctx.get === "function"
    ? ctx.get(REQUEST_LOGGER_STATE_KEY)
    : (ctx.state.get(REQUEST_LOGGER_STATE_KEY) as Logger | undefined);
}

function hasLoggerContextProviders(logger: Logger): boolean {
  return (
    isStructuredLogger(logger) &&
    (logger as unknown as Record<symbol, unknown>)[HAS_CONTEXT_PROVIDERS_BRAND] !== false
  );
}

function isLoggerLike(value: unknown): value is Logger {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Logger).info === "function" &&
    typeof (value as Logger).error === "function" &&
    typeof (value as Logger).warn === "function" &&
    typeof (value as Logger).debug === "function"
  );
}

/**
 * 全局 HTTP 结构化访问日志与分布式追踪中间件：
 * - 自动解析/生成标准 W3C `traceparent` 与 `x-request-id`，并与外层 `@sunxjs/observability` OTel Span 自动对齐；
 * - 支持省略 `logger` 参数（`httpLogging(options?)`），在请求期懒解析 `ctx.scope` 中的 `LOGGER`（缺失或失败时安全透传 `next()`）；
 * - 通过 `AsyncLocalStorage` 将 `{ requestId, traceId, spanId }` 透明注入整条请求调用链，
 *   下游所有单例 Service、`@sunxjs/cache`、`@sunxjs/storage`、`@sunxjs/email` 与 `ErrorFilter` 无需显式传参即可自动携带追踪字段；
 * - 优先使用 `@sunxjs/http` 被动 `ctx.onAbort()` 订阅取消事件，避免热路径急切分配 `AbortController`，
 *   并在 `finally` 精确退订；所有日志与钩子异常完全隔离。
 */
interface HttpLogTemplates {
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

function buildHttpLogTemplates(structuredHttpLog: StructuredLogger): HttpLogTemplates {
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

function isBundleOutputEnabled(
  structuredHttpLog: StructuredLogger | undefined,
  level: ActiveLogLevel,
): boolean {
  return structuredHttpLog === undefined || structuredHttpLog.isLevelEnabled(level);
}

function applyResponseTraceHeaders(
  response: Response,
  exposeRequestIdHeader: boolean,
  requestIdHeader: string,
  requestId: string,
  exposeTraceparentHeader: boolean,
  traceHeader: string,
  traceparent: string,
): Response {
  if (exposeRequestIdHeader && exposeTraceparentHeader) {
    return attachResponseHeaders(response, requestIdHeader, requestId, traceHeader, traceparent);
  }
  if (exposeRequestIdHeader) {
    return attachResponseHeaders(response, requestIdHeader, requestId);
  }
  if (exposeTraceparentHeader) {
    return attachResponseHeaders(response, traceHeader, traceparent);
  }
  return response;
}

function appendOptionalHttpFields(
  fields: Record<string, unknown>,
  ctx: HttpContext,
  includeQuery: boolean,
  includeUserAgent: boolean,
  extraContext: HttpLoggingOptions["extraContext"],
  response?: Response,
): Record<string, unknown> {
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
      const keys = Object.keys(extra);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        const value = extra[key];
        if (value !== undefined) {
          setProp(fields, key, value);
        }
      }
    }
  }
  return fields;
}

interface CachedLoggerBundle {
  readonly logger: Logger;
  readonly httpLog: Logger;
  readonly structuredHttpLog: StructuredLogger | undefined;
  readonly templates: HttpLogTemplates | undefined;
  readonly hasProviders: boolean;
}

export function httpLogging(options?: HttpLoggingOptions): HttpMiddleware;
export function httpLogging(logger: Logger, options?: HttpLoggingOptions): HttpMiddleware;
export function httpLogging(
  loggerOrOptions?: Logger | HttpLoggingOptions,
  maybeOptions: HttpLoggingOptions = {},
): HttpMiddleware {
  const hasExplicitLogger = isLoggerLike(loggerOrOptions);
  const explicitLogger = hasExplicitLogger ? loggerOrOptions : undefined;
  const options: HttpLoggingOptions = hasExplicitLogger ? maybeOptions : (loggerOrOptions ?? {});
  const pkgName = options.packageName ?? "http";
  const buildBundle = (resolved: Logger): CachedLoggerBundle => {
    const wrapped = packageLogger(resolved, pkgName);
    const structuredHttpLog = isStructuredLogger(wrapped) ? wrapped : undefined;
    return {
      logger: resolved,
      httpLog: wrapped,
      structuredHttpLog,
      templates:
        structuredHttpLog !== undefined && typeof structuredHttpLog.template === "function"
          ? buildHttpLogTemplates(structuredHttpLog)
          : undefined,
      hasProviders: hasLoggerContextProviders(resolved),
    };
  };
  const explicitBundle = explicitLogger !== undefined ? buildBundle(explicitLogger) : undefined;
  const cachedByModuleRef = new WeakMap<object, CachedLoggerBundle>();
  let fallbackCachedLogger: Logger | undefined;
  let fallbackCachedBundle: CachedLoggerBundle | undefined;

  const ignore = options.ignore;
  const traceHeader = options.traceHeader ?? "traceparent";
  const requestIdHeader = options.requestIdHeader ?? "x-request-id";
  const trustRequestId = options.trustRequestId ?? true;
  const exposeRequestIdHeader = options.exposeRequestIdHeader ?? true;
  const exposeTraceparentHeader = options.exposeTraceparentHeader ?? false;
  const logStart = options.logStart ?? false;
  const customLevelForStatus = options.levelForStatus;
  const levelForStatus = customLevelForStatus ?? defaultLevelForStatus;
  const includeUserAgent = options.includeUserAgent ?? false;
  const includeQuery = options.includeQuery ?? false;
  const extraContext = options.extraContext;

  const executeWithBundle = (
    ctx: HttpContext,
    next: HttpNext,
    bundle: CachedLoggerBundle,
  ): Promise<Response> => {
    const { logger, httpLog, structuredHttpLog, templates, hasProviders } = bundle;

    const trace = resolveRequestTrace(
      ctx,
      logger,
      hasProviders,
      options,
      traceHeader,
      requestIdHeader,
      trustRequestId,
    );
    REQUEST_LOG_BINDINGS.set(ctx, { trace, logger: httpLog });

    const asyncFields: Record<string, unknown> =
      trace.parentSpanId === undefined
        ? {
            requestId: trace.requestId,
            traceId: trace.traceId,
            spanId: trace.spanId,
            traceFlags: trace.traceFlags,
          }
        : {
            requestId: trace.requestId,
            traceId: trace.traceId,
            spanId: trace.spanId,
            traceFlags: trace.traceFlags,
            parentSpanId: trace.parentSpanId,
          };

    // 静默快路径：无 logStart 且所有级别（<= error）均已关闭时，仅注入 ALS 与追踪响应头，省去计时、路径切片与 onAbort 订阅。
    if (
      !logStart &&
      customLevelForStatus === undefined &&
      structuredHttpLog !== undefined &&
      !structuredHttpLog.isLevelEnabled("error")
    ) {
      return runWithOwnedLogContext(asyncFields, () =>
        next().then((res) =>
          applyResponseTraceHeaders(
            res,
            exposeRequestIdHeader,
            requestIdHeader,
            trace.requestId,
            exposeTraceparentHeader,
            traceHeader,
            trace.traceparent,
          ),
        ),
      );
    }

    const hasOptionalFields = includeQuery || includeUserAgent || extraContext !== undefined;

    return runWithOwnedLogContext(asyncFields, () => {
      const startedAt = performance.now();
      const actualPath = requestPathOf(ctx);

      if (logStart && isBundleOutputEnabled(structuredHttpLog, "debug")) {
        const msg = `${ctx.method} ${actualPath} started`;
        if (!hasOptionalFields && templates !== undefined) {
          try {
            templates.startedDebug(msg, ctx.method, routeOf(ctx), actualPath);
          } catch {
            // 日志输出端异常必须完全隔离。
          }
        } else {
          const startFields: Record<string, unknown> = {
            method: ctx.method,
            route: routeOf(ctx),
            path: actualPath,
            event: "http.request.started",
          };
          if (hasOptionalFields) {
            appendOptionalHttpFields(
              startFields,
              ctx,
              includeQuery,
              includeUserAgent,
              extraContext,
            );
          }
          writeAtLevel(httpLog, "debug", msg, startFields);
        }
      }

      // 单次结算保护：保证正常响应、抛错与信号中止三条路径中最多输出一条结束日志。
      let finished = false;
      const onAbort = (reason?: unknown): void => {
        if (finished) return;
        finished = true;
        const timedOut = isTimeoutReason(reason);
        const status = reason instanceof HttpError ? reason.status : timedOut ? 504 : 499;
        const level: ActiveLogLevel = status >= 500 ? "error" : "warn";
        if (!isBundleOutputEnabled(structuredHttpLog, level)) return;
        const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
        const msg = `${ctx.method} ${actualPath} ${timedOut ? "timed out" : "aborted"}`;
        if (!hasOptionalFields && templates !== undefined) {
          try {
            if (level === "error") {
              templates.abortedError(
                msg,
                ctx.method,
                routeOf(ctx),
                actualPath,
                status,
                true,
                timedOut,
                durationMs,
                reason,
              );
            } else {
              templates.abortedWarn(
                msg,
                ctx.method,
                routeOf(ctx),
                actualPath,
                status,
                true,
                timedOut,
                durationMs,
              );
            }
          } catch {
            // 日志输出端异常必须完全隔离。
          }
          return;
        }
        const abortFields: Record<string, unknown> = {
          method: ctx.method,
          route: routeOf(ctx),
          path: actualPath,
          event: "http.request.aborted",
          status,
          aborted: true,
          timedOut,
          durationMs,
        };
        if (hasOptionalFields) {
          appendOptionalHttpFields(abortFields, ctx, includeQuery, includeUserAgent, extraContext);
        }
        writeAtLevel(httpLog, level, msg, abortFields, level === "error" ? reason : undefined);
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

      const detachAbort = (): void => {
        if (unsubscribeAbort !== undefined) {
          unsubscribeAbort();
          unsubscribeAbort = undefined;
        } else if (signalAbortHandler !== undefined) {
          ctx.signal.removeEventListener("abort", signalAbortHandler);
          signalAbortHandler = undefined;
        }
      };

      let nextPromise: Promise<Response>;
      try {
        nextPromise = next();
      } catch (syncErr) {
        nextPromise = Promise.reject(syncErr);
      }

      return nextPromise.then(
        (rawResponse) => {
          detachAbort();
          const response = applyResponseTraceHeaders(
            rawResponse,
            exposeRequestIdHeader,
            requestIdHeader,
            trace.requestId,
            exposeTraceparentHeader,
            traceHeader,
            trace.traceparent,
          );

          if (!finished) {
            finished = true;
            const status = response.status;
            const level =
              customLevelForStatus !== undefined
                ? (safeCall(() => levelForStatus(status)) ?? defaultLevelForStatus(status))
                : defaultLevelForStatus(status);
            if (isBundleOutputEnabled(structuredHttpLog, level)) {
              const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
              const msg = `${ctx.method} ${actualPath} ${status}`;
              if (!hasOptionalFields && templates !== undefined) {
                try {
                  if (level === "info") {
                    templates.completedInfo(
                      msg,
                      ctx.method,
                      routeOf(ctx),
                      actualPath,
                      status,
                      durationMs,
                    );
                  } else if (level === "warn") {
                    templates.completedWarn(
                      msg,
                      ctx.method,
                      routeOf(ctx),
                      actualPath,
                      status,
                      durationMs,
                    );
                  } else if (level === "error") {
                    templates.completedError(
                      msg,
                      ctx.method,
                      routeOf(ctx),
                      actualPath,
                      status,
                      durationMs,
                    );
                  } else {
                    templates.completedDebug(
                      msg,
                      ctx.method,
                      routeOf(ctx),
                      actualPath,
                      status,
                      durationMs,
                    );
                  }
                } catch {
                  // 日志输出端异常必须完全隔离。
                }
              } else {
                const doneFields: Record<string, unknown> = {
                  method: ctx.method,
                  route: routeOf(ctx),
                  path: actualPath,
                  event: "http.request.completed",
                  status,
                  durationMs,
                };
                if (hasOptionalFields) {
                  appendOptionalHttpFields(
                    doneFields,
                    ctx,
                    includeQuery,
                    includeUserAgent,
                    extraContext,
                    response,
                  );
                }
                writeAtLevel(httpLog, level, msg, doneFields);
              }
            }
          }

          return response;
        },
        (error) => {
          detachAbort();
          if (!finished) {
            finished = true;
            const status = error instanceof HttpError ? error.status : 500;
            const level =
              customLevelForStatus !== undefined
                ? (safeCall(() => levelForStatus(status)) ?? defaultLevelForStatus(status))
                : defaultLevelForStatus(status);
            if (isBundleOutputEnabled(structuredHttpLog, level)) {
              const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
              const msg = `${ctx.method} ${actualPath} failed (${status})`;
              if (
                !hasOptionalFields &&
                templates !== undefined &&
                (level === "error" || level === "warn")
              ) {
                try {
                  if (level === "error") {
                    templates.failedError(
                      msg,
                      ctx.method,
                      routeOf(ctx),
                      actualPath,
                      status,
                      durationMs,
                      error,
                    );
                  } else {
                    const errorCode =
                      error instanceof HttpError && error.code !== undefined
                        ? error.code
                        : undefined;
                    templates.failedWarn(
                      msg,
                      ctx.method,
                      routeOf(ctx),
                      actualPath,
                      status,
                      durationMs,
                      errorCode,
                    );
                  }
                } catch {
                  // 日志输出端异常必须完全隔离。
                }
              } else {
                const errorFields: Record<string, unknown> = {
                  method: ctx.method,
                  route: routeOf(ctx),
                  path: actualPath,
                  event: "http.request.failed",
                  status,
                  durationMs,
                };
                if (hasOptionalFields) {
                  appendOptionalHttpFields(
                    errorFields,
                    ctx,
                    includeQuery,
                    includeUserAgent,
                    extraContext,
                  );
                }
                if (error instanceof HttpError && level !== "error" && error.code !== undefined) {
                  errorFields.errorCode = error.code;
                }
                writeAtLevel(
                  httpLog,
                  level,
                  msg,
                  errorFields,
                  level === "error" ? error : undefined,
                );
              }
            }
          }
          throw error;
        },
      );
    });
  };

  const resolveFromScopeFallback = async (
    ctx: HttpContext,
    proceed: HttpNext,
    moduleRef: ModuleRef | undefined,
  ): Promise<Response> => {
    let resolved: Logger | undefined;
    try {
      if (ctx.scope && typeof ctx.scope.resolve === "function") {
        resolved = await ctx.scope.resolve(LOGGER);
      }
    } catch {
      return proceed();
    }
    if (!isLoggerLike(resolved)) return proceed();
    if (resolved !== fallbackCachedLogger || fallbackCachedBundle === undefined) {
      fallbackCachedLogger = resolved;
      fallbackCachedBundle = buildBundle(resolved);
    }
    if (moduleRef && typeof moduleRef === "object") {
      cachedByModuleRef.set(moduleRef, fallbackCachedBundle);
    }
    return executeWithBundle(ctx, proceed, fallbackCachedBundle);
  };

  return {
    handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (ignore !== undefined && safeCall(() => ignore(ctx)) === true) {
        return next();
      }
      if (explicitBundle !== undefined) {
        return executeWithBundle(ctx, next, explicitBundle);
      }

      // 优先同步从路由所属 ModuleRef 读取单例 LOGGER，彻底免除每请求创建 ScopeContext 与 RequestTracker 固定开销。
      const moduleRef = (ctx as unknown as Record<symbol, unknown>)[HTTP_MODULE_REF] as
        ModuleRef | undefined;
      if (moduleRef && typeof moduleRef === "object") {
        const hit = cachedByModuleRef.get(moduleRef);
        if (hit !== undefined) {
          return executeWithBundle(ctx, next, hit);
        }
        try {
          const syncLogger = moduleRef.get(LOGGER);
          if (isLoggerLike(syncLogger)) {
            const bundle = buildBundle(syncLogger);
            cachedByModuleRef.set(moduleRef, bundle);
            return executeWithBundle(ctx, next, bundle);
          }
        } catch {
          // 异步工厂尚未落定等边缘场景回退到 scope.resolve
        }
      }

      return resolveFromScopeFallback(ctx, next, moduleRef);
    },
  };
}
