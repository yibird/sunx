// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import {
  type CorsOriginOption,
  isThenable,
  type ResolvedCorsOrigin,
  CORS_WILDCARD,
  resolveOrigin,
} from "./src/origin.ts";
import { mutateHeaders, appendVary } from "./src/headers.ts";

export type { CorsOriginOption } from "./src/origin.ts";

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

const joinList = (v: readonly string[] | string | undefined): string | undefined =>
  v === undefined ? undefined : typeof v === "string" ? v : v.join(", ");

/**
 * Configures CORS response headers and `OPTIONS` preflight handling for `@sunxjs/http`.
 * Uses a fast wildcard path when `origin: "*"` and `credentials: false`.
 */
export function cors(options: CorsOptions = {}): HttpMiddleware<false> {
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
