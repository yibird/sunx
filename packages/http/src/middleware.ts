// @sunxjs/transform-ignore
import { RequestContext, type PooledChainSlot } from "./context.ts";
import type { CookieOptions } from "./cookies.ts";
import { ForbiddenError, HttpDefinitionError, HttpError, TooManyRequestsError } from "./errors.ts";
import { assertOptionKeys } from "./module.ts";
import { normalizePrefix } from "./routing.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "./types.ts";

export type MiddlewareHandler = (ctx: HttpContext) => Response | Promise<Response>;
const NEXT_TWICE = "next() called multiple times.";
const MAX_CHAIN_POOL = 2_048;

function callPromised(fn: MiddlewareHandler, ctx: HttpContext): Promise<Response> {
  try {
    const v = fn(ctx);
    return v instanceof Promise ? v : Promise.resolve(v);
  } catch (err) {
    return Promise.reject(err);
  }
}

function runUnpooled1(
  m0: HttpMiddleware,
  h0: HttpMiddleware["handle"],
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let called = false;
  try {
    return h0.call(m0, ctx, () => {
      if (called) return Promise.reject(new Error(NEXT_TWICE));
      called = true;
      return callPromised(handler, ctx);
    });
  } catch (err) {
    return Promise.reject(err);
  }
}

function runUnpooled2(
  m0: HttpMiddleware,
  m1: HttpMiddleware,
  h0: HttpMiddleware["handle"],
  h1: HttpMiddleware["handle"],
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let mask = 0;
  const n1: HttpNext = () => {
    if (mask & 2) return Promise.reject(new Error(NEXT_TWICE));
    mask |= 2;
    return callPromised(handler, ctx);
  };
  const n0: HttpNext = () => {
    if (mask & 1) return Promise.reject(new Error(NEXT_TWICE));
    mask |= 1;
    try {
      const v = h1.call(m1, ctx, n1);
      return v instanceof Promise ? v : Promise.resolve(v);
    } catch (err) {
      return Promise.reject(err);
    }
  };
  try {
    return h0.call(m0, ctx, n0);
  } catch (err) {
    return Promise.reject(err);
  }
}

function runUnpooled3(
  m0: HttpMiddleware,
  m1: HttpMiddleware,
  m2: HttpMiddleware,
  h0: HttpMiddleware["handle"],
  h1: HttpMiddleware["handle"],
  h2: HttpMiddleware["handle"],
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let mask = 0;
  const n2: HttpNext = () => {
    if (mask & 4) return Promise.reject(new Error(NEXT_TWICE));
    mask |= 4;
    return callPromised(handler, ctx);
  };
  const n1: HttpNext = () => {
    if (mask & 2) return Promise.reject(new Error(NEXT_TWICE));
    mask |= 2;
    try {
      const v = h2.call(m2, ctx, n2);
      return v instanceof Promise ? v : Promise.resolve(v);
    } catch (err) {
      return Promise.reject(err);
    }
  };
  const n0: HttpNext = () => {
    if (mask & 1) return Promise.reject(new Error(NEXT_TWICE));
    mask |= 1;
    try {
      const v = h1.call(m1, ctx, n1);
      return v instanceof Promise ? v : Promise.resolve(v);
    } catch (err) {
      return Promise.reject(err);
    }
  };
  try {
    return h0.call(m0, ctx, n0);
  } catch (err) {
    return Promise.reject(err);
  }
}

export function composeMiddleware(
  mw: readonly HttpMiddleware[],
  handler: MiddlewareHandler,
): MiddlewareHandler {
  const len = mw.length;
  if (len === 0) return handler;
  if (len === 1) {
    const m0 = mw[0]!;
    const h0 = m0.handle;
    let freeHead: Chain1Slot | undefined;
    let poolSize = 0;

    const pushFree = (slot: Chain1Slot): void => {
      if (poolSize < MAX_CHAIN_POOL) {
        slot.nextFree = freeHead;
        freeHead = slot;
        poolSize++;
      }
    };

    class Chain1Slot implements PooledChainSlot {
      ctx: HttpContext | undefined = undefined;
      called = false;
      nextFree: Chain1Slot | undefined = undefined;
      readonly n0: HttpNext;
      constructor() {
        this.n0 = () => {
          if (this.called) return Promise.reject(new Error(NEXT_TWICE));
          this.called = true;
          return callPromised(handler, this.ctx!);
        };
      }
      release(): void {
        const complete = this.called;
        this.ctx = undefined;
        this.called = true;
        if (complete) pushFree(this);
      }
    }

    return (ctx) => {
      if (ctx instanceof RequestContext && ctx._trackIdx !== -2 && ctx._chainSlot === undefined) {
        let slot = freeHead;
        if (slot !== undefined) {
          freeHead = slot.nextFree;
          slot.nextFree = undefined;
          poolSize--;
        } else {
          slot = new Chain1Slot();
        }
        slot.ctx = ctx;
        slot.called = false;
        ctx._chainSlot = slot;
        try {
          return h0.call(m0, ctx, slot.n0);
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return runUnpooled1(m0, h0, handler, ctx);
    };
  }
  if (len === 2) {
    const m0 = mw[0]!,
      m1 = mw[1]!;
    const h0 = m0.handle,
      h1 = m1.handle;
    let freeHead: Chain2Slot | undefined;
    let poolSize = 0;

    const pushFree = (slot: Chain2Slot): void => {
      if (poolSize < MAX_CHAIN_POOL) {
        slot.nextFree = freeHead;
        freeHead = slot;
        poolSize++;
      }
    };

    class Chain2Slot implements PooledChainSlot {
      ctx: HttpContext | undefined = undefined;
      mask = 0;
      nextFree: Chain2Slot | undefined = undefined;
      readonly n0: HttpNext;
      readonly n1: HttpNext;
      constructor() {
        this.n1 = () => {
          if (this.mask & 2) return Promise.reject(new Error(NEXT_TWICE));
          this.mask |= 2;
          return callPromised(handler, this.ctx!);
        };
        this.n0 = () => {
          if (this.mask & 1) return Promise.reject(new Error(NEXT_TWICE));
          this.mask |= 1;
          try {
            const v = h1.call(m1, this.ctx!, this.n1);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        };
      }
      release(): void {
        const complete = this.mask === 3;
        this.ctx = undefined;
        this.mask = 3;
        if (complete) pushFree(this);
      }
    }

    return (ctx) => {
      if (ctx instanceof RequestContext && ctx._trackIdx !== -2 && ctx._chainSlot === undefined) {
        let slot = freeHead;
        if (slot !== undefined) {
          freeHead = slot.nextFree;
          slot.nextFree = undefined;
          poolSize--;
        } else {
          slot = new Chain2Slot();
        }
        slot.ctx = ctx;
        slot.mask = 0;
        ctx._chainSlot = slot;
        try {
          return h0.call(m0, ctx, slot.n0);
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return runUnpooled2(m0, m1, h0, h1, handler, ctx);
    };
  }
  if (len === 3) {
    const m0 = mw[0]!,
      m1 = mw[1]!,
      m2 = mw[2]!;
    const h0 = m0.handle,
      h1 = m1.handle,
      h2 = m2.handle;
    let freeHead: Chain3Slot | undefined;
    let poolSize = 0;

    const pushFree = (slot: Chain3Slot): void => {
      if (poolSize < MAX_CHAIN_POOL) {
        slot.nextFree = freeHead;
        freeHead = slot;
        poolSize++;
      }
    };

    class Chain3Slot implements PooledChainSlot {
      ctx: HttpContext | undefined = undefined;
      mask = 0;
      nextFree: Chain3Slot | undefined = undefined;
      readonly n0: HttpNext;
      readonly n1: HttpNext;
      readonly n2: HttpNext;
      constructor() {
        this.n2 = () => {
          if (this.mask & 4) return Promise.reject(new Error(NEXT_TWICE));
          this.mask |= 4;
          return callPromised(handler, this.ctx!);
        };
        this.n1 = () => {
          if (this.mask & 2) return Promise.reject(new Error(NEXT_TWICE));
          this.mask |= 2;
          try {
            const v = h2.call(m2, this.ctx!, this.n2);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        };
        this.n0 = () => {
          if (this.mask & 1) return Promise.reject(new Error(NEXT_TWICE));
          this.mask |= 1;
          try {
            const v = h1.call(m1, this.ctx!, this.n1);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        };
      }
      release(): void {
        const complete = this.mask === 7;
        this.ctx = undefined;
        this.mask = 7;
        if (complete) pushFree(this);
      }
    }

    return (ctx) => {
      if (ctx instanceof RequestContext && ctx._trackIdx !== -2 && ctx._chainSlot === undefined) {
        let slot = freeHead;
        if (slot !== undefined) {
          freeHead = slot.nextFree;
          slot.nextFree = undefined;
          poolSize--;
        } else {
          slot = new Chain3Slot();
        }
        slot.ctx = ctx;
        slot.mask = 0;
        ctx._chainSlot = slot;
        try {
          return h0.call(m0, ctx, slot.n0);
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return runUnpooled3(m0, m1, m2, h0, h1, h2, handler, ctx);
    };
  }
  return (ctx) => {
    let index = -1;
    const dispatch = (i: number): Response | Promise<Response> => {
      if (i <= index) return Promise.reject(new Error(NEXT_TWICE));
      index = i;
      if (i === len) return handler(ctx);
      return mw[i]!.handle(ctx, () => {
        try {
          const v = dispatch(i + 1);
          return v instanceof Promise ? v : Promise.resolve(v);
        } catch (err) {
          return Promise.reject(err);
        }
      });
    };
    try {
      return dispatch(0);
    } catch (err) {
      return Promise.reject(err);
    }
  };
}

export const HEALTH_LIVENESS_PATH = Symbol("sunx.http.healthLivenessPath");
export interface HealthCheckMiddleware extends HttpMiddleware {
  readonly [HEALTH_LIVENESS_PATH]?: string;
}

const probePaths = new WeakMap<HttpMiddleware["handle"], readonly string[]>();
const bodyLimitHandles = new WeakSet<HttpMiddleware["handle"]>();

export const usesBodyLimit = (mw: readonly HttpMiddleware[]): boolean =>
  mw.some((m) => bodyLimitHandles.has(m.handle));

export function appliesToRoute(mw: HttpMiddleware, method: string, path: string): boolean {
  const mwPrefix = mw.pathPrefix;
  if (typeof mwPrefix === "string" && mwPrefix.length > 0) {
    const norm = normalizePrefix(mwPrefix);
    if (norm !== "/") {
      const dyn = path.search(/[:*]/);
      if (dyn === -1) {
        if (path !== norm && !path.startsWith(`${norm}/`)) return false;
      } else {
        const staticHead = path.slice(0, dyn);
        if (
          staticHead !== norm &&
          !staticHead.startsWith(`${norm}/`) &&
          !norm.startsWith(staticHead)
        ) {
          return false;
        }
      }
    }
  }
  const probes = probePaths.get(mw.handle);
  if (!probes) return true;
  if (method !== "GET" && method !== "HEAD") return false;
  const dyn = path.search(/[:*]/);
  if (dyn === -1) return probes.includes(path);
  const prefix = path.slice(0, dyn);
  return probes.some((p) => p.startsWith(prefix));
}

export function extractPathname(url: string): string {
  const len = url.length;
  if (len === 0) return "/";
  if (url.charCodeAt(0) !== 47) {
    let afterScheme = -1;
    if (url.startsWith("http://")) afterScheme = 7;
    else if (url.startsWith("https://")) afterScheme = 8;
    else {
      const scheme = url.indexOf("://");
      if (scheme !== -1) afterScheme = scheme + 3;
    }
    if (afterScheme !== -1) {
      const slash = url.indexOf("/", afterScheme);
      if (slash === -1) return "/";
      const q = url.indexOf("?", afterScheme);
      if (q !== -1 && q < slash) return "/";
      const h = url.indexOf("#", afterScheme);
      if (h !== -1 && h < slash) return "/";
      if (q === -1 && h === -1) return url.slice(slash);
      const end = q === -1 ? h : h === -1 ? q : q < h ? q : h;
      return url.slice(slash, end);
    }
  }
  const q = url.indexOf("?");
  const h = url.indexOf("#");
  if (q === -1 && h === -1) return url;
  const end = q === -1 ? h : h === -1 ? q : q < h ? q : h;
  return end === 0 ? "/" : url.slice(0, end);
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

function appendVary(headers: Headers, field: string, lowerField = field.toLowerCase()): void {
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

const joinList = (v: readonly string[] | string | undefined) =>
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

const checkPosInt = (v: number, msg: string) => {
  if (!Number.isInteger(v) || v <= 0) throw new HttpDefinitionError(msg);
};
const checkNonNegInt = (v: number | undefined, msg: string) => {
  if (v !== undefined && (!Number.isInteger(v) || v < 0)) throw new HttpDefinitionError(msg);
};
const checkPosFinite = (v: number, msg: string) => {
  if (!Number.isFinite(v) || v <= 0) throw new HttpDefinitionError(msg);
};

async function scanBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<number> {
  const reader = body?.getReader();
  if (!reader) return -1;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return -2;
      }
      onChunk?.(value);
    }
  } finally {
    reader.releaseLock();
  }
}

let cachedTse: ((a: Uint8Array, b: Uint8Array) => boolean) | undefined;
function safeStrEq(a: string, b: string): boolean {
  const ba = Buffer.from(a),
    bb = Buffer.from(b);
  if (ba.byteLength !== bb.byteLength) return false;
  cachedTse ??= (require("node:crypto") as typeof import("node:crypto")).timingSafeEqual;
  return cachedTse(ba, bb);
}

// 1. CORS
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

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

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

// 2. Security Headers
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

// 3. Rate Limit
export interface RateLimitConsumeResult {
  readonly count: number;
  readonly resetAt: number;
}
export interface RateLimitStore {
  consume(key: string, windowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
  dispose?(): void | Promise<void>;
}
export interface RateLimitOptions {
  readonly limit: number;
  readonly windowMs?: number;
  readonly keyGenerator?: (ctx: HttpContext) => string | Promise<string>;
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
  readonly store?: RateLimitStore;
  readonly maxEntries?: number;
  readonly headers?: boolean;
  readonly message?: string;
}

class MemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, { count: number; resetAt: number }>();
  readonly #max: number;
  readonly #interval: number;
  #timer: ReturnType<typeof setInterval> | undefined;
  constructor(max: number, windowMs: number) {
    this.#max = max;
    this.#interval = Math.min(Math.max(windowMs, 1_000), 60_000);
  }
  consume(key: string, windowMs: number): RateLimitConsumeResult {
    const now = Date.now();
    const cur = this.#buckets.get(key);
    if (cur && cur.resetAt > now) {
      this.#buckets.delete(key);
      this.#buckets.set(key, cur);
      return { count: ++cur.count, resetAt: cur.resetAt };
    }
    if (cur) this.#buckets.delete(key);
    if (this.#buckets.size >= this.#max) {
      let checked = 0;
      for (const [k, b] of this.#buckets) {
        if (b.resetAt <= now) this.#buckets.delete(k);
        if (++checked >= 16) break;
      }
      if (this.#buckets.size >= this.#max) {
        const oldest = this.#buckets.keys().next().value;
        if (oldest !== undefined) this.#buckets.delete(oldest);
      }
    }
    const bucket = { count: 1, resetAt: now + windowMs };
    this.#buckets.set(key, bucket);
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        const t = Date.now();
        for (const [k, b] of this.#buckets) if (b.resetAt <= t) this.#buckets.delete(k);
        if (this.#buckets.size === 0 && this.#timer) {
          clearInterval(this.#timer);
          this.#timer = undefined;
        }
      }, this.#interval);
      this.#timer.unref?.();
    }
    return { count: 1, resetAt: bucket.resetAt };
  }
}

export function rateLimit(options: RateLimitOptions): HttpMiddleware {
  assertOptionKeys("rateLimit", options, [
    "limit",
    "windowMs",
    "keyGenerator",
    "skip",
    "store",
    "maxEntries",
    "headers",
    "message",
  ]);
  checkPosInt(options.limit, "rateLimit limit must be a positive integer.");
  const windowMs = options.windowMs ?? 60_000;
  checkPosFinite(windowMs, "rateLimit windowMs must be a positive finite number.");
  const maxEntries = options.maxEntries ?? 10_000;
  checkPosInt(maxEntries, "rateLimit maxEntries must be a positive integer.");
  const includeHeaders = options.headers !== false;
  const msg = options.message ?? "Too Many Requests";
  const keyGen = options.keyGenerator ?? ((c: HttpContext) => c.ip ?? "global");
  const store = options.store ?? new MemoryRateLimitStore(maxEntries, windowMs);
  const limH = String(options.limit);

  const limit = options.limit;
  const skip = options.skip;
  const finishConsume = (consumed: RateLimitConsumeResult, next: HttpNext): Promise<Response> => {
    const { count, resetAt } = consumed;
    const resetSec = Math.max(0, Math.ceil((resetAt - Date.now()) / 1_000));
    if (count > limit) {
      const retryAfter = String(Math.max(1, resetSec));
      return Promise.reject(
        new TooManyRequestsError(msg, {
          headers: includeHeaders
            ? {
                "ratelimit-limit": limH,
                "ratelimit-remaining": "0",
                "ratelimit-reset": String(resetSec),
                "retry-after": retryAfter,
              }
            : { "retry-after": retryAfter },
        }),
      );
    }
    if (!includeHeaders) return next();
    const remH = String(Math.max(0, limit - count));
    const resH = String(resetSec);
    return next().then((res) =>
      mutateHeaders(res, (h) => {
        h.set("ratelimit-limit", limH);
        h.set("ratelimit-remaining", remH);
        h.set("ratelimit-reset", resH);
      }),
    );
  };
  const runConsume = (ctx: HttpContext, next: HttpNext): Promise<Response> => {
    const key = keyGen(ctx);
    if (isThenable(key)) {
      return Promise.resolve(key).then((k) => {
        const c = store.consume(k, windowMs);
        return isThenable(c)
          ? Promise.resolve(c).then((r) => finishConsume(r, next))
          : finishConsume(c, next);
      });
    }
    const c = store.consume(key, windowMs);
    return isThenable(c)
      ? Promise.resolve(c).then((r) => finishConsume(r, next))
      : finishConsume(c, next);
  };

  const awaitSkipAndConsume = async (
    pendingSkip: PromiseLike<boolean>,
    ctx: HttpContext,
    proceed: HttpNext,
  ): Promise<Response> => ((await pendingSkip) ? proceed() : runConsume(ctx, proceed));

  return {
    handle(ctx, next) {
      if (skip) {
        const s = skip(ctx);
        if (isThenable(s)) {
          return awaitSkipAndConsume(s, ctx, next);
        }
        if (s) return next();
      }
      return runConsume(ctx, next);
    },
  };
}

// 4. Health Check
export type HealthCheckFn = () => void | boolean | Promise<void | boolean>;
export interface HealthCheckOptions {
  readonly livenessPath?: string | false;
  readonly readinessPath?: string | false;
  readonly checks?: Readonly<Record<string, HealthCheckFn>>;
  readonly timeoutMs?: number;
}
const HEALTH_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
});

async function runCheck(
  fn: HealthCheckFn,
  timeoutMs: number,
): Promise<{ readonly status: "ok" | "error"; readonly message?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise<never>((_, rej) => {
        timer = setTimeout(
          () => rej(new Error(`Health check timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    return res === false
      ? { status: "error", message: "Health check returned false" }
      : { status: "ok" };
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function healthCheck(options: HealthCheckOptions = {}): HttpMiddleware {
  assertOptionKeys("healthCheck", options, [
    "livenessPath",
    "readinessPath",
    "checks",
    "timeoutMs",
  ]);
  const timeoutMs = options.timeoutMs ?? 5_000;
  checkPosFinite(timeoutMs, "healthCheck timeoutMs must be a positive finite number.");
  const live =
    options.livenessPath === false ? false : normalizePrefix(options.livenessPath ?? "/livez");
  const ready =
    options.readinessPath === false ? false : normalizePrefix(options.readinessPath ?? "/readyz");
  const checks = Object.entries(options.checks ?? {});
  const mw: HealthCheckMiddleware = {
    ...(live === false ? {} : { [HEALTH_LIVENESS_PATH]: live }),
    async handle(ctx, next) {
      if (ctx.method !== "GET" && ctx.method !== "HEAD") return next();
      const path = normalizePrefix(extractPathname(ctx.request.url));
      if (live !== false && path === live) {
        return new Response(ctx.method === "HEAD" ? null : '{"status":"ok"}', {
          status: 200,
          headers: HEALTH_HEADERS,
        });
      }
      if (ready !== false && path === ready) {
        const results: Record<
          string,
          { readonly status: "ok" | "error"; readonly message?: string }
        > = {};
        let healthy = true;
        if (checks.length > 0) {
          for (const [name, r] of await Promise.all(
            checks.map(async ([n, fn]) => [n, await runCheck(fn, timeoutMs)] as const),
          )) {
            results[name] = r;
            if (r.status !== "ok") healthy = false;
          }
        }
        return new Response(
          ctx.method === "HEAD"
            ? null
            : JSON.stringify({ status: healthy ? "ok" : "error", checks: results }),
          { status: healthy ? 200 : 503, headers: HEALTH_HEADERS },
        );
      }
      return next();
    },
  };
  probePaths.set(
    mw.handle,
    [live, ready].filter((p): p is string => p !== false),
  );
  return mw;
}

// 5. CSRF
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

// 6. Body Limit
export interface BodyLimitOptions {
  readonly maxBytes: number;
  readonly message?: string;
}

export function bodyLimit(options: BodyLimitOptions): HttpMiddleware {
  assertOptionKeys("bodyLimit", options, ["maxBytes", "message"]);
  checkPosInt(options.maxBytes, "bodyLimit maxBytes must be a positive integer.");
  const maxBytes = options.maxBytes;
  const msg = options.message ?? "Request body exceeds limit";
  const scanStreamLimit = async (ctx: HttpContext, proceed: HttpNext): Promise<Response> => {
    const total = await scanBody(ctx.request.clone().body, maxBytes);
    if (total === -2) {
      void ctx.request.body?.cancel().catch(() => undefined);
      throw new HttpError(413, msg);
    }
    return proceed();
  };
  const mw: HttpMiddleware = {
    handle(ctx, next) {
      if (ctx instanceof RequestContext && ctx.transportBodyLength !== undefined) {
        return ctx.transportBodyLength > maxBytes
          ? Promise.reject(new HttpError(413, msg))
          : next();
      }
      const cl = ctx.headers.get("content-length");
      if (cl !== null && !ctx.headers.has("transfer-encoding") && Number(cl) > maxBytes) {
        return Promise.reject(new HttpError(413, msg));
      }
      if (ctx.request.body !== null && !ctx.request.bodyUsed) {
        return scanStreamLimit(ctx, next);
      }
      return next();
    },
  };
  bodyLimitHandles.add(mw.handle);
  return mw;
}

// 7. ETag
export interface EtagOptions {
  readonly weak?: boolean;
  readonly maxBytes?: number;
}
const PRESERVED_304 = [
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
] as const;
const stripWeak = (t: string) => {
  const s = t.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
};

function matchesINM(header: string | null, tag: string): boolean {
  if (!header) return false;
  const t = header.trim();
  if (t === "*") return true;
  const target = stripWeak(tag);
  return t.split(",").some((p) => stripWeak(p) === target);
}

function notModified(src: Response, tag: string): Response {
  const headers = new Headers();
  for (const k of PRESERVED_304) {
    const v = src.headers.get(k);
    if (v !== null) headers.set(k, v);
  }
  headers.set("etag", tag);
  for (const c of src.headers.getSetCookie()) headers.append("set-cookie", c);
  return new Response(null, { status: 304, headers });
}

export function etag(options: EtagOptions = {}): HttpMiddleware {
  assertOptionKeys("etag", options, ["weak", "maxBytes"]);
  const weak = options.weak !== false;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  checkPosInt(maxBytes, "etag maxBytes must be a positive integer.");
  return {
    async handle(ctx, next) {
      const res = await next();
      if (
        (ctx.method !== "GET" && ctx.method !== "HEAD") ||
        res.status < 200 ||
        res.status >= 300 ||
        res.status === 204
      )
        return res;
      const ct = res.headers.get("content-type"),
        cc = res.headers.get("cache-control");
      if (
        (ct && ct.toLowerCase().startsWith("text/event-stream")) ||
        (cc && /\bno-store\b/i.test(cc))
      )
        return res;
      const existing = res.headers.get("etag");
      if (existing)
        return matchesINM(ctx.headers.get("if-none-match"), existing)
          ? notModified(res, existing)
          : res;
      const cl = res.headers.get("content-length");
      if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) return res;
      if (res.body === null) return res;
      const hasher = new Bun.CryptoHasher("sha256");
      const total = await scanBody(res.clone().body, maxBytes, (chunk) => hasher.update(chunk));
      if (total < 0) return res;
      const digest = Buffer.from(hasher.digest()).toString("base64url").slice(0, 27);
      const tag = weak
        ? `W/"${total.toString(16)}-${digest}"`
        : `"${total.toString(16)}-${digest}"`;
      if (matchesINM(ctx.headers.get("if-none-match"), tag)) return notModified(res, tag);
      return mutateHeaders(res, (h) => h.set("etag", tag));
    },
  };
}
