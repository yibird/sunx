// @sunxjs/transform-ignore
import type { InjectionToken, ModuleInput } from "@sunxjs/core";
import { HttpDefinitionError } from "../errors.ts";
import type { HttpMethod, RouteInfo } from "../types.ts";
import { EMPTY_META, type InjectRequestOptions } from "./types.ts";

/** Detects ES6 classes by their non-writable `prototype` descriptor (distinct from plain functions). */
export function isEsClass(fn: Function): boolean {
  const desc = Object.getOwnPropertyDescriptor(fn, "prototype");
  return desc !== undefined && desc.writable === false;
}

const UNMATCHED = new Map<string, RouteInfo>();

/** Returns a cached frozen sentinel `RouteInfo` for unmatched requests (404 / global middleware). */
export const unmatchedInfo = (method: HttpMethod): RouteInfo => {
  let r = UNMATCHED.get(method);
  if (!r) {
    r = Object.freeze({
      method,
      path: "",
      controller: "",
      handler: "",
      module: "",
      metadata: EMPTY_META,
      sse: false,
    });
    if (UNMATCHED.size < 32) UNMATCHED.set(method, r);
  }
  return r;
};

/** Formats a DI token for startup error messages. */
export const tokenName = (t: InjectionToken<unknown>) =>
  typeof t === "function"
    ? t.name || "<anonymous class>"
    : typeof t === "symbol"
      ? (t.description ?? t.toString())
      : t;

/** Formats a module definition or dynamic module wrapper for startup error messages. */
export const moduleLabel = (m: ModuleInput): string => {
  if (typeof m === "function") return m.name || "<anonymous>";
  if (m && typeof m === "object") {
    const own = (m as { name?: unknown }).name;
    if (typeof own === "string" && own) return own;
    const base = (m as { module?: unknown }).module;
    if (base !== undefined) return moduleLabel(base as ModuleInput);
  }
  return "<anonymous>";
};

/** Normalizes `:param` names to `:*` so colliding routes with different param names are caught. */
export const structuralPath = (p: string) =>
  p
    .split("/")
    .map((s) => (s.startsWith(":") ? ":*" : s))
    .join("/");

export const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

export const isAsyncIterable = (v: unknown): v is AsyncIterable<unknown> =>
  typeof v === "object" && v !== null && Symbol.asyncIterator in v;

/** Preformatted 503 response returned when rejecting requests during graceful drain. */
export const unavailable = () =>
  new Response("Service Unavailable", {
    status: 503,
    headers: { connection: "close", "retry-after": "1" },
  });

const jsonErr = (status: number, body: string) => {
  const r = new Response(body, { status });
  r.headers.set("content-type", "application/json; charset=utf-8");
  return r;
};

export const notFound = () => jsonErr(404, '{"statusCode":404,"message":"Not Found"}');
export const fallback500 = () =>
  jsonErr(500, '{"statusCode":500,"message":"Internal Server Error"}');

export const checkPort = (p: number) => {
  if (!Number.isInteger(p) || p < 0 || p > 65_535)
    throw new HttpDefinitionError("HTTP port must be an integer between 0 and 65535.");
};

const isBodyInit = (v: unknown): v is Bun.BodyInit =>
  typeof v === "string" ||
  v instanceof Uint8Array ||
  v instanceof ArrayBuffer ||
  ArrayBuffer.isView(v) ||
  v instanceof FormData ||
  v instanceof URLSearchParams ||
  v instanceof Blob ||
  v instanceof ReadableStream;

/**
 * Normalizes `Request`, path string, or `InjectRequestOptions` into a `Request` plus optional
 * synthetic `remoteAddress` for in-process dispatch (`server.fetch()` / `app.inject()`).
 */
export function toInjectRequest(input: Request | string | InjectRequestOptions): {
  readonly request: Request;
  readonly remoteAddress?: string;
} {
  if (input instanceof Request) return { request: input };
  if (typeof input === "string") {
    return {
      request: new Request(
        /^https?:\/\//i.test(input)
          ? input
          : `http://localhost${input.startsWith("/") ? input : `/${input}`}`,
      ),
    };
  }
  const target = input.url ?? input.path ?? "/";
  const url = /^https?:\/\//i.test(target)
    ? new URL(target)
    : new URL(target.startsWith("/") ? target : `/${target}`, "http://localhost");
  if (input.query instanceof URLSearchParams)
    for (const [k, v] of input.query) url.searchParams.append(k, v);
  else if (input.query) {
    for (const [k, v] of Object.entries(input.query)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const x of v) url.searchParams.append(k, x);
      else url.searchParams.append(k, String(v));
    }
  }
  const headers = new Headers(input.headers);
  let body: Bun.BodyInit | undefined;
  const rawBody = input.json !== undefined ? input.json : input.body;
  if (rawBody !== undefined) {
    if (input.json === undefined && isBodyInit(rawBody)) body = rawBody;
    else {
      body = JSON.stringify(rawBody);
      if (!headers.has("content-type"))
        headers.set("content-type", "application/json; charset=utf-8");
    }
  }
  return {
    request: new Request(url.href, {
      method: (input.method ?? "GET").toUpperCase(),
      headers,
      ...(body === undefined ? {} : { body }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
    remoteAddress: input.remoteAddress,
  };
}
