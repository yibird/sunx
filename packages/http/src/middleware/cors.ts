// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors.ts";
import { assertOptionKeys } from "../module.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import {
  appendVary,
  checkNonNegInt,
  isThenable,
  joinList,
  matchPatterns,
  mutateHeaders,
} from "./shared.ts";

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
  if (opt === "*")
    return creds
      ? reqOrigin !== null
        ? { value: reqOrigin, vary: true }
        : CORS_VARY_ONLY
      : CORS_WILDCARD;
  if (opt === true) return reqOrigin !== null ? { value: reqOrigin, vary: true } : CORS_VARY_ONLY;
  if (typeof opt === "string")
    return reqOrigin === opt ? { value: opt, vary: true } : CORS_VARY_ONLY;
  if (Array.isArray(opt))
    return reqOrigin !== null && matchPatterns(reqOrigin, opt)
      ? { value: reqOrigin, vary: true }
      : CORS_VARY_ONLY;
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
 * Configures CORS response headers and `OPTIONS` preflight handling.
 * Uses a fast wildcard path when `origin: "*"` and `credentials: false`.
 */
export function cors(options: CorsOptions = {}): HttpMiddleware {
  assertOptionKeys("cors", options, [
    "origin",
    "methods",
    "allowedHeaders",
    "exposedHeaders",
    "credentials",
    "allowPrivateNetwork",
    "maxAge",
    "optionsSuccessStatus",
    "preflightContinue",
  ]);
  const originOpt = options.origin ?? "*";
  const creds = options.credentials === true;
  const pna = options.allowPrivateNetwork === true;
  const methods = joinList(options.methods) ?? "GET, HEAD, PUT, PATCH, POST, DELETE";
  const allowedHeaders = joinList(options.allowedHeaders);
  const exposedHeaders = joinList(options.exposedHeaders);
  checkNonNegInt(options.maxAge, "cors maxAge must be a non-negative integer.");
  const maxAgeStr = options.maxAge !== undefined ? String(options.maxAge) : undefined;
  const optStatus = options.optionsSuccessStatus ?? 204;
  if (!Number.isInteger(optStatus) || optStatus < 200 || optStatus > 299) {
    throw new HttpDefinitionError("cors optionsSuccessStatus must be a 2xx integer status code.");
  }
  const preflightContinue = options.preflightContinue === true;
  const applyCommon = (h: Headers, r: ResolvedCorsOrigin) => {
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
      const applyPre = (h: Headers) => {
        applyCommon(h, r);
        appendVary(h, "Access-Control-Request-Method", "access-control-request-method");
        if (r.value === undefined) return;
        h.set("access-control-allow-methods", methods);
        if (allowedHeaders !== undefined) h.set("access-control-allow-headers", allowedHeaders);
        else {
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
        if (r.value !== undefined && exposedHeaders)
          h.set("access-control-expose-headers", exposedHeaders);
      }),
    );
  };

  if (originOpt === "*" && !creds) {
    return {
      handle(ctx, next) {
        if (ctx.method !== "OPTIONS") {
          return next().then(applyWildcardResponse);
        }
        return finishCors(ctx, next, ctx.headers.get("origin"), CORS_WILDCARD);
      },
    };
  }

  return {
    handle(ctx, next) {
      const reqOrigin = ctx.headers.get("origin");
      const r = resolveOrigin(originOpt, reqOrigin, creds, ctx);
      return isThenable(r)
        ? r.then((resolved) => finishCors(ctx, next, reqOrigin, resolved))
        : finishCors(ctx, next, reqOrigin, r);
    },
  };
}
