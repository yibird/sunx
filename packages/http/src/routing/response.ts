// @sunxjs/transform-ignore
import { HttpError } from "../errors/index.ts";
import { isTrackedStream } from "../sse/runtime.ts";
import type { RouteResult } from "../types.ts";
import type { SyncResponseSerializer } from "../validation/index.ts";

const JSON_CT = "application/json; charset=utf-8";
const TEXT_CT = "text/plain; charset=utf-8";
const HTML_CT = "text/html; charset=utf-8";
const NO_CONTENT_INIT: ResponseInit = Object.freeze({ status: 204 });

/** Final response statuses that forbid content (RFC 9110 §§15.3.5–6, 15.4.5). */
export function isBodylessStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

export function json(value: unknown, init?: ResponseInit): Response {
  if (init?.status !== undefined && isBodylessStatus(init.status)) return new Response(null, init);
  if (init === undefined || (init.headers === undefined && init.statusText === undefined)) {
    const body = JSON.stringify(value);
    if (body === undefined) return Response.json(value, init);
    const status = init?.status;
    const res =
      status === undefined || status === 200 ? new Response(body) : new Response(body, { status });
    res.headers.set("content-type", JSON_CT);
    return res;
  }
  return Response.json(value, init);
}

function styled(value: string, ct: string, init?: ResponseInit): Response {
  if (init?.status !== undefined && isBodylessStatus(init.status)) return new Response(null, init);
  if (init === undefined || init.headers === undefined) {
    const res =
      init === undefined
        ? new Response(value)
        : new Response(value, { status: init.status, statusText: init.statusText });
    res.headers.set("content-type", ct);
    return res;
  }
  const headers = new Headers(init.headers as Bun.HeadersInit);
  if (!headers.has("content-type")) headers.set("content-type", ct);
  return new Response(value, { ...init, headers });
}

export const text = (value: string, init?: ResponseInit): Response => styled(value, TEXT_CT, init);
export const html = (value: string, init?: ResponseInit): Response => styled(value, HTML_CT, init);
export const redirect = (url: string, status = 302): Response =>
  new Response(null, { status, headers: { location: url } });
export const noContent = (init?: ResponseInit): Response =>
  init === undefined
    ? new Response(null, NO_CONTENT_INIT)
    : new Response(null, { ...init, status: init.status ?? 204 });

const PREPARED = Symbol("sunx.http.preparedHeaders");
export interface PreparedResponseHeaders {
  readonly [PREPARED]: true;
  readonly raw: Headers;
  readonly json: Headers;
  readonly text: Headers;
}

const isPrepared = (v: unknown): v is PreparedResponseHeaders =>
  typeof v === "object" && v !== null && PREPARED in v;

export function prepareResponseHeaders(
  source: Bun.HeadersInit | undefined,
): PreparedResponseHeaders | undefined {
  if (source === undefined) return undefined;
  const raw = new Headers(source);
  const mk = (ct: string) => {
    if (raw.has("content-type")) return raw;
    const h = new Headers(raw);
    h.set("content-type", ct);
    return h;
  };
  return { [PREPARED]: true, raw, json: mk(JSON_CT), text: mk(TEXT_CT) };
}

function withCt(source: Bun.HeadersInit, ct: string): Headers {
  const h = new Headers(source);
  if (!h.has("content-type")) h.set("content-type", ct);
  return h;
}

export function buildSerializedJsonResponse(
  body: string | undefined,
  status: number,
  prepared: PreparedResponseHeaders | undefined,
  raw?: Bun.HeadersInit,
): Response {
  if (body === undefined) {
    throw new HttpError(500, "Route handler returned a non-JSON-serializable value.", {
      expose: false,
    });
  }
  if (!prepared && raw === undefined) {
    const res = status === 200 ? new Response(body) : new Response(body, { status });
    res.headers.set("content-type", JSON_CT);
    return res;
  }
  return new Response(body, {
    status,
    headers: prepared ? prepared.json : withCt(raw!, JSON_CT),
  });
}

export function normalizeResult(
  result: RouteResult,
  responseHeaders?: Bun.HeadersInit | PreparedResponseHeaders,
  explicitStatus?: number,
  defaultStatus = 200,
  responseSerializer?: SyncResponseSerializer,
): Response {
  if (result instanceof Response) return result;
  const prepared = isPrepared(responseHeaders) ? responseHeaders : undefined;
  const raw = prepared ? undefined : (responseHeaders as Bun.HeadersInit | undefined);
  if (isTrackedStream(result)) return result.toResponse(prepared ? prepared.raw : raw);
  return serializeBody(result, prepared, explicitStatus, defaultStatus, responseSerializer, raw);
}

/** Internal entry point for a body whose Response/SSE handling and headers are already resolved. */
export function serializeBody(
  result: unknown,
  prepared: PreparedResponseHeaders | undefined,
  explicitStatus: number | undefined,
  defaultStatus: number,
  responseSerializer?: SyncResponseSerializer,
  raw?: Bun.HeadersInit,
): Response {
  const empty = result === null || result === undefined;
  const status = explicitStatus ?? (empty ? 204 : defaultStatus);
  if (empty || isBodylessStatus(status)) {
    const headers = prepared ? prepared.raw : raw === undefined ? undefined : new Headers(raw);
    return headers === undefined
      ? new Response(null, { status })
      : new Response(null, { status, headers });
  }
  if (responseSerializer !== undefined) {
    const serialized = responseSerializer(result, status);
    if (serialized !== null) {
      return buildSerializedJsonResponse(serialized, status, prepared, raw);
    }
  }
  const isStr = typeof result === "string";
  const body = isStr ? result : JSON.stringify(result);
  if (body === undefined) {
    throw new HttpError(500, "Route handler returned a non-JSON-serializable value.", {
      expose: false,
    });
  }
  const ct = isStr ? TEXT_CT : JSON_CT;
  if (!prepared && raw === undefined) {
    const res = status === 200 ? new Response(body) : new Response(body, { status });
    res.headers.set("content-type", ct);
    return res;
  }
  return new Response(body, {
    status,
    headers: prepared ? (isStr ? prepared.text : prepared.json) : withCt(raw!, ct),
  });
}
