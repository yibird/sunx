import { HttpError } from "../error/errors.ts";
import { SseStream } from "../sse/stream.ts";
import type { RouteResult } from "../types.ts";

const JSON_HEADERS = Object.freeze({ "content-type": "application/json; charset=utf-8" });
const TEXT_HEADERS = Object.freeze({ "content-type": "text/plain; charset=utf-8" });
const HTML_HEADERS = Object.freeze({ "content-type": "text/html; charset=utf-8" });
const TEXT_INIT: ResponseInit = Object.freeze({ headers: TEXT_HEADERS });
const HTML_INIT: ResponseInit = Object.freeze({ headers: HTML_HEADERS });
const NO_CONTENT_INIT: ResponseInit = Object.freeze({ status: 204 });

/** 创建 JSON `Response`（默认 `application/json; charset=utf-8`）。 */
export function json(value: unknown, init?: ResponseInit): Response {
  return init === undefined ? Response.json(value) : Response.json(value, init);
}

/** 创建纯文本 `Response`（未指定 `content-type` 时补齐 `text/plain; charset=utf-8`）。 */
export function text(value: string, init?: ResponseInit): Response {
  if (init === undefined) return new Response(value, TEXT_INIT);
  if (init.headers === undefined) {
    return new Response(value, {
      status: init.status,
      statusText: init.statusText,
      headers: TEXT_HEADERS,
    });
  }
  const headers = new Headers(init.headers as Bun.HeadersInit);
  if (!headers.has("content-type")) headers.set("content-type", "text/plain; charset=utf-8");
  return new Response(value, { ...init, headers });
}

/** 创建 HTML `Response`（未指定 `content-type` 时补齐 `text/html; charset=utf-8`）。 */
export function html(value: string, init?: ResponseInit): Response {
  if (init === undefined) return new Response(value, HTML_INIT);
  if (init.headers === undefined) {
    return new Response(value, {
      status: init.status,
      statusText: init.statusText,
      headers: HTML_HEADERS,
    });
  }
  const headers = new Headers(init.headers as Bun.HeadersInit);
  if (!headers.has("content-type")) headers.set("content-type", "text/html; charset=utf-8");
  return new Response(value, { ...init, headers });
}

/** 创建重定向响应，默认状态码 302。 */
export function redirect(url: string, status = 302): Response {
  return new Response(null, { status, headers: { location: url } });
}

/** 创建无响应体的空响应，默认状态码 204。 */
export function noContent(init?: ResponseInit): Response {
  if (init === undefined) return new Response(null, NO_CONTENT_INIT);
  return new Response(null, { ...init, status: init.status ?? 204 });
}

const PREPARED_HEADERS = Symbol("sunx.http.preparedHeaders");

/** 启动期预归一化的静态响应头，避免热路径在每次请求中重复构造 `Headers`。 */
export interface PreparedResponseHeaders {
  readonly [PREPARED_HEADERS]: true;
  readonly raw: Headers;
  readonly json: Headers;
  readonly text: Headers;
}

function isPreparedHeaders(value: unknown): value is PreparedResponseHeaders {
  return typeof value === "object" && value !== null && PREPARED_HEADERS in value;
}

/** 在启动期一次性预处理路由静态 `responseHeaders`，为 JSON / 文本 / 空体分别准备好头集合。 */
export function prepareResponseHeaders(
  source: Bun.HeadersInit | undefined,
): PreparedResponseHeaders | undefined {
  if (source === undefined) return undefined;
  const raw = new Headers(source);
  const hasContentType = raw.has("content-type");
  const jsonHeaders = hasContentType ? raw : new Headers(raw);
  if (!hasContentType) jsonHeaders.set("content-type", "application/json; charset=utf-8");
  const textHeaders = hasContentType ? raw : new Headers(raw);
  if (!hasContentType) textHeaders.set("content-type", "text/plain; charset=utf-8");
  return { [PREPARED_HEADERS]: true, raw, json: jsonHeaders, text: textHeaders };
}

function withContentType(
  source: Bun.HeadersInit | undefined,
  fallback: string,
): Headers | undefined {
  if (!source) return undefined;
  const headers = new Headers(source);
  if (!headers.has("content-type")) headers.set("content-type", fallback);
  return headers;
}

/**
 * 统一 Controller 返回值：Response 原样，SseStream 转为流响应，对象 JSON，字符串 text，空值 204。
 * `explicitStatus` 来自 `RouteSchemas.status`；未声明时普通返回使用 `defaultStatus`
 * （POST 201、其它 200），空值仍为 204；204/304 状态强制剥离响应体以遵循 RFC 9110。
 */
export function normalizeResult(
  result: RouteResult,
  responseHeaders?: Bun.HeadersInit | PreparedResponseHeaders,
  explicitStatus?: number,
  defaultStatus = 200,
): Response {
  if (result instanceof Response) return result;
  const prepared = isPreparedHeaders(responseHeaders) ? responseHeaders : undefined;
  const rawHeaders: Bun.HeadersInit | undefined = prepared
    ? undefined
    : (responseHeaders as Bun.HeadersInit | undefined);

  if (result instanceof SseStream) return result.toResponse(prepared ? prepared.raw : rawHeaders);
  if (result === null || result === undefined) {
    const headers = prepared
      ? prepared.raw
      : rawHeaders === undefined
        ? undefined
        : new Headers(rawHeaders);
    return new Response(null, {
      status: explicitStatus ?? 204,
      ...(headers === undefined ? {} : { headers }),
    });
  }

  const status = explicitStatus ?? defaultStatus;
  // RFC 9110 §15.3.5 / §15.4.5：204 与 304 响应禁止携带消息体。
  if (status === 204 || status === 304) {
    const headers = prepared
      ? prepared.raw
      : rawHeaders === undefined
        ? undefined
        : new Headers(rawHeaders);
    return new Response(null, {
      status,
      ...(headers === undefined ? {} : { headers }),
    });
  }

  // 默认分支（无自定义响应头）：先以最少参数构造 Response，再补 content-type。
  // Bun 的 `new Response(body, { headers })` 会解析并复制一份 Headers；
  // 无 init 的 Response 头集合是惰性的，直接 set 更省一次头解析，且头结果逐位等价。
  const noCustomHeaders = !prepared && rawHeaders === undefined;
  const init = status === 200 ? undefined : { status };

  if (typeof result === "string") {
    if (noCustomHeaders) {
      const response = init === undefined ? new Response(result) : new Response(result, init);
      response.headers.set("content-type", "text/plain; charset=utf-8");
      return response;
    }
    const headers = prepared
      ? prepared.text
      : withContentType(rawHeaders, "text/plain; charset=utf-8");
    return new Response(result, {
      status,
      headers: headers ?? TEXT_HEADERS,
    });
  }

  const serialized = JSON.stringify(result);
  if (serialized === undefined) {
    throw new HttpError(500, "Route handler returned a non-JSON-serializable value.", {
      expose: false,
    });
  }
  if (noCustomHeaders) {
    const response = init === undefined ? new Response(serialized) : new Response(serialized, init);
    response.headers.set("content-type", "application/json; charset=utf-8");
    return response;
  }
  const headers = prepared
    ? prepared.json
    : withContentType(rawHeaders, "application/json; charset=utf-8");
  return new Response(serialized, {
    status,
    headers: headers ?? JSON_HEADERS,
  });
}
