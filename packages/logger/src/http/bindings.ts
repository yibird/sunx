import type { Logger } from "@sunxjs/core";
import { createStateKey, type HttpContext } from "@sunxjs/http";
import type { HttpRequestTrace } from "./types.ts";
import { isFunc } from "@sunxjs/core/internal";

const REQUEST_TRACE_STATE_KEY = createStateKey<HttpRequestTrace>("sunx.logger.http.trace");
const REQUEST_LOGGER_STATE_KEY = createStateKey<Logger>("sunx.logger.http.logger");
const RAW_HTTP_CONTEXT = Symbol.for("sunx:http:raw-context");

interface RequestLogBinding {
  readonly trace: HttpRequestTrace;
  readonly logger: Logger;
}

export const REQUEST_LOG_BINDINGS = new WeakMap<HttpContext, RequestLogBinding>();

function resolveBinding(ctx: HttpContext): RequestLogBinding | undefined {
  const direct = REQUEST_LOG_BINDINGS.get(ctx);
  if (direct !== undefined) return direct;
  const wrapped = ctx as unknown as {
    readonly [RAW_HTTP_CONTEXT]?: HttpContext;
    readonly _ctx?: HttpContext;
  };
  const raw = wrapped[RAW_HTTP_CONTEXT] ?? wrapped._ctx;
  return raw !== undefined && raw !== ctx ? REQUEST_LOG_BINDINGS.get(raw) : undefined;
}

/** 读取 `httpLogging()` 绑定到当前 HTTP 请求的追踪信息。 */
export function getRequestTrace(ctx: HttpContext): HttpRequestTrace | undefined {
  const bound = resolveBinding(ctx);
  if (bound !== undefined) return bound.trace;
  return isFunc(ctx.get)
    ? ctx.get(REQUEST_TRACE_STATE_KEY)
    : (ctx.state.get(REQUEST_TRACE_STATE_KEY) as HttpRequestTrace | undefined);
}

/** 读取 `httpLogging()` 绑定到当前 HTTP 请求的请求级 Logger。 */
export function getRequestLogger(ctx: HttpContext): Logger | undefined {
  const bound = resolveBinding(ctx);
  if (bound !== undefined) return bound.logger;
  return isFunc(ctx.get)
    ? ctx.get(REQUEST_LOGGER_STATE_KEY)
    : (ctx.state.get(REQUEST_LOGGER_STATE_KEY) as Logger | undefined);
}
