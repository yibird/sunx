// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";

export type CorsOriginOption =
  | boolean
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | ((
      origin: string,
      ctx: HttpContext,
    ) => boolean | string | null | undefined | Promise<boolean | string | null | undefined>);

export interface CorsOptions {
  readonly origin?: CorsOriginOption;
  readonly methods?: readonly string[] | string;
  readonly allowedHeaders?: readonly string[] | string;
  readonly exposedHeaders?: readonly string[] | string;
  readonly credentials?: boolean;
  readonly allowPrivateNetwork?: boolean;
  readonly maxAge?: number;
  readonly optionsSuccessStatus?: number;
  readonly preflightContinue?: boolean;
}

const ALLOWED_KEYS = [
  "origin",
  "methods",
  "allowedHeaders",
  "exposedHeaders",
  "credentials",
  "allowPrivateNetwork",
  "maxAge",
  "optionsSuccessStatus",
  "preflightContinue",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("cors options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`cors: unknown option "${key}".`);
    }
  }
}

function mutateHeaders(res: Response, apply: (h: Headers) => void): Response {
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function asciiTokenEqualsIgnoreCase(
  src: string,
  start: number,
  end: number,
  lower: string,
): boolean {
  if (end - start !== lower.length) return false;
  for (let i = 0; i < lower.length; i++) {
    let c = src.charCodeAt(start + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lower.charCodeAt(i)) return false;
  }
  return true;
}

function appendVary(headers: Headers, field: string, lowerField: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", field);
    return;
  }
  const len = existing.length;
  let pos = 0;
  while (pos < len) {
    let comma = existing.indexOf(",", pos);
    if (comma === -1) comma = len;
    let s = pos;
    let e = comma;
    while (s < e && existing.charCodeAt(s) <= 32) s++;
    while (e > s && existing.charCodeAt(e - 1) <= 32) e--;
    if (e - s === 1 && existing.charCodeAt(s) === 42) return;
    if (asciiTokenEqualsIgnoreCase(existing, s, e, lowerField)) return;
    pos = comma + 1;
  }
  headers.set("vary", `${existing}, ${field}`);
}

const joinList = (v: readonly string[] | string | undefined): string | undefined =>
  v === undefined ? undefined : typeof v === "string" ? v : v.join(", ");

function matchPatterns(val: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const p of patterns) {
    if (typeof p === "string") {
      if (val === p) return true;
    } else if (p instanceof RegExp) {
      p.lastIndex = 0;
      if (p.test(val)) return true;
    }
  }
  return false;
}

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

type ResolvedCorsOrigin = { readonly value?: string; readonly vary: boolean };
const CORS_NONE: ResolvedCorsOrigin = Object.freeze({ vary: false });
const CORS_WILDCARD: ResolvedCorsOrigin = Object.freeze({ value: "*", vary: false });
const CORS_VARY_ONLY: ResolvedCorsOrigin = Object.freeze({ vary: true });

function resolveOriginResult(
  reqOrigin: string,
  r: boolean | string | null | undefined,
): ResolvedCorsOrigin {
  return {
    value: r === true ? reqOrigin : typeof r === "string" && r ? r : undefined,
    vary: true,
  };
}

function resolveOrigin(
  opt: CorsOriginOption,
  reqOrigin: string | null,
  creds: boolean,
  ctx: HttpContext,
): ResolvedCorsOrigin | Promise<ResolvedCorsOrigin> {
  if (opt === false) return CORS_NONE;
  if (opt === "*") {
    return creds
      ? reqOrigin !== null
        ? { value: reqOrigin, vary: true }
        : CORS_VARY_ONLY
      : CORS_WILDCARD;
  }
  if (opt === true) return reqOrigin !== null ? { value: reqOrigin, vary: true } : CORS_VARY_ONLY;
  if (typeof opt === "string") {
    return reqOrigin === opt ? { value: opt, vary: true } : CORS_VARY_ONLY;
  }
  if (Array.isArray(opt)) {
    return reqOrigin !== null && matchPatterns(reqOrigin, opt)
      ? { value: reqOrigin, vary: true }
      : CORS_VARY_ONLY;
  }
  if (opt instanceof RegExp) {
    opt.lastIndex = 0;
    return reqOrigin !== null && opt.test(reqOrigin)
      ? { value: reqOrigin, vary: true }
      : CORS_VARY_ONLY;
  }
  if (typeof opt === "function") {
    if (reqOrigin === null) return CORS_VARY_ONLY;
    const r = opt(reqOrigin, ctx);
    return isThenable(r)
      ? Promise.resolve(r).then((v) => resolveOriginResult(reqOrigin, v))
      : resolveOriginResult(reqOrigin, r);
  }
  return CORS_NONE;
}

/**
 * Configures CORS response headers and `OPTIONS` preflight handling for `@sunxjs/http`.
 * Uses a fast wildcard path when `origin: "*"` and `credentials: false`.
 */
export function cors(options: CorsOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const originOpt = options.origin ?? "*";
  const creds = options.credentials === true;
  const pna = options.allowPrivateNetwork === true;
  const methods = joinList(options.methods) ?? "GET, HEAD, PUT, PATCH, POST, DELETE";
  const allowedHeaders = joinList(options.allowedHeaders);
  const exposedHeaders = joinList(options.exposedHeaders);
  if (options.maxAge !== undefined && (!Number.isInteger(options.maxAge) || options.maxAge < 0)) {
    throw new HttpDefinitionError("cors maxAge must be a non-negative integer.");
  }
  const maxAgeStr = options.maxAge !== undefined ? String(options.maxAge) : undefined;
  const optStatus = options.optionsSuccessStatus ?? 204;
  if (!Number.isInteger(optStatus) || optStatus < 200 || optStatus > 299) {
    throw new HttpDefinitionError("cors optionsSuccessStatus must be a 2xx integer status code.");
  }
  const preflightContinue = options.preflightContinue === true;

  const applyCommon = (h: Headers, r: ResolvedCorsOrigin): void => {
    if (r.vary) appendVary(h, "Origin", "origin");
    if (r.value !== undefined) {
      h.set("access-control-allow-origin", r.value);
      if (creds) h.set("access-control-allow-credentials", "true");
    }
  };
  const applyWildcardResponse = (res: Response): Response =>
    mutateHeaders(res, (h) => {
      h.set("access-control-allow-origin", "*");
      if (exposedHeaders) h.set("access-control-expose-headers", exposedHeaders);
    });

  const finishCors = (
    ctx: HttpContext,
    next: HttpNext,
    reqOrigin: string | null,
    r: ResolvedCorsOrigin,
  ): Response | Promise<Response> => {
    if (
      ctx.method === "OPTIONS" &&
      (reqOrigin !== null || ctx.headers.has("access-control-request-method"))
    ) {
      const applyPre = (h: Headers): void => {
        applyCommon(h, r);
        appendVary(h, "Access-Control-Request-Method", "access-control-request-method");
        if (r.value === undefined) return;
        h.set("access-control-allow-methods", methods);
        if (allowedHeaders !== undefined) {
          h.set("access-control-allow-headers", allowedHeaders);
        } else {
          const reqH = ctx.headers.get("access-control-request-headers");
          if (reqH) {
            h.set("access-control-allow-headers", reqH);
            appendVary(h, "Access-Control-Request-Headers", "access-control-request-headers");
          }
        }
        if (pna && ctx.headers.get("access-control-request-private-network") === "true") {
          h.set("access-control-allow-private-network", "true");
        }
        if (maxAgeStr !== undefined) h.set("access-control-max-age", maxAgeStr);
      };
      if (!preflightContinue) {
        const headers = new Headers();
        applyPre(headers);
        return new Response(null, { status: optStatus, headers });
      }
      return next().then((res) => mutateHeaders(res, applyPre));
    }
    if (!r.vary && r.value === undefined) return next();
    return next().then((res) =>
      mutateHeaders(res, (h) => {
        applyCommon(h, r);
        if (r.value !== undefined && exposedHeaders) {
          h.set("access-control-expose-headers", exposedHeaders);
        }
      }),
    );
  };

  if (originOpt === "*" && !creds) {
    return {
      name: "sunx:http-cors",
      handle(ctx, next) {
        if (ctx.method !== "OPTIONS") {
          return next().then(applyWildcardResponse);
        }
        return finishCors(ctx, next, ctx.headers.get("origin"), CORS_WILDCARD);
      },
    };
  }

  return {
    name: "sunx:http-cors",
    handle(ctx, next) {
      const reqOrigin = ctx.headers.get("origin");
      const r = resolveOrigin(originOpt, reqOrigin, creds, ctx);
      return isThenable(r)
        ? r.then((resolved) => finishCors(ctx, next, reqOrigin, resolved))
        : finishCors(ctx, next, reqOrigin, r);
    },
  };
}
