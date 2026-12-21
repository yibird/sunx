// @sunxjs/transform-ignore
import { assertOptionKeys } from "../module.ts";
import type { HttpMiddleware } from "../types.ts";
import { checkNonNegInt, mutateHeaders } from "./shared.ts";

export interface HstsOptions {
  readonly maxAge?: number;
  readonly includeSubDomains?: boolean;
  readonly preload?: boolean;
}

export interface SecurityHeadersOptions {
  readonly contentTypeOptions?: string | false;
  readonly frameOptions?: "DENY" | "SAMEORIGIN" | (string & {}) | false;
  readonly referrerPolicy?: string | false;
  readonly crossOriginOpenerPolicy?: string | false;
  readonly crossOriginResourcePolicy?: string | false;
  readonly hsts?: boolean | string | HstsOptions;
  readonly csp?: string | false;
  readonly permissionsPolicy?: string | false;
}

/**
 * Sets standard security headers without overwriting headers explicitly set by route handlers.
 * Precomputes header `[key, value]` pairs once at startup.
 */
export function securityHeaders(options: SecurityHeadersOptions = {}): HttpMiddleware {
  assertOptionKeys("securityHeaders", options, [
    "contentTypeOptions",
    "frameOptions",
    "referrerPolicy",
    "crossOriginOpenerPolicy",
    "crossOriginResourcePolicy",
    "hsts",
    "csp",
    "permissionsPolicy",
  ]);
  const hsts = options.hsts;
  let hstsVal: string | undefined;
  if (hsts === true) hstsVal = "max-age=31536000; includeSubDomains";
  else if (typeof hsts === "string") hstsVal = hsts;
  else if (hsts && typeof hsts === "object") {
    const maxAge = hsts.maxAge ?? 31_536_000;
    checkNonNegInt(maxAge, "securityHeaders hsts.maxAge must be a non-negative integer.");
    hstsVal = `max-age=${maxAge}${hsts.includeSubDomains !== false ? "; includeSubDomains" : ""}${hsts.preload === true ? "; preload" : ""}`;
  }
  const entries: Array<readonly [string, string]> = [];
  const add = (k: string, v: string | false | undefined) => {
    if (typeof v === "string" && v) entries.push([k, v]);
  };
  add(
    "x-content-type-options",
    options.contentTypeOptions === undefined ? "nosniff" : options.contentTypeOptions,
  );
  add("x-frame-options", options.frameOptions === undefined ? "DENY" : options.frameOptions);
  add(
    "referrer-policy",
    options.referrerPolicy === undefined ? "no-referrer" : options.referrerPolicy,
  );
  add(
    "cross-origin-opener-policy",
    options.crossOriginOpenerPolicy === undefined ? "same-origin" : options.crossOriginOpenerPolicy,
  );
  add("cross-origin-resource-policy", options.crossOriginResourcePolicy);
  add("strict-transport-security", hstsVal);
  add("content-security-policy", options.csp);
  add("permissions-policy", options.permissionsPolicy);
  if (entries.length === 0) {
    return {
      handle(_ctx, next) {
        return next();
      },
    };
  }
  const applyHeaders = (h: Headers): void => {
    for (let i = 0; i < entries.length; i++) {
      const pair = entries[i]!;
      if (!h.has(pair[0])) h.set(pair[0], pair[1]);
    }
  };
  const applyResponse = (res: Response): Response => mutateHeaders(res, applyHeaders);
  return {
    handle(_ctx, next) {
      return next().then(applyResponse);
    },
  };
}
