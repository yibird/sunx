// @sunxjs/transform-ignore
import type { CookieOptions } from "../cookies.ts";
import { ForbiddenError, HttpDefinitionError } from "../errors.ts";
import { assertOptionKeys } from "../module.ts";
import type { HttpContext, HttpMiddleware } from "../types.ts";
import { matchPatterns, safeStrEq } from "./shared.ts";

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
  assertOptionKeys("csrf", options, [
    "safeMethods",
    "trustedOrigins",
    "allowSameSite",
    "requireOrigin",
    "doubleSubmit",
    "skip",
    "message",
  ]);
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

  return {
    async handle(ctx, next) {
      if (options.skip && (await options.skip(ctx))) return next();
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
        throw new ForbiddenError(msg);
      }
      if (sfs) {
        const ok =
          sfs === "same-origin" ||
          sfs === "none" ||
          (options.allowSameSite === true && sfs === "same-site");
        if (!ok && !allowed) throw new ForbiddenError(msg);
      } else if (!hasExplicitSource && requireOrigin) {
        throw new ForbiddenError(msg);
      }
      if (ds !== undefined) {
        const cTok = ctx.cookies.get(cookieName),
          hTok = ctx.headers.get(headerName);
        if (!cTok || !hTok || !safeStrEq(cTok, hTok)) throw new ForbiddenError(msg);
      }
      return next();
    },
  };
}
