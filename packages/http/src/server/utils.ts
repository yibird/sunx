// @sunxjs/transform-ignore
import type { InjectionToken } from "@sunxjs/core";
import {
  formatTokenName,
  isArray,
  isArrayBuffer,
  isString,
  isUint8Array,
} from "@sunxjs/core/internal";
import { HttpDefinitionError } from "../errors/index.ts";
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
export const tokenName = (token: InjectionToken) =>
  formatTokenName(token, { preserveEmptyDescription: true });

/** Normalizes `:param` names to `:*` so colliding routes with different param names are caught. */
export const structuralPath = (p: string) =>
  !p.includes(":")
    ? p
    : p
        .split("/")
        .map((s) => (s.startsWith(":") ? ":*" : s))
        .join("/");

export const checkPort = (p: number) => {
  if (!Number.isInteger(p) || p < 0 || p > 65_535)
    throw new HttpDefinitionError("HTTP port must be an integer between 0 and 65535.");
};

const isBodyInit = (v: unknown): v is Bun.BodyInit =>
  isString(v) ||
  isUint8Array(v) ||
  isArrayBuffer(v) ||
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
  if (isString(input)) {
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
      if (isArray(v)) for (const x of v) url.searchParams.append(k, x);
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
