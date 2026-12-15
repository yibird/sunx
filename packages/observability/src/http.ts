import { HttpError, type HttpContext, type HttpMiddleware, type HttpNext } from "@sunxjs/http";
import {
  safeTelemetry,
  silenceRejection,
  type Telemetry,
  type TelemetryAttributes,
  type TelemetrySpan,
  type TelemetryStartSpanOptions,
} from "./telemetry.ts";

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
  if (reason instanceof HttpError) {
    return reason.status === 408 || reason.status === 504;
  }
  return (
    typeof reason === "object" &&
    reason !== null &&
    (reason as { name?: unknown }).name === "TimeoutError"
  );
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
  if (span === undefined || typeof telemetry.withSpan !== "function") {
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
  // 单槽缓存适配连续命中同一路由的热路径，不随路由或状态码基数增长。
  let lastAttributes: TelemetryAttributes | undefined;
  const responseAttributes = (
    method: string,
    route: string,
    status: number,
  ): TelemetryAttributes => {
    if (
      lastAttributes?.["http.request.method"] === method &&
      lastAttributes["http.route"] === route &&
      lastAttributes["http.response.status_code"] === status
    )
      return lastAttributes;
    return (lastAttributes = Object.freeze({
      "http.request.method": method,
      "http.route": route,
      "http.response.status_code": status,
      "http.response.outcome": outcomeOf(status),
    }));
  };

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (ignore !== undefined && safeTelemetry(() => ignore(ctx)) === true) {
        return next();
      }

      const base: TelemetryAttributes = {
        "http.request.method": ctx.method,
        "http.route": routeOf(ctx),
      };
      let parentContext: unknown;
      if (typeof telemetry.extractContext === "function") {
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
        const durationMs = Math.max(0, performance.now() - startedAt);
        if (error !== undefined) {
          safeTelemetry(() => span?.recordError?.(error));
        }
        safeTelemetry(() => span?.setAttributes?.(attributes));
        safeTelemetry(() => span?.end(attributes));
        safeTelemetry(() => telemetry.counter?.("http.server.requests", 1, attributes));
        if (recordAsError) {
          safeTelemetry(() => telemetry.counter?.("http.server.errors", 1, attributes));
        }
        safeTelemetry(() => telemetry.histogram?.("http.server.duration", durationMs, attributes));
      };

      // 若上游因超时或客户端断开中止请求且 next() 永久挂起，通过被动中止钩子兜底结束 Span 防止泄漏。
      const onAbort = (reason?: unknown): void => {
        const timedOut = isTimeoutReason(reason);
        const attributes: TelemetryAttributes = {
          ...base,
          ...(reason instanceof HttpError ? { "http.response.status_code": reason.status } : {}),
          "http.response.outcome": timedOut ? "timeout" : "aborted",
        };
        finalize(attributes, timedOut, reason);
      };

      let unsubscribeAbort: (() => void) | undefined;
      if (typeof ctx.onAbort === "function") {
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
        finalize(responseAttributes(ctx.method, routeOf(ctx), status), status >= 500);
        return response;
      } catch (error) {
        if (error instanceof HttpError) {
          const status = error.status;
          const isServerError = status >= 500;
          const attributes: TelemetryAttributes = {
            ...base,
            "http.response.status_code": status,
            "http.response.outcome": outcomeOf(status),
          };
          finalize(attributes, isServerError, isServerError ? error : undefined);
        } else {
          const attributes: TelemetryAttributes = {
            ...base,
            "http.response.outcome": "error",
          };
          finalize(attributes, true, error);
        }
        throw error;
      } finally {
        unsubscribeAbort?.();
      }
    },
  };
}
