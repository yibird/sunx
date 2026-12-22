// @sunxjs/transform-ignore
import type { HttpContext } from "@sunxjs/http";

export type CorsOriginOption =
  | boolean
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | ((
      origin: string,
      ctx: HttpContext,
    ) => boolean | string | null | undefined | Promise<boolean | string | null | undefined>);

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

export const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

export type ResolvedCorsOrigin = { readonly value?: string; readonly vary: boolean };
const CORS_NONE: ResolvedCorsOrigin = Object.freeze({ vary: false });
export const CORS_WILDCARD: ResolvedCorsOrigin = Object.freeze({ value: "*", vary: false });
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

export function resolveOrigin(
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
