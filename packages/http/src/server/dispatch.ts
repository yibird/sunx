// @sunxjs/transform-ignore
import { peek, type BunRequest, type Server } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import type { CompiledTrustedProxies } from "../context/ip.ts";
import {
  createRouteContextTemplate,
  RequestContext,
  type RouteContextTemplate,
} from "../context/request-context.ts";
import { HttpError, notFound, unavailable } from "../errors/index.ts";
import { extractPathname, type MiddlewareHandler } from "../middleware/index.ts";
import { canIgnoreNext, IGNORE_NEXT, NEXT_TWICE } from "../middleware/unpooled.ts";
import type { HttpModuleOptions } from "../module.ts";
import { canElideThis } from "../routing/discovery.ts";
import { normalizePrefix } from "../routing/path.ts";
import { serializeBody } from "../routing/response.ts";
import type { SessionManager } from "../session/index.ts";
import { isTrackedStream } from "../sse/runtime.ts";
import type { HttpMethod, HttpMiddleware, HttpNext } from "../types.ts";
import type { GatewaySocketData } from "../ws/index.ts";
import type { RequestSettlement } from "./settlement.ts";
import { MAX_FREE, type RequestTracker } from "./tracker.ts";
import type { BunRouteHandler, RouteRuntime } from "./types.ts";
import { unmatchedInfo } from "./utils.ts";

const AsyncFunction = (async () => {}).constructor;
const MAX_CHAIN_POOL = 2_048;

/**
 * Conservative static check used only to decide whether to probe a promise with `Bun.peek`.
 * An `async` function that executes an `await` can never resolve synchronously before returning,
 * so skipping the probe keeps the pending path identical to the baseline hot path. False positives
 * (comments/strings) merely skip the optimization.
 */
function containsAwait(fn: Function): boolean {
  const src = Function.prototype.toString.call(fn);
  return src.includes("[native code]") || /\bawait\b/.test(src);
}

interface Tier2SettleSlot {
  ctx: RequestContext | undefined;
  free: Tier2SettleSlot | undefined;
  readonly onOk: (val: unknown) => Response | Promise<Response>;
  readonly onErr: (err: unknown) => Response | Promise<Response>;
}

function createTier2SlotFactory(
  route: RouteRuntime,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
): {
  head: Tier2SettleSlot | undefined;
  size: number;
  create(): Tier2SettleSlot;
} {
  const pool = {
    head: undefined as Tier2SettleSlot | undefined,
    size: 0,
    create(): Tier2SettleSlot {
      const s: Tier2SettleSlot = {
        ctx: undefined,
        free: undefined,
        onOk: (val: unknown): Response | Promise<Response> => {
          const c = s.ctx!;
          s.ctx = undefined;
          if (pool.size < MAX_FREE) {
            s.free = pool.head;
            pool.head = s;
            pool.size++;
          }
          if (val instanceof Response && c._bag === undefined && c._chainSlot === undefined) {
            c._closed = true;
            c._trackIdx = -2;
            if (tracker._count > 0 && --tracker._count === 0 && tracker._idleResolve !== undefined)
              tracker._resolveIdle();
            return val;
          }
          return settle._finishFastSlow(route, c, val);
        },
        onErr: (err: unknown): Response | Promise<Response> => {
          const c = s.ctx!;
          s.ctx = undefined;
          if (pool.size < MAX_FREE) {
            s.free = pool.head;
            pool.head = s;
            pool.size++;
          }
          return settle.finishError(c, err);
        },
      };
      return s;
    },
  };
  return pool;
}

/**
 * Route-local monomorphic async settlement pool for untimed Tier 2 routes.
 * Captures `route`, `settle`, and `tracker` once per route so each request pays zero closure
 * allocations, zero `#private` brand checks, and inline fast-close + counter decrement.
 */
function createTier2SettlePool(
  route: RouteRuntime,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
  peekFulfilled = false,
): (res: Promise<unknown>, ctx: RequestContext) => Response | Promise<Response> {
  const pool = createTier2SlotFactory(route, settle, tracker);
  if (!peekFulfilled) {
    return (res, ctx) => {
      let slot = pool.head;
      if (slot !== undefined) {
        pool.head = slot.free;
        slot.free = undefined;
        pool.size--;
      } else {
        slot = pool.create();
      }
      slot.ctx = ctx;
      return res.then(slot.onOk, slot.onErr);
    };
  }
  return (res, ctx) => {
    // Async handlers that contain no `await` can resolve before returning (`peek` exposes
    // fulfilled promises synchronously), avoiding a pooled `.then()` continuation.
    if (peek.status(res) === "fulfilled") {
      const val = peek(res);
      if (val instanceof Response && ctx._bag === undefined && ctx._chainSlot === undefined) {
        ctx._closed = true;
        ctx._trackIdx = -2;
        if (tracker._count > 0 && --tracker._count === 0 && tracker._idleResolve !== undefined)
          tracker._resolveIdle();
        return val;
      }
      return settle._finishFastSlow(route, ctx, val);
    }
    let slot = pool.head;
    if (slot !== undefined) {
      pool.head = slot.free;
      slot.free = undefined;
      pool.size--;
    } else {
      slot = pool.create();
    }
    slot.ctx = ctx;
    return res.then(slot.onOk, slot.onErr);
  };
}

interface FusedChainSlot {
  ctx: RequestContext | undefined;
  index: number;
  free: FusedChainSlot | undefined;
  next: HttpNext;
  readonly onOk: (r: Response) => Response | Promise<Response>;
  readonly onErr: (err: unknown) => Response | Promise<Response>;
}

type MakeFusedStep = (slot: FusedChainSlot, downstream: HttpNext) => HttpNext;

function compileFusedStep(
  current: HttpMiddleware,
  handle: HttpMiddleware["handle"],
  direct: boolean,
  index: number,
): MakeFusedStep {
  const noThis = canElideThis(handle);
  // Per ECMAScript §27.7.5.1, genuine AsyncFunctions never throw synchronously and always return a Promise.
  if (handle.constructor === AsyncFunction) {
    if (noThis) {
      return (slot, downstream) =>
        (() => {
          if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
          slot.index = index;
          return handle(slot.ctx!, downstream) as Promise<Response>;
        }) as HttpNext;
    }
    return (slot, downstream) =>
      (() => {
        if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
        slot.index = index;
        return handle.call(current, slot.ctx!, downstream) as Promise<Response>;
      }) as HttpNext;
  }
  if (noThis) {
    return (slot, downstream) =>
      (() => {
        if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
        slot.index = index;
        try {
          const out = handle(slot.ctx!, downstream);
          return direct || out instanceof Promise ? out : Promise.resolve(out);
        } catch (err) {
          return Promise.reject(err);
        }
      }) as HttpNext;
  }
  return (slot, downstream) =>
    (() => {
      if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
      slot.index = index;
      try {
        const out = handle.call(current, slot.ctx!, downstream);
        return direct || out instanceof Promise ? out : Promise.resolve(out);
      } catch (err) {
        return Promise.reject(err);
      }
    }) as HttpNext;
}

/**
 * Compiles a single-slot fused native Tier 3 middleware handler (`timeout === 0`).
 * Fuses `ChainSlot` + `AsyncSettleSlot` into one route-local pooled `FusedChainSlot`, skips
 * redundant `RequestContext` / `_trackIdx` / `_chainSlot` guards, specializes `AsyncFunction`
 * steps, and invokes direct controller terminals with zero extra closure hops.
 */
function buildFusedNativeMiddlewareHandler(
  dispatcher: HttpDispatcher,
  route: RouteRuntime,
  method: HttpMethod,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
): BunRouteHandler {
  const mw = route.middlewares!;
  const len = mw.length;
  const first = mw[0]!;
  const handles = mw.map((m) => m.handle);
  const h0 = handles[0]!;
  const h0Async = h0.constructor === AsyncFunction;
  const h0MaySettleSync = h0Async && !containsAwait(h0);
  const h0ElideThis = canElideThis(h0);
  const sync = mw.map((m) => m.sync === true);
  const terminalDirect = sync[len - 1] === true;
  const steps: MakeFusedStep[] = [];
  for (let i = 1; i < len; i++) {
    steps.push(compileFusedStep(mw[i]!, handles[i]!, sync[i - 1]!, i));
  }
  const liveTpl = route.liveTpl;
  const Ctx = RequestContext;
  const capBody = route.captureBodyLength;
  const isGet = method === "GET";
  const directTerminal = route.directTerminal;
  const terminalZeroArg = route.terminalZeroArg;
  const rawFn = route.rawHandler;
  const ctrl = route.controller;
  const elideThis = route.elideThis;
  const terminalSlow = route.terminalSlow;
  const terminal = route.terminal!;
  const mapError = settle.mapError;

  let poolHead: FusedChainSlot | undefined;
  let poolSize = 0;

  const releaseSlot = (s: FusedChainSlot): void => {
    if (s.ctx === undefined) return;
    s.ctx = undefined;
    // A short circuit may have retained an unused next(). Invalidate and discard this slot.
    if (s.index !== len) {
      s.index = len;
      return;
    }
    if (poolSize < MAX_CHAIN_POOL) {
      s.free = poolHead;
      poolHead = s;
      poolSize++;
    }
  };

  const createSlot = (): FusedChainSlot => {
    const slot: FusedChainSlot = {
      ctx: undefined,
      index: 0,
      free: undefined,
      next: undefined as unknown as HttpNext,
      onOk: (r: Response): Response | Promise<Response> => {
        const c = slot.ctx!;
        slot.ctx = undefined;
        if (slot.index !== len) {
          slot.index = len;
        } else if (poolSize < MAX_CHAIN_POOL) {
          slot.free = poolHead;
          poolHead = slot;
          poolSize++;
        }
        if (r instanceof Response && c._bag === undefined && c._chainSlot === undefined) {
          c._closed = true;
          c._trackIdx = -2;
          if (tracker._count > 0 && --tracker._count === 0 && tracker._idleResolve !== undefined)
            tracker._resolveIdle();
          return r;
        }
        return settle._finishChainSlow(c, r);
      },
      onErr: (err: unknown): Response | Promise<Response> => {
        const c = slot.ctx!;
        releaseSlot(slot);
        return settle.finishError(c, err);
      },
    };
    let step: HttpNext;
    if (directTerminal) {
      if (terminalZeroArg) {
        step = (
          terminalDirect
            ? () => {
                if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
                slot.index = len;
                try {
                  const res = elideThis ? (rawFn as () => unknown)() : rawFn.call(ctrl);
                  return res instanceof Response ? res : terminalSlow!(slot.ctx!, res);
                } catch (err) {
                  return mapError(err, slot.ctx!);
                }
              }
            : () => {
                if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
                slot.index = len;
                try {
                  const res = elideThis ? (rawFn as () => unknown)() : rawFn.call(ctrl);
                  if (res instanceof Response) return Promise.resolve(res);
                  const out = terminalSlow!(slot.ctx!, res);
                  return out instanceof Promise ? out : Promise.resolve(out);
                } catch (err) {
                  const mapped = mapError(err, slot.ctx!);
                  return mapped instanceof Promise ? mapped : Promise.resolve(mapped);
                }
              }
        ) as HttpNext;
      } else {
        step = (
          terminalDirect
            ? () => {
                if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
                slot.index = len;
                try {
                  const res = rawFn.call(ctrl, slot.ctx!);
                  return res instanceof Response ? res : terminalSlow!(slot.ctx!, res);
                } catch (err) {
                  return mapError(err, slot.ctx!);
                }
              }
            : () => {
                if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
                slot.index = len;
                try {
                  const res = rawFn.call(ctrl, slot.ctx!);
                  if (res instanceof Response) return Promise.resolve(res);
                  const out = terminalSlow!(slot.ctx!, res);
                  return out instanceof Promise ? out : Promise.resolve(out);
                } catch (err) {
                  const mapped = mapError(err, slot.ctx!);
                  return mapped instanceof Promise ? mapped : Promise.resolve(mapped);
                }
              }
        ) as HttpNext;
      }
    } else {
      step = (
        terminalDirect
          ? () => {
              if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
              slot.index = len;
              return terminal(slot.ctx!);
            }
          : () => {
              if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
              slot.index = len;
              const v = terminal(slot.ctx!);
              return v instanceof Promise ? v : Promise.resolve(v);
            }
      ) as HttpNext;
    }
    for (let i = steps.length - 1; i >= 0; i--) step = steps[i]!(slot, step);
    slot.next = step;
    return slot;
  };

  const onDrain = (req: BunRequest, srv: Server<GatewaySocketData>) =>
    dispatcher.handleRoute(
      route,
      req,
      isGet ? (req.method as HttpMethod) : method,
      undefined,
      undefined,
      srv,
    );

  if (h0Async) {
    if (capBody) {
      return (req, srv) => {
        if (dispatcher.gated) return onDrain(req, srv);
        const ctx = new Ctx(req, liveTpl, undefined, undefined, true);
        ctx._trackIdx = -1;
        tracker._count++;
        let slot = poolHead;
        if (slot !== undefined) {
          poolHead = slot.free;
          slot.free = undefined;
          poolSize--;
        } else {
          slot = createSlot();
        }
        slot.ctx = ctx;
        slot.index = 0;
        const out = (
          h0ElideThis ? h0(ctx, slot.next) : h0.call(first, ctx, slot.next)
        ) as Promise<Response>;
        if (h0MaySettleSync && peek.status(out) === "fulfilled")
          return slot.onOk(peek(out) as Response);
        return out.then(slot.onOk, slot.onErr);
      };
    }
    if (h0ElideThis) {
      return (req, srv) => {
        if (dispatcher.gated) return onDrain(req, srv);
        const ctx = new Ctx(req, liveTpl);
        ctx._trackIdx = -1;
        tracker._count++;
        let slot = poolHead;
        if (slot !== undefined) {
          poolHead = slot.free;
          slot.free = undefined;
          poolSize--;
        } else {
          slot = createSlot();
        }
        slot.ctx = ctx;
        slot.index = 0;
        const out = h0(ctx, slot.next) as Promise<Response>;
        if (h0MaySettleSync && peek.status(out) === "fulfilled")
          return slot.onOk(peek(out) as Response);
        return out.then(slot.onOk, slot.onErr);
      };
    }
    return (req, srv) => {
      if (dispatcher.gated) return onDrain(req, srv);
      const ctx = new Ctx(req, liveTpl);
      ctx._trackIdx = -1;
      tracker._count++;
      let slot = poolHead;
      if (slot !== undefined) {
        poolHead = slot.free;
        slot.free = undefined;
        poolSize--;
      } else {
        slot = createSlot();
      }
      slot.ctx = ctx;
      slot.index = 0;
      const out = h0.call(first, ctx, slot.next) as Promise<Response>;
      if (h0MaySettleSync && peek.status(out) === "fulfilled")
        return slot.onOk(peek(out) as Response);
      return out.then(slot.onOk, slot.onErr);
    };
  }

  return (req, srv) => {
    if (dispatcher.gated) return onDrain(req, srv);
    const ctx = capBody ? new Ctx(req, liveTpl, undefined, undefined, true) : new Ctx(req, liveTpl);
    ctx._trackIdx = -3;
    let slot = poolHead;
    if (slot !== undefined) {
      poolHead = slot.free;
      slot.free = undefined;
      poolSize--;
    } else {
      slot = createSlot();
    }
    slot.ctx = ctx;
    slot.index = 0;
    try {
      let out = h0ElideThis ? h0(ctx, slot.next) : h0.call(first, ctx, slot.next);
      if (out instanceof Response) {
        releaseSlot(slot);
        if (ctx._bag === undefined && ctx._chainSlot === undefined) {
          ctx._closed = true;
          return out;
        }
        if (ctx.fastClose()) {
          if (ctx._chainSlot !== undefined) {
            const cs = ctx._chainSlot;
            ctx._chainSlot = undefined;
            cs.release();
          }
          return out;
        }
        tracker.beginFast(ctx);
        return settle.finalize(ctx, ctx.applyCookies(out));
      }
      if (!(out instanceof Promise)) {
        if (!isThenableObject(out)) {
          releaseSlot(slot);
          throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
        }
        out = Promise.resolve(out);
      }
      tracker.beginFast(ctx);
      return (out as Promise<Response>).then(slot.onOk, slot.onErr);
    } catch (err) {
      releaseSlot(slot);
      tracker.beginFast(ctx);
      return settle.finishError(ctx, err);
    }
  };
}

/**
 * Native handler for middleware routes whose first middleware statically ignores `next()`.
 * Skips per-route slot/closure-chain setup and settles its Response/Promise through the shared
 * middleware settlement pool while preserving chain error semantics.
 */
function buildIgnoreNextNativeMiddlewareHandler(
  dispatcher: HttpDispatcher,
  route: RouteRuntime,
  method: HttpMethod,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
): BunRouteHandler {
  const first = route.middlewares![0]!;
  const h0 = first.handle;
  const h0Async = h0.constructor === AsyncFunction;
  const h0MaySettleSync = h0Async && !containsAwait(h0);
  const h0ElideThis = canElideThis(h0);
  const liveTpl = route.liveTpl;
  const Ctx = RequestContext;
  const capBody = route.captureBodyLength;
  const isGet = method === "GET";
  const onDrain = (req: BunRequest, srv: Server<GatewaySocketData>) =>
    dispatcher.handleRoute(
      route,
      req,
      isGet ? (req.method as HttpMethod) : method,
      undefined,
      undefined,
      srv,
    );

  if (h0Async) {
    return (req, srv) => {
      if (dispatcher.gated) return onDrain(req, srv);
      const ctx = capBody
        ? new Ctx(req, liveTpl, undefined, undefined, true)
        : new Ctx(req, liveTpl);
      ctx._trackIdx = -1;
      tracker._count++;
      const out = (
        h0ElideThis ? h0(ctx, IGNORE_NEXT) : h0.call(first, ctx, IGNORE_NEXT)
      ) as Promise<Response>;
      if (h0MaySettleSync && peek.status(out) === "fulfilled") {
        const val = peek(out);
        if (val instanceof Response && ctx._bag === undefined && ctx._chainSlot === undefined) {
          ctx._closed = true;
          ctx._trackIdx = -2;
          if (tracker._count > 0 && --tracker._count === 0 && tracker._idleResolve !== undefined)
            tracker._resolveIdle();
          return val;
        }
        return settle._finishChainSlow(ctx, val);
      }
      return settle.chain(out, ctx);
    };
  }

  return (req, srv) => {
    if (dispatcher.gated) return onDrain(req, srv);
    const ctx = capBody ? new Ctx(req, liveTpl, undefined, undefined, true) : new Ctx(req, liveTpl);
    ctx._trackIdx = -3;
    try {
      let out: unknown = h0ElideThis ? h0(ctx, IGNORE_NEXT) : h0.call(first, ctx, IGNORE_NEXT);
      if (out instanceof Response) {
        if (ctx._bag === undefined && ctx._chainSlot === undefined) {
          ctx._closed = true;
          return out;
        }
        if (ctx.fastClose()) return out;
        tracker.beginFast(ctx);
        return settle.finalize(ctx, ctx.applyCookies(out));
      }
      if (!(out instanceof Promise)) {
        if (!isThenableObject(out)) {
          throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
        }
        out = Promise.resolve(out);
      }
      tracker.beginFast(ctx);
      return settle.chain(out as Promise<Response>, ctx);
    } catch (err) {
      tracker.beginFast(ctx);
      return settle.finishError(ctx, err);
    }
  };
}

/**
 * Hot-path route dispatcher & native `Bun.serve({ routes })` handler compiler for `HttpServer`.
 *
 * Keeps Tier 1 (`invokeZero`), Tier 2 (`fast`, split by sync vs `AsyncFunction`), and Tier 3
 * (single-slot fused middleware runner) handlers compact and monomorphic for JSC DFG/FTL inlining
 * while sharing drain admission, unmatched 404 middleware execution, and context template
 * resolution with `HttpServer.fetch()`.
 */
export class HttpDispatcher {
  /** @internal Plain inline fields avoid ES `#private` brand checks inside native route closures. */
  readonly _options: HttpModuleOptions;
  readonly _trustedProxies: CompiledTrustedProxies;
  readonly _timeout: number;
  readonly _tracker: RequestTracker<RequestContext>;
  readonly _sessionManager: SessionManager;
  readonly _settle: RequestSettlement;
  readonly _serverRef: { current: Server<GatewaySocketData> | undefined };
  // One cold-path guard for native handlers during startup and drain.
  gated = false;
  drainAllowedPaths: Set<string> | undefined = undefined;
  fallbackModuleRef: ModuleRef | undefined = undefined;
  unmatchedBodyLimit = false;
  unmatchedChain: MiddlewareHandler | undefined = undefined;

  constructor(
    options: HttpModuleOptions,
    trustedProxies: CompiledTrustedProxies,
    timeout: number,
    tracker: RequestTracker<RequestContext>,
    sessionManager: SessionManager,
    settle: RequestSettlement,
    serverRef: { current: Server<GatewaySocketData> | undefined },
  ) {
    this._options = options;
    this._trustedProxies = trustedProxies;
    this._timeout = timeout;
    this._tracker = tracker;
    this._sessionManager = sessionManager;
    this._settle = settle;
    this._serverRef = serverRef;
  }

  /**
   * Builds a route-specialized handler for Bun's native route table so hot paths stay compact
   * enough for JSC DFG/FTL inlining while skipping method FFI checks and `req.params` cloning.
   */
  buildNativeHandler(route: RouteRuntime, method: HttpMethod): BunRouteHandler {
    const settle = this._settle;
    const tracker = this._tracker;
    const liveTpl = route.liveTpl;
    const Ctx = RequestContext;
    const timeout = route.timeout;
    const isGet = method === "GET";

    // Tier 1: zero-arg fast route (e.g. GET /hello, GET /json, POST /hello, POST /json).
    // All cold paths (draining, error mapping, non-Response normalization) are outlined so the
    // hot closure stays tiny for rapid JSC DFG/FTL tier-up and inlining.
    if (route.invokeZero !== undefined) {
      const onDrainZero = (req: BunRequest, srv: Server<GatewaySocketData>) =>
        this.handleRoute(route, req, req.method as HttpMethod, undefined, undefined, srv);
      const onFailZero = (req: BunRequest, srv: Server<GatewaySocketData>, err: unknown) =>
        this._failNativeZero(route, req, srv, err);
      const onFinishZero = (req: BunRequest, srv: Server<GatewaySocketData>, res: unknown) =>
        this._finishNativeZero(route, req, srv, res);

      if (route.directZero) {
        const rawFn = route.rawHandler;
        const ctrl = route.controller;
        if (rawFn.constructor === AsyncFunction) {
          if (timeout === 0) {
            const settleAsync = createTier2SettlePool(
              route,
              settle,
              tracker,
              !containsAwait(rawFn),
            );
            if (route.elideThis) {
              const fn = rawFn as () => Promise<unknown>;
              return (req, srv) => {
                if (this.gated) return onDrainZero(req, srv);
                const ctx = new Ctx(req, liveTpl);
                ctx._trackIdx = -1;
                tracker._count++;
                return settleAsync(fn(), ctx);
              };
            }
            return (req, srv) => {
              if (this.gated) return onDrainZero(req, srv);
              const ctx = new Ctx(req, liveTpl);
              ctx._trackIdx = -1;
              tracker._count++;
              return settleAsync(rawFn.call(ctrl) as Promise<unknown>, ctx);
            };
          }
          return (req, srv) => {
            if (this.gated) return onDrainZero(req, srv);
            const ctx = new Ctx(req, liveTpl);
            ctx._trackIdx = -1;
            tracker._count++;
            return settle.fastWithTimeout(
              route.elideThis
                ? (rawFn as () => Promise<unknown>)()
                : (rawFn.call(ctrl) as Promise<unknown>),
              route,
              ctx,
              timeout,
            );
          };
        }
        if (route.elideThis) {
          const fn = rawFn as () => unknown;
          return (req, srv) => {
            if (this.gated) return onDrainZero(req, srv);
            let res: unknown;
            try {
              res = fn();
            } catch (err) {
              return onFailZero(req, srv, err);
            }
            return res instanceof Response ? res : onFinishZero(req, srv, res);
          };
        }
        return (req, srv) => {
          if (this.gated) return onDrainZero(req, srv);
          let res: unknown;
          try {
            res = rawFn.call(ctrl);
          } catch (err) {
            return onFailZero(req, srv, err);
          }
          return res instanceof Response ? res : onFinishZero(req, srv, res);
        };
      }
      const invokeZero = route.invokeZero;
      return (req, srv) => {
        if (this.gated) return onDrainZero(req, srv);
        let res: unknown;
        try {
          res = invokeZero();
        } catch (err) {
          return onFailZero(req, srv, err);
        }
        return res instanceof Response ? res : onFinishZero(req, srv, res);
      };
    }

    // Tier 2: fast route with HttpContext (e.g. GET /users/:id, POST /json/large, validated routes).
    if (route.fast) {
      const onDrainFast = (req: BunRequest, srv: Server<GatewaySocketData>) =>
        this.handleRoute(
          route,
          req,
          isGet ? (req.method as HttpMethod) : method,
          undefined,
          undefined,
          srv,
        );
      const onErrFast = (ctx: RequestContext, err: unknown) =>
        settle.beginFail(ctx, timeout, false, err);
      const onDirtyFast = (ctx: RequestContext, res: Response) =>
        settle.finishResponse(route, ctx, res, false);

      if (route.directInvoke) {
        const rawFn = route.rawHandler;
        const ctrl = route.controller;
        // Dedicated AsyncFunction branch: separate FunctionExecutable (no sync/async IC pollution),
        // zero try/catch, zero instanceof Response, pre-armed _trackIdx = -1.
        if (rawFn.constructor === AsyncFunction) {
          if (timeout === 0) {
            if (containsAwait(rawFn)) {
              // Exact baseline pending path: zero probes and inline slot acquisition.
              const pool = createTier2SlotFactory(route, settle, tracker);
              if (route.elideThis) {
                const fn = rawFn as (ctx: RequestContext) => Promise<unknown>;
                return (req, srv) => {
                  if (this.gated) return onDrainFast(req, srv);
                  const ctx = new Ctx(req, liveTpl);
                  ctx._trackIdx = -1;
                  tracker._count++;
                  let slot = pool.head;
                  if (slot !== undefined) {
                    pool.head = slot.free;
                    slot.free = undefined;
                    pool.size--;
                  } else {
                    slot = pool.create();
                  }
                  slot.ctx = ctx;
                  return fn(ctx).then(slot.onOk, slot.onErr);
                };
              }
              return (req, srv) => {
                if (this.gated) return onDrainFast(req, srv);
                const ctx = new Ctx(req, liveTpl);
                ctx._trackIdx = -1;
                tracker._count++;
                let slot = pool.head;
                if (slot !== undefined) {
                  pool.head = slot.free;
                  slot.free = undefined;
                  pool.size--;
                } else {
                  slot = pool.create();
                }
                slot.ctx = ctx;
                return (rawFn.call(ctrl, ctx) as Promise<unknown>).then(slot.onOk, slot.onErr);
              };
            }
            // Await-free async handlers can resolve synchronously (`peek` fast settlement).
            const settleAsync = createTier2SettlePool(route, settle, tracker, true);
            if (route.elideThis) {
              const fn = rawFn as (ctx: RequestContext) => Promise<unknown>;
              return (req, srv) => {
                if (this.gated) return onDrainFast(req, srv);
                const ctx = new Ctx(req, liveTpl);
                ctx._trackIdx = -1;
                tracker._count++;
                return settleAsync(fn(ctx), ctx);
              };
            }
            return (req, srv) => {
              if (this.gated) return onDrainFast(req, srv);
              const ctx = new Ctx(req, liveTpl);
              ctx._trackIdx = -1;
              tracker._count++;
              return settleAsync(rawFn.call(ctrl, ctx) as Promise<unknown>, ctx);
            };
          }
          return (req, srv) => {
            if (this.gated) return onDrainFast(req, srv);
            const ctx = new Ctx(req, liveTpl);
            ctx._trackIdx = -1;
            tracker._count++;
            return settle.fastWithTimeout(
              rawFn.call(ctrl, ctx) as Promise<unknown>,
              route,
              ctx,
              timeout,
            );
          };
        }

        const onSlowFast =
          timeout === 0
            ? (() => {
                const settleAsync = createTier2SettlePool(route, settle, tracker);
                return (ctx: RequestContext, res: unknown) => {
                  if (res instanceof Promise) {
                    ctx._trackIdx = -1;
                    tracker._count++;
                    if (ctx._bag !== undefined && ctx._bag.lifecycle !== undefined)
                      tracker.track(ctx);
                    return settleAsync(res, ctx);
                  }
                  return this._finishNativeFastNonPromise(route, ctx, res);
                };
              })()
            : (ctx: RequestContext, res: unknown) => {
                if (res instanceof Promise) {
                  tracker.beginFast(ctx);
                  return settle.fastWithTimeout(res, route, ctx, timeout);
                }
                return this._finishNativeFastNonPromise(route, ctx, res);
              };

        if (route.elideThis) {
          const fn = rawFn as (ctx: RequestContext) => unknown;
          return (req, srv) => {
            if (this.gated) return onDrainFast(req, srv);
            const ctx = new Ctx(req, liveTpl);
            let res: unknown;
            try {
              res = fn(ctx);
            } catch (err) {
              return onErrFast(ctx, err);
            }
            if (res instanceof Response) {
              if (ctx._bag === undefined && ctx._chainSlot === undefined) {
                ctx._closed = true;
                return res;
              }
              return onDirtyFast(ctx, res);
            }
            return onSlowFast(ctx, res);
          };
        }
        return (req, srv) => {
          if (this.gated) return onDrainFast(req, srv);
          const ctx = new Ctx(req, liveTpl);
          let res: unknown;
          try {
            res = rawFn.call(ctrl, ctx);
          } catch (err) {
            return onErrFast(ctx, err);
          }
          if (res instanceof Response) {
            if (ctx._bag === undefined && ctx._chainSlot === undefined) {
              ctx._closed = true;
              return res;
            }
            return onDirtyFast(ctx, res);
          }
          return onSlowFast(ctx, res);
        };
      }

      const invoke = route.invoke;
      const onSlowValidated =
        timeout === 0
          ? (() => {
              const settleAsync = createTier2SettlePool(
                route,
                settle,
                tracker,
                !containsAwait(route.rawHandler),
              );
              return (ctx: RequestContext, res: unknown) => {
                if (res instanceof Promise) {
                  ctx._trackIdx = -1;
                  tracker._count++;
                  if (ctx._bag !== undefined && ctx._bag.lifecycle !== undefined)
                    tracker.track(ctx);
                  return settleAsync(res, ctx);
                }
                return this._finishNativeFastNonPromise(route, ctx, res);
              };
            })()
          : (ctx: RequestContext, res: unknown) => {
              if (res instanceof Promise) {
                tracker.beginFast(ctx);
                return settle.fastWithTimeout(res, route, ctx, timeout);
              }
              return this._finishNativeFastNonPromise(route, ctx, res);
            };
      return (req, srv) => {
        if (this.gated) return onDrainFast(req, srv);
        const ctx = new Ctx(req, liveTpl);
        let res: unknown;
        try {
          res = invoke(ctx);
        } catch (err) {
          return onErrFast(ctx, err);
        }
        if (res instanceof Response) {
          if (ctx._bag === undefined && ctx._chainSlot === undefined) {
            ctx._closed = true;
            return res;
          }
          return onDirtyFast(ctx, res);
        }
        return onSlowValidated(ctx, res);
      };
    }

    // Tier 3: untimed middleware route — short-circuit or single-slot fused runner (e.g. GET /mw).
    if (route.middlewares !== undefined && timeout === 0) {
      if (canIgnoreNext(route.middlewares[0]!.handle)) {
        return buildIgnoreNextNativeMiddlewareHandler(this, route, method, settle, tracker);
      }
      return buildFusedNativeMiddlewareHandler(this, route, method, settle, tracker);
    }

    // Tier 3 fallback: SSE routes or timed middleware routes (`timeout > 0`).
    const chain = route.chain!;
    const capBody = route.captureBodyLength;
    return (req, srv) => {
      if (this.gated)
        return this.handleRoute(
          route,
          req,
          isGet ? (req.method as HttpMethod) : method,
          undefined,
          undefined,
          srv,
        );
      const ctx = capBody
        ? new RequestContext(req, liveTpl, undefined, undefined, true)
        : new RequestContext(req, liveTpl);
      ctx._trackIdx = -3;
      try {
        let res = chain(ctx);
        if (res instanceof Response) {
          if (ctx.fastClose()) return res;
          tracker.beginFast(ctx);
          const done = settle.finalize(ctx, ctx.applyCookies(res));
          return timeout > 0 && done instanceof Promise
            ? settle.withTimeout(done, ctx, timeout)
            : done;
        }
        if (!(res instanceof Promise)) {
          if (!isThenableObject(res)) {
            throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
          }
          res = Promise.resolve(res);
        }
        tracker.beginFast(ctx);
        return timeout > 0 ? settle.chainWithTimeout(res, ctx, timeout) : settle.chain(res, ctx);
      } catch (err) {
        tracker.beginFast(ctx);
        const work = settle.finishError(ctx, err);
        return timeout > 0 && work instanceof Promise
          ? settle.withTimeout(work, ctx, timeout)
          : work;
      }
    };
  }

  handleUnmatched(
    req: BunRequest,
    method: HttpMethod,
    path: string,
    srv: Server<GatewaySocketData> | undefined,
    ip?: string,
  ): Response | Promise<Response> {
    const draining = this.gated || this._tracker.draining;
    const allow = draining ? this._allowedDuringDrain(req, method, path) : false;
    if (draining && !allow) return unavailable();
    if (!this.unmatchedChain) return notFound();
    const ctx = new RequestContext(req, unmatchedInfo(method), this.fallbackModuleRef, {
      method,
      path,
      server: srv,
      remoteAddress: ip,
      trustedProxies: this._trustedProxies,
      captureTransportBodyLength: this.unmatchedBodyLimit,
      sessionManager: this._sessionManager,
    });
    return this.runChain(this.unmatchedChain, ctx, this._timeout, allow);
  }

  handleRoute(
    route: RouteRuntime,
    req: BunRequest,
    method: HttpMethod,
    path: string | undefined,
    params: Record<string, string> | undefined,
    srv: Server<GatewaySocketData> | undefined,
    ip?: string,
  ): Response | Promise<Response> {
    const draining = this.gated;
    const allow = draining
      ? this._allowedDuringDrain(req, method, path ?? extractPathname(req.url))
      : false;
    if (draining && !allow) return unavailable();

    const invokeZero = route.invokeZero;
    if (invokeZero !== undefined) {
      let res: unknown;
      try {
        res = route.directZero
          ? route.elideThis
            ? route.rawHandler()
            : route.rawHandler.call(route.controller)
          : invokeZero();
      } catch (err) {
        return this._settle.beginFail(
          this._newCtx(route, req, method, params, srv, ip),
          route.timeout,
          allow,
          err,
        );
      }
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        res = peek(res);
      }
      if (res instanceof Response) return res;
      const asyncResult = isThenableObject(res) ? res : undefined;
      if (!asyncResult && !isTrackedStream(res)) {
        try {
          return serializeBody(
            res,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this._settle.beginFail(
            this._newCtx(route, req, method, params, srv, ip),
            route.timeout,
            allow,
            err,
          );
        }
      }
      const ctx = this._newCtx(route, req, method, params, srv, ip);
      return asyncResult
        ? this._settle.startAsyncFast(route, ctx, asyncResult, allow)
        : this._settle.finishSync(route, ctx, res, allow);
    }

    const ctx = this._newCtx(route, req, method, params, srv, ip);
    if (route.fast) {
      let res: unknown;
      try {
        res = route.directInvoke
          ? route.elideThis
            ? (route.rawHandler as (input: RequestContext) => unknown)(ctx)
            : route.rawHandler.call(route.controller, ctx)
          : route.invoke(ctx);
      } catch (err) {
        return this._settle.beginFail(ctx, route.timeout, allow, err);
      }
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        res = peek(res);
      }
      if (res instanceof Response) {
        if (ctx._bag === undefined && ctx._chainSlot === undefined) {
          ctx._closed = true;
          return res;
        }
        return this._settle.finishResponse(route, ctx, res, allow);
      }
      return isThenableObject(res)
        ? this._settle.startAsyncFast(route, ctx, res, allow)
        : this._settle.finishSync(route, ctx, res, allow);
    }
    return this.runChain(route.chain!, ctx, route.timeout, allow);
  }

  runChain(
    chain: MiddlewareHandler,
    ctx: RequestContext,
    timeout: number,
    allow: boolean,
  ): Response | Promise<Response> {
    try {
      let res = chain(ctx);
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        const unwrapped = peek(res);
        if (unwrapped instanceof Response) {
          if (ctx._chainSlot !== undefined) {
            const cs = ctx._chainSlot;
            ctx._chainSlot = undefined;
            cs.release();
          }
          res = unwrapped;
        }
      }
      if (res instanceof Response) {
        if (ctx.fastClose()) return res;
        if (!this._tracker.begin(ctx, allow)) {
          if (!ctx.deferred) this._settle.logDispose(ctx.dispose());
          return unavailable();
        }
        const done = this._settle.finalize(ctx, ctx.applyCookies(res));
        return timeout > 0 && done instanceof Promise
          ? this._settle.withTimeout(done, ctx, timeout)
          : done;
      }
      if (!(res instanceof Promise)) {
        if (!isThenableObject(res)) {
          throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
        }
        res = Promise.resolve(res);
      }
      if (!this._tracker.begin(ctx, allow)) {
        void res.catch(() => undefined);
        if (ctx._chainSlot !== undefined) {
          const cs = ctx._chainSlot;
          ctx._chainSlot = undefined;
          cs.release();
        }
        if (!ctx.deferred) this._settle.logDispose(ctx.dispose());
        return unavailable();
      }
      return timeout > 0
        ? this._settle.chainWithTimeout(res, ctx, timeout)
        : this._settle.chain(res, ctx);
    } catch (err) {
      if (!this._tracker.begin(ctx, allow)) {
        if (!ctx.deferred) this._settle.logDispose(ctx.dispose());
        return unavailable();
      }
      const work = this._settle.finishError(ctx, err);
      return timeout > 0 && work instanceof Promise
        ? this._settle.withTimeout(work, ctx, timeout)
        : work;
    }
  }

  /** @internal */
  _failNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    err: unknown,
  ): Response | Promise<Response> {
    return this._settle.beginFail(
      this._newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined),
      route.timeout,
      false,
      err,
    );
  }

  /** @internal */
  _finishNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    res: unknown,
  ): Response | Promise<Response> {
    if (res instanceof Promise && peek.status(res) === "fulfilled") {
      res = peek(res);
      if (res instanceof Response) return res;
    }
    const asyncResult = isThenableObject(res) ? res : undefined;
    if (!asyncResult && !isTrackedStream(res)) {
      try {
        return serializeBody(
          res,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this._failNativeZero(route, req, srv, err);
      }
    }
    const ctx = this._newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined);
    if (res instanceof Promise) {
      this._tracker.beginFast(ctx);
      return route.timeout > 0
        ? this._settle.fastWithTimeout(res, route, ctx, route.timeout)
        : this._settle.fast(res, route, ctx);
    }
    return asyncResult
      ? this._settle.startAsyncFast(route, ctx, asyncResult, false)
      : this._settle.finishSync(route, ctx, res, false);
  }

  /** @internal */
  _finishNativeFastNonPromise(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
  ): Response | Promise<Response> {
    if (isThenableObject(res)) return this._settle.startAsyncFast(route, ctx, res, false);
    if (!isTrackedStream(res)) {
      let out: Response;
      try {
        out = serializeBody(
          res,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this._settle.beginFail(ctx, route.timeout, false, err);
      }
      if (ctx.fastClose()) return out;
      return this._settle.finishResponse(route, ctx, out, false);
    }
    return this._settle.finishSync(route, ctx, res, false);
  }

  _allowedDuringDrain(req: Request, method: HttpMethod, path: string): boolean {
    if (!this._tracker.draining) return false;
    if (
      this.drainAllowedPaths !== undefined &&
      (method === "GET" || method === "HEAD") &&
      this.drainAllowedPaths.has(normalizePrefix(path))
    )
      return true;
    const pred = this._options.shutdown?.allowDuringDrain;
    if (!pred) return false;
    try {
      return pred(req) === true;
    } catch {
      return false;
    }
  }

  _newCtx(
    route: RouteRuntime,
    req: BunRequest,
    method: HttpMethod,
    params: Record<string, string> | undefined,
    srv: Server<GatewaySocketData> | undefined,
    ip: string | undefined,
  ): RequestContext {
    let tpl: RouteContextTemplate;
    if (method === route.info.method) {
      tpl =
        srv !== undefined
          ? route.liveTpl
          : (route.injectTpl ??= createRouteContextTemplate(
              route.info,
              route.info.method,
              route.info.path,
              route.moduleRef,
              undefined,
              this._trustedProxies,
              false,
              this._tracker,
              this._sessionManager,
            ));
    } else if (srv !== undefined) {
      tpl =
        route.liveHeadTpl ??
        (route.liveHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          this._serverRef,
          this._trustedProxies,
          false,
          this._tracker,
          this._sessionManager,
        ));
    } else {
      tpl =
        route.injectHeadTpl ??
        (route.injectHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          undefined,
          this._trustedProxies,
          false,
          this._tracker,
          this._sessionManager,
        ));
    }
    const ctx = new RequestContext(req, tpl, params, ip, route.captureBodyLength);
    ctx._trackIdx = -3;
    return ctx;
  }
}
