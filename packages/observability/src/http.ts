import { isFunc, isObject, silenceRejection } from "@sunxjs/core/internal";
import type { HttpContext, HttpMiddleware, HttpNext } from "@sunxjs/http";
import { tagTelemetrySource } from "./internal.ts";
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
  type TelemetrySpan,
  type TelemetryStartSpanOptions,
} from "./telemetry.ts";

const HTTP_ERROR_BRAND = Symbol.for("sunx:http:error");

/**
 * 零运行时依赖地识别 `@sunxjs/http` `HttpError` 及其子类（同时兼容旧版无符号标记实例与多副本隔离场景）。
 */
function isHttpErrorLike(value: unknown): value is Error & { readonly status: number } {
  if (!(value instanceof Error)) return false;
  const candidate = value as unknown as {
    readonly [HTTP_ERROR_BRAND]?: unknown;
    readonly status?: unknown;
    readonly toHeaders?: unknown;
  };
  if (candidate[HTTP_ERROR_BRAND] === true && typeof candidate.status === "number") {
    return true;
  }
  return (
    typeof candidate.status === "number" &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 400 &&
    candidate.status <= 599 &&
    isFunc(candidate.toHeaders)
  );
}

/** `httpTelemetry()` 中间件的可选配置项。 */
export interface HttpTelemetryOptions {
  /** Span 名称，默认 `http.server.request`。 */
  readonly spanName?: string;
  /**
   * 可选请求过滤函数；返回 `true` 时跳过当前请求的 span 与指标采集并直接透传 `next()`。
   * 常见用途：忽略 `/health`、`/ready`、`/metrics` 等高频探针路由。
   * 若回调自身抛错会被安全隔离（按不忽略处理），不会影响业务请求。
   */
  readonly ignore?: (ctx: HttpContext) => boolean;
}

/** 提取低基数路由模板，避免将原始 URL 路径写入指标标签导致高基数爆炸。 */
function routeOf(ctx: HttpContext): string {
  return ctx.route?.path || "<unmatched>";
}

/** 按 HTTP 状态码归类响应结果语义。 */
function outcomeOf(status: number): "success" | "client_error" | "server_error" {
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  return "success";
}

/**
 * 判断取消原因是否属于请求超时：
 * - `@sunxjs/http` 服务器超时会以 `HttpError(504)` 中止 `ctx.signal`（同样兼容 `408`）；
 * - Web 标准 `AbortSignal.timeout()` 会以 `TimeoutError` 中止信号。
 */
function isTimeoutReason(reason: unknown): boolean {
  if (isHttpErrorLike(reason)) {
    return reason.status === 408 || reason.status === 504;
  }
  return isObject(reason) && (reason as { name?: unknown }).name === "TimeoutError";
}

/**
 * 在可选 `telemetry.withSpan()` 激活的追踪上下文中调用 `next()`。
 * 适配器抛错或忘记调用 `run()` 时安全回退到直接执行 `next()`；业务侧 `next()` 同步抛错则原样透传。
 */
function invokeNext(
  telemetry: Telemetry,
  span: TelemetrySpan | undefined,
  next: HttpNext,
): Promise<Response> {
  if (span === undefined || !isFunc(telemetry.withSpan)) {
    return next();
  }
  let invoked = false;
  let captured: Promise<Response> | undefined;
  let hasCaptured = false;
  try {
    const returned = telemetry.withSpan(span, () => {
      invoked = true;
      captured = next();
      hasCaptured = true;
      return captured;
    });
    if (returned !== captured) {
      silenceRejection(returned);
    }
  } catch (error) {
    if (invoked && !hasCaptured) {
      throw error;
    }
  }
  return hasCaptured ? captured! : next();
}

/**
 * 全局 HTTP Metrics / Tracing 中间件。建议放在中间件链最前面以覆盖后续中间件与路由处理器；
 * 自动提取上游分布式追踪头（W3C `traceparent` 等），记录服务端追踪跨度、请求总数、服务端错误计数与耗时直方图。
 * 所有适配器异常均被隔离，不影响响应。
 *
 * - 指标：`http.server.requests`、`http.server.errors`、`http.server.duration`（毫秒）。
 * - 分布式追踪：若适配器实现 `extractContext`，会从 `ctx.headers` 提取父级上下文并以 `{ parentContext, kind: "server" }` 开启 Span。
 * - `HttpError` 识别：4xx 记为 `client_error`（不计入 `http.server.errors`），5xx 记为 `server_error` 并计入错误；
 *   非 `HttpError` 异常记为 `error` 并计入错误；返回 `status >= 500` 的响应同样计入 `http.server.errors`。
 * - 所有已结算请求（含抛错与取消）均递增 `http.server.requests`，确保错误率 `errors / requests` 口径一致。
 * - 优先使用 `@sunxjs/http` 被动式 `ctx.onAbort`（无 `onAbort` 时回退 `ctx.signal`），防止挂起处理器造成 Span 泄漏且避免快路径提前实例化 `AbortController`。
 */
export function httpTelemetry(
  telemetry: Telemetry,
  options: HttpTelemetryOptions = {},
): HttpMiddleware {
  const spanName = options.spanName ?? "http.server.request";
  const ignore = options.ignore;
  // 按 RouteInfo 引用缓存冻结属性对象，确保 PrometheusTelemetry WeakMap 热路径稳定命中。
  const baseByRoute = new WeakMap<object, TelemetryAttributes>();
  const responseByRoute = new WeakMap<object, Map<number, TelemetryAttributes>>();
  const outcomeByRoute = new WeakMap<object, Map<string, TelemetryAttributes>>();
  const unmatchedBaseByMethod = new Map<string, TelemetryAttributes>();
  const unmatchedResponseByMethod = new Map<string, Map<number, TelemetryAttributes>>();
  const unmatchedOutcomeByMethod = new Map<string, Map<string, TelemetryAttributes>>();
  const MAX_METHODS = 32;
  const MAX_STATUSES = 64;
  const MAX_OUTCOMES = 64;

  const baseAttributes = (
    routeObj: object | undefined,
    method: string,
    route: string,
  ): TelemetryAttributes => {
    if (routeObj !== undefined) {
      let cached = baseByRoute.get(routeObj);
      if (cached !== undefined && cached["http.request.method"] === method) {
        return cached;
      }
      cached = Object.freeze({
        "http.request.method": method,
        "http.route": route,
      });
      if (cached["http.request.method"] === method && !baseByRoute.has(routeObj)) {
        baseByRoute.set(routeObj, cached);
      }
      return cached;
    }
    let cached = unmatchedBaseByMethod.get(method);
    if (cached !== undefined) return cached;
    cached = Object.freeze({
      "http.request.method": method,
      "http.route": "<unmatched>",
    });
    if (unmatchedBaseByMethod.size < MAX_METHODS) {
      unmatchedBaseByMethod.set(method, cached);
    }
    return cached;
  };

  const responseAttributes = (
    routeObj: object | undefined,
    method: string,
    route: string,
    status: number,
  ): TelemetryAttributes => {
    if (routeObj !== undefined) {
      let byStatus = responseByRoute.get(routeObj);
      if (byStatus !== undefined) {
        const hit = byStatus.get(status);
        if (hit !== undefined && hit["http.request.method"] === method) {
          return hit;
        }
      } else {
        byStatus = new Map<number, TelemetryAttributes>();
        responseByRoute.set(routeObj, byStatus);
      }
      const frozen = Object.freeze({
        "http.request.method": method,
        "http.route": route,
        "http.response.status_code": status,
        "http.response.outcome": outcomeOf(status),
      });
      if (byStatus.size < MAX_STATUSES && !byStatus.has(status)) {
        byStatus.set(status, frozen);
      }
      return frozen;
    }
    let byStatus = unmatchedResponseByMethod.get(method);
    if (byStatus !== undefined) {
      const hit = byStatus.get(status);
      if (hit !== undefined) return hit;
    } else if (unmatchedResponseByMethod.size < MAX_METHODS) {
      byStatus = new Map<number, TelemetryAttributes>();
      unmatchedResponseByMethod.set(method, byStatus);
    }
    const frozen = Object.freeze({
      "http.request.method": method,
      "http.route": "<unmatched>",
      "http.response.status_code": status,
      "http.response.outcome": outcomeOf(status),
    });
    if (byStatus !== undefined && byStatus.size < MAX_STATUSES) {
      byStatus.set(status, frozen);
    }
    return frozen;
  };

  const outcomeAttributes = (
    routeObj: object | undefined,
    method: string,
    route: string,
    outcome: "error" | "timeout" | "aborted",
    status?: number,
  ): TelemetryAttributes => {
    const key = status === undefined ? outcome : `${outcome}:${status}`;
    if (routeObj !== undefined) {
      let byKey = outcomeByRoute.get(routeObj);
      if (byKey !== undefined) {
        const hit = byKey.get(key);
        if (hit !== undefined && hit["http.request.method"] === method) {
          return hit;
        }
      } else {
        byKey = new Map<string, TelemetryAttributes>();
        outcomeByRoute.set(routeObj, byKey);
      }
      const frozen = Object.freeze({
        "http.request.method": method,
        "http.route": route,
        ...(status === undefined ? {} : { "http.response.status_code": status }),
        "http.response.outcome": outcome,
      });
      if (byKey.size < MAX_OUTCOMES && !byKey.has(key)) {
        byKey.set(key, frozen);
      }
      return frozen;
    }
    let byKey = unmatchedOutcomeByMethod.get(method);
    if (byKey !== undefined) {
      const hit = byKey.get(key);
      if (hit !== undefined) return hit;
    } else if (unmatchedOutcomeByMethod.size < MAX_METHODS) {
      byKey = new Map<string, TelemetryAttributes>();
      unmatchedOutcomeByMethod.set(method, byKey);
    }
    const frozen = Object.freeze({
      "http.request.method": method,
      "http.route": "<unmatched>",
      ...(status === undefined ? {} : { "http.response.status_code": status }),
      "http.response.outcome": outcome,
    });
    if (byKey !== undefined && byKey.size < MAX_OUTCOMES) {
      byKey.set(key, frozen);
    }
    return frozen;
  };

  return tagTelemetrySource(
    {
      async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
        if (ignore !== undefined && safeTelemetry(() => ignore(ctx)) === true) {
          return next();
        }

        const routeObj = ctx.route as object | undefined;
        const method = ctx.method;
        const route = routeOf(ctx);
        const base = baseAttributes(routeObj, method, route);
        let parentContext: unknown;
        if (isFunc(telemetry.extractContext)) {
          const headers = ctx.headers as Headers | undefined;
          if (headers !== undefined) {
            parentContext = safeTelemetry(() => telemetry.extractContext!(headers));
          }
        }
        const spanOptions: TelemetryStartSpanOptions =
          parentContext === undefined ? { kind: "server" } : { parentContext, kind: "server" };
        const span = safeTelemetry(() => telemetry.startSpan?.(spanName, base, spanOptions));
        const startedAt = performance.now();

        // 单次结算保护：保证 Span.end() 与请求指标在正常完成、抛错或信号中止三条路径中最多触发一次。
        let finished = false;
        const finalize = (
          attributes: TelemetryAttributes,
          recordAsError: boolean,
          error?: unknown,
        ): void => {
          if (finished) return;
          finished = true;
          const duration = Math.max(0, performance.now() - startedAt);
          if (error !== undefined) {
            safeTelemetry(() => span?.recordError?.(error));
          }
          safeTelemetry(() => span?.setAttributes?.(attributes));
          safeTelemetry(() => span?.end(attributes));
          safeTelemetry(() => telemetry.counter?.("http.server.requests", 1, attributes));
          if (recordAsError) {
            safeTelemetry(() => telemetry.counter?.("http.server.errors", 1, attributes));
          }
          safeTelemetry(() => telemetry.histogram?.("http.server.duration", duration, attributes));
        };

        // 若上游因超时或客户端断开中止请求且 next() 永久挂起，通过被动中止钩子兜底结束 Span 防止泄漏。
        const onAbort = (reason?: unknown): void => {
          const timedOut = isTimeoutReason(reason);
          const status = isHttpErrorLike(reason) ? reason.status : undefined;
          finalize(
            outcomeAttributes(routeObj, method, route, timedOut ? "timeout" : "aborted", status),
            timedOut,
            reason,
          );
        };

        let unsubscribeAbort: (() => void) | undefined;
        if (isFunc(ctx.onAbort)) {
          unsubscribeAbort = ctx.onAbort(onAbort);
        } else {
          const signal = ctx.signal as AbortSignal | undefined;
          if (signal !== undefined && !signal.aborted) {
            const onSignalAbort = (): void => onAbort(signal.reason);
            signal.addEventListener("abort", onSignalAbort, { once: true });
            unsubscribeAbort = () => signal.removeEventListener("abort", onSignalAbort);
          }
        }

        try {
          const response = await invokeNext(telemetry, span, next);
          const status = response.status;
          finalize(responseAttributes(routeObj, method, route, status), status >= 500);
          return response;
        } catch (error) {
          if (isHttpErrorLike(error)) {
            const status = error.status;
            const isServerError = status >= 500;
            finalize(
              responseAttributes(routeObj, method, route, status),
              isServerError,
              isServerError ? error : undefined,
            );
          } else {
            finalize(outcomeAttributes(routeObj, method, route, "error"), true, error);
          }
          throw error;
        } finally {
          unsubscribeAbort?.();
        }
      },
    },
    telemetry,
  );
}
