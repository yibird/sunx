// @sunxjs/transform-ignore
import { timingSafeEqual } from "node:crypto";
import {
  ForbiddenError,
  HttpDefinitionError,
  type CookieOptions,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";

export interface CsrfDoubleSubmitOptions {
  readonly cookieName?: string;
  readonly headerName?: string;
  readonly cookieOptions?: CookieOptions;
}

export interface CsrfOptions {
  readonly safeMethods?: readonly string[];
  readonly trustedOrigins?: readonly (string | RegExp)[];
  readonly allowSameSite?: boolean;
  readonly requireOrigin?: boolean;
  readonly doubleSubmit?: boolean | CsrfDoubleSubmitOptions;
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
  readonly message?: string;
}

const ALLOWED_KEYS = [
  "safeMethods",
  "trustedOrigins",
  "allowSameSite",
  "requireOrigin",
  "doubleSubmit",
  "skip",
  "message",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("csrf options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`csrf: unknown option "${key}".`);
    }
  }
}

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

function safeStrEq(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.byteLength !== bb.byteLength) return false;
  return timingSafeEqual(ba, bb);
}

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

const parseOrigin = (raw: string | null): string | undefined => {
  if (!raw || raw === "null") return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
};

const extractOrigin = (url: string, hostHeader?: string | null): string | undefined => {
  const scheme = url.indexOf("://");
  if (scheme <= 0) return undefined;
  const proto = url.slice(0, scheme).toLowerCase();
  let authority: string;
  if (hostHeader) {
    authority = hostHeader.trim().toLowerCase();
  } else {
    const start = scheme + 3;
    let end = start;
    for (; end < url.length; end++) {
      const c = url.charCodeAt(end);
      if (c === 47 || c === 63 || c === 35) break;
    }
    if (end === start) return undefined;
    authority = url.slice(start, end).toLowerCase();
  }
  if (!authority) return undefined;
  if (proto === "http" && authority.endsWith(":80")) authority = authority.slice(0, -3);
  else if (proto === "https" && authority.endsWith(":443")) authority = authority.slice(0, -4);
  return `${proto}://${authority}`;
};

/**
 * Protects state-changing HTTP methods against CSRF using `Sec-Fetch-Site`, `Origin`/`Referer`
 * matching, optional `trustedOrigins`, and optional constant-time double-submit cookie verification.
 */
export function csrf(options: CsrfOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const safeMethods = new Set(
    (options.safeMethods ?? ["GET", "HEAD", "OPTIONS"]).map((m) => m.toUpperCase()),
  );
  const trustedOrigins = options.trustedOrigins ?? [];
  const msg = options.message ?? "CSRF validation failed";
  const ds =
    options.doubleSubmit === true
      ? {}
      : options.doubleSubmit && typeof options.doubleSubmit === "object"
        ? options.doubleSubmit
        : undefined;
  const requireOrigin = options.requireOrigin ?? ds === undefined;
  const allowSameSite = options.allowSameSite === true;
  const cookieName = ds?.cookieName ?? "csrf-token";
  const headerName = ds?.headerName ?? "x-csrf-token";
  const cookieOpts: CookieOptions = {
    path: "/",
    sameSite: "lax",
    httpOnly: false,
    ...ds?.cookieOptions,
  };
  if (ds !== undefined && (!cookieName.trim() || !headerName.trim())) {
    throw new HttpDefinitionError(
      "csrf doubleSubmit cookieName and headerName must be non-empty strings.",
    );
  }
  const skip = options.skip;

  const verifyAndProceed = (ctx: HttpContext, next: HttpNext): Response | Promise<Response> => {
    if (safeMethods.has(ctx.method)) {
      if (ds !== undefined && !ctx.cookies.has(cookieName)) {
        ctx.cookies.set(
          cookieName,
          Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
          cookieOpts,
        );
      }
      return next();
    }
    const originH = ctx.headers.get("origin");
    const refererH = ctx.headers.get("referer");
    const sfs = ctx.headers.get("sec-fetch-site")?.trim().toLowerCase();
    const srcOrigin = originH !== null ? parseOrigin(originH) : parseOrigin(refererH);
    const targetOrigin = extractOrigin(ctx.request.url, ctx.headers.get("host"));
    const allowed =
      srcOrigin !== undefined &&
      ((targetOrigin !== undefined && srcOrigin === targetOrigin) ||
        (trustedOrigins.length > 0 && matchPatterns(srcOrigin, trustedOrigins)));

    const hasExplicitSource = originH !== null || refererH !== null;
    if (hasExplicitSource && !allowed) {
      return Promise.reject(new ForbiddenError(msg));
    }
    if (sfs) {
      const ok = sfs === "same-origin" || sfs === "none" || (allowSameSite && sfs === "same-site");
      if (!ok && !allowed) return Promise.reject(new ForbiddenError(msg));
    } else if (!hasExplicitSource && requireOrigin) {
      return Promise.reject(new ForbiddenError(msg));
    }
    if (ds !== undefined) {
      const cTok = ctx.cookies.get(cookieName);
      const hTok = ctx.headers.get(headerName);
      if (!cTok || !hTok || !safeStrEq(cTok, hTok)) {
        return Promise.reject(new ForbiddenError(msg));
      }
    }
    return next();
  };

  const awaitSkipAndVerify = async (
    pendingSkip: PromiseLike<boolean>,
    ctx: HttpContext,
    proceed: HttpNext,
  ): Promise<Response> => ((await pendingSkip) ? proceed() : verifyAndProceed(ctx, proceed));

  return {
    name: "sunx:http-csrf",
    handle(ctx, next) {
      if (skip) {
        const s = skip(ctx);
        if (isThenable(s)) {
          return awaitSkipAndVerify(s, ctx, next);
        }
        if (s) return next();
      }
      return verifyAndProceed(ctx, next);
    },
  };
}
