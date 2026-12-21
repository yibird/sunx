// @sunxjs/transform-ignore
import { RequestContext, type PooledChainSlot } from "../context.ts";
import { normalizePrefix } from "../routing.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";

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

/** Cold unpooled fallbacks for standalone tests or contexts outside `RequestTracker`. */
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

/**
 * Composes an onion middleware stack around `handler`.
 *
 * Invariants & performance design:
 * - Calling `next()` more than once in any layer always rejects with `NEXT_TWICE`.
 * - Synchronous throws at any layer convert into rejected Promises.
 * - For 1/2/3-layer chains executed on a tracked `RequestContext`, monomorphic pooled slot
 *   runners (`Chain1Slot`..`Chain3Slot`) reuse pre-bound `next()` closures across requests.
 *   A slot is recycled on `release()` only if all downstream `next()` steps completed (`wasComplete`),
 *   preventing a retained stale `next()` closure from mutating a recycled request after a short-circuit.
 * - Cold unpooled fallbacks are extracted into module-level functions so JSC skips allocating dead
 *   `JSLexicalEnvironment` frames on hot pooled calls.
 */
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

/** Side-channel metadata tables identifying health-probe and `bodyLimit` middleware handles. */
export const probePaths = new WeakMap<HttpMiddleware["handle"], readonly string[]>();
export const bodyLimitHandles = new WeakSet<HttpMiddleware["handle"]>();

export const usesBodyLimit = (mw: readonly HttpMiddleware[]): boolean =>
  mw.some((m) => bodyLimitHandles.has(m.handle));

/** Determines whether `mw` must run for the given route method and path template. */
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

/**
 * Extracts the URL pathname without allocating a `URL` object, using SIMD-backed `indexOf` checks.
 * Preserves authority-only URLs (e.g. `http://host?a=1` -> `/`), query/hash stripping, and relative paths.
 */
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
