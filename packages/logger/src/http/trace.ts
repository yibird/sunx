import type { Logger } from "@sunxjs/core";
import { HttpError, type HttpContext } from "@sunxjs/http";
import { setProp } from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import {
  createTraceContextFromParsed,
  formatTraceparent,
  generateSpanId,
  isValidSpanId,
  isValidTraceId,
  parseTraceparent,
} from "../trace.ts";
import type { StructuredLogger, TraceContext } from "../types.ts";
import type { HttpRequestTrace, HttpLoggingOptions } from "./types.ts";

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

export function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function defaultLevelForStatus(status: number): ActiveLogLevel {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "info";
}

export function routeOf(ctx: HttpContext): string {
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

export function requestPathOf(ctx: HttpContext): string {
  const rawUrl = ctx.req?.url;
  if (typeof rawUrl === "string" && rawUrl.length > 0) {
    return pathnameFromUrl(rawUrl);
  }
  return ctx.path;
}

export function isTimeoutReason(reason: unknown): boolean {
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
export function resolveRequestTrace(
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

export function applyResponseTraceHeaders(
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

export function appendOptionalHttpFields(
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
