import { LOGGER, packageLogger, type LogContext, type Logger, type ModuleRef } from "@sunxjs/core";
import { HttpError, type HttpContext, type HttpMiddleware, type HttpNext } from "@sunxjs/http";
import {
  getLogContext,
  runWithLogContext,
  runWithOwnedLogContext,
  updateLogContext,
} from "../context.ts";
import type { ActiveLogLevel } from "../levels.ts";
import { HAS_CONTEXT_PROVIDERS_BRAND } from "../logger/state.ts";
import { isStructuredLogger } from "../logger/index.ts";
import { createTraceparentHeader, formatTraceparent, parseTraceparent } from "../trace.ts";
import type { StructuredLogger } from "../types.ts";
import { REQUEST_LOG_BINDINGS } from "./bindings.ts";
import type { HttpLoggingOptions } from "./types.ts";
import {
  safeCall,
  defaultLevelForStatus,
  routeOf,
  requestPathOf,
  isTimeoutReason,
  resolveRequestTrace,
  applyResponseTraceHeaders,
  appendOptionalHttpFields,
} from "./trace.ts";
import { type HttpLogTemplates, buildHttpLogTemplates } from "./templates.ts";

export type { HttpRequestTrace, HttpLoggingOptions } from "./types.ts";
export { getRequestTrace, getRequestLogger } from "./bindings.ts";

export {
  createTraceparentHeader,
  formatTraceparent,
  getLogContext,
  parseTraceparent,
  runWithLogContext,
  updateLogContext,
};

const HTTP_MODULE_REF = Symbol.for("sunx:http:module-ref");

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

function isBundleOutputEnabled(
  structuredHttpLog: StructuredLogger | undefined,
  level: ActiveLogLevel,
): boolean {
  return structuredHttpLog === undefined || structuredHttpLog.isLevelEnabled(level);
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
