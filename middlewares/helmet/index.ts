// @sunxjs/transform-ignore
import { HttpDefinitionError, type HttpMiddleware } from "@sunxjs/http";

export interface HstsOptions {
  readonly maxAge?: number;
  readonly includeSubDomains?: boolean;
  readonly preload?: boolean;
}

export interface HelmetOptions {
  readonly contentTypeOptions?: string | false;
  readonly frameOptions?: "DENY" | "SAMEORIGIN" | (string & {}) | false;
  readonly referrerPolicy?: string | false;
  readonly crossOriginOpenerPolicy?: string | false;
  readonly crossOriginResourcePolicy?: string | false;
  readonly hsts?: boolean | string | HstsOptions;
  readonly csp?: string | false;
  readonly permissionsPolicy?: string | false;
}

/** Alias of `HelmetOptions` for migration compatibility. */
export type SecurityHeadersOptions = HelmetOptions;

const ALLOWED_KEYS = [
  "contentTypeOptions",
  "frameOptions",
  "referrerPolicy",
  "crossOriginOpenerPolicy",
  "crossOriginResourcePolicy",
  "hsts",
  "csp",
  "permissionsPolicy",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("helmet options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`helmet: unknown option "${key}".`);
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

/**
 * Sets standard HTTP security headers without overwriting headers explicitly set by route handlers.
 * Precomputes header `[key, value]` pairs once at startup.
 */
export function helmet(options: HelmetOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const hsts = options.hsts;
  let hstsVal: string | undefined;
  if (hsts === true) {
    hstsVal = "max-age=31536000; includeSubDomains";
  } else if (typeof hsts === "string") {
    hstsVal = hsts;
  } else if (hsts && typeof hsts === "object") {
    const maxAge = hsts.maxAge ?? 31_536_000;
    if (!Number.isInteger(maxAge) || maxAge < 0) {
      throw new HttpDefinitionError("helmet hsts.maxAge must be a non-negative integer.");
    }
    hstsVal = `max-age=${maxAge}${hsts.includeSubDomains !== false ? "; includeSubDomains" : ""}${hsts.preload === true ? "; preload" : ""}`;
  }

  const entries: Array<readonly [string, string]> = [];
  const add = (k: string, v: string | false | undefined): void => {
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
      name: "sunx:http-helmet",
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
    name: "sunx:http-helmet",
    handle(_ctx, next) {
      return next().then(applyResponse);
    },
  };
}

/** Alias of `helmet` for migration compatibility. */
export const securityHeaders = helmet;
