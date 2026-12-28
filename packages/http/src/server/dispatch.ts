// @sunxjs/transform-ignore
import { peek, type BunRequest, type Server } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import type { CompiledTrustedProxies } from "../context/ip.ts";
import {
  createRouteContextTemplate,
  RequestContext,
  type PooledChainSlot,
  type RouteContextTemplate,
} from "../context/request-context.ts";
import { HttpError, notFound, unavailable } from "../errors/index.ts";
import { extractPathname, type MiddlewareHandler } from "../middleware/index.ts";
import { canIgnoreNext, compiledHandle, IGNORE_NEXT, NEXT_TWICE } from "../middleware/unpooled.ts";
import type { HttpModuleOptions } from "../module.ts";
import { canElideThis } from "../routing/discovery.ts";
import { normalizePrefix } from "../routing/path.ts";
import { serializeBody } from "../routing/response.ts";
import type { SessionManager } from "../session/index.ts";
import { isTrackedStream } from "../sse/runtime.ts";
import type { HttpMethod, RegisteredMiddleware as HttpMiddleware, HttpSyncNext } from "../types.ts";
import type { GatewaySocketData } from "../ws/index.ts";
import { trimFreelist, type PoolRegistry } from "./pool-registry.ts";
import type { RequestSettlement } from "./settlement.ts";
import type { RequestTracker } from "./tracker.ts";
import type { BunRouteHandler, RouteRuntime } from "./types.ts";
import { unmatchedInfo } from "./utils.ts";

const AsyncFunction = (async () => {}).constructor;

/**
 * Conservative static check used only to decide whether to probe a promise with `Bun.peek`.
 * An `async` function containing `await` rarely resolves synchronously before returning.
 */
function containsAwait(fn: Function): boolean {
  const src = Function.prototype.toString.call(fn);
  return src.includes("[native code]") || /\bawait\b/.test(src);
}

function fastFinishResponse(
  val: unknown,
  ctx: RequestContext,
  tracker: RequestTracker<RequestContext>,
): Response | undefined {
  if (val instanceof Response && ctx._bag === undefined && ctx._chainSlot === undefined) {
    ctx._closed = true;
    ctx._trackIdx = -2;
    if (tracker._count > 0 && --tracker._count === 0 && tracker._idleResolve !== undefined) {
      tracker._resolveIdle();
    }
    return val;
  }
  return undefined;
}

interface Tier2SettleSlot {
  ctx: RequestContext | undefined;
  free: Tier2SettleSlot | undefined;
  readonly onOk: (val: unknown) => Response | Promise<Response>;
  readonly onErr: (err: unknown) => Response | Promise<Response>;
}

interface Tier2SlotPool {
  head: Tier2SettleSlot | undefined;
  size: number;
  readonly maxSize: number;
  create(): Tier2SettleSlot;
}

function createTier2SlotPool(
  route: RouteRuntime,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
  pools: PoolRegistry,
): Tier2SlotPool {
  const pool: Tier2SlotPool = {
    head: undefined,
    size: 0,
    maxSize: pools.maxPerRoute,
    create(): Tier2SettleSlot {
      const s: Tier2SettleSlot = {
        ctx: undefined,
        free: undefined,
        onOk: (val: unknown): Response | Promise<Response> => {
          const c = s.ctx!;
          s.ctx = undefined;
          if (pool.size < pool.maxSize) {
            s.free = pool.head;
            pool.head = s;
            pool.size++;
          }
          return fastFinishResponse(val, c, tracker) ?? settle._finishFastSlow(route, c, val);
        },
        onErr: (err: unknown): Response | Promise<Response> => {
          const c = s.ctx!;
          s.ctx = undefined;
          if (pool.size < pool.maxSize) {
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
  pools.register((keep) => {
    const trimmed = trimFreelist(pool.head, keep);
    pool.head = trimmed.head;
    pool.size = trimmed.size;
  });
  return pool;
}

function settleWithTier2Pool(
  pool: Tier2SlotPool,
  res: Promise<unknown>,
  ctx: RequestContext,
): Response | Promise<Response> {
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
}

/** Shared route-local async settler for untimed Tier 1/2 routes (with optional `Bun.peek`). */
function createTier2SettleFn(
  route: RouteRuntime,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
  pools: PoolRegistry,
  peekFulfilled = false,
): (res: Promise<unknown>, ctx: RequestContext) => Response | Promise<Response> {
  const pool = createTier2SlotPool(route, settle, tracker, pools);
  if (!peekFulfilled) {
    return (res, ctx) => settleWithTier2Pool(pool, res, ctx);
  }
  return (res, ctx) => {
    if (peek.status(res) === "fulfilled") {
      const val = peek(res);
      return fastFinishResponse(val, ctx, tracker) ?? settle._finishFastSlow(route, ctx, val);
    }
    return settleWithTier2Pool(pool, res, ctx);
  };
}

/** Shared slow-path handler for sync-typed Tier 2 routes returning Promises, thenables, or bodies. */
function createTier2SlowHandler(
  dispatcher: HttpDispatcher,
  route: RouteRuntime,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
  pools: PoolRegistry,
  timeout: number,
  peekFulfilled: boolean,
): (ctx: RequestContext, res: unknown) => Response | Promise<Response> {
  if (timeout === 0) {
    const settleAsync = createTier2SettleFn(route, settle, tracker, pools, peekFulfilled);
    return (ctx, res) => {
      if (res instanceof Promise) {
        ctx._trackIdx = -1;
        tracker._count++;
        if (ctx._bag !== undefined && ctx._bag.lifecycle !== undefined) tracker.track(ctx);
        return settleAsync(res, ctx);
      }
      return dispatcher._finishNativeFastNonPromise(route, ctx, res);
    };
  }
  return (ctx, res) => {
    if (res instanceof Promise) {
      if (peekFulfilled && peek.status(res) === "fulfilled") {
        const val = peek(res);
        return fastFinishResponse(val, ctx, tracker) ?? settle._finishFastSlow(route, ctx, val);
      }
      tracker.beginFast(ctx);
      return settle.fastWithTimeout(res, route, ctx, timeout);
    }
    return dispatcher._finishNativeFastNonPromise(route, ctx, res);
  };
}

interface FusedChainSlot extends PooledChainSlot {
  ctx: RequestContext | undefined;
  index: number;
  free: FusedChainSlot | undefined;
  next: HttpSyncNext;
  readonly onOk: (r: Response) => Response | Promise<Response>;
  readonly onErr: (err: unknown) => Response | Promise<Response>;
  release(): void;
}

type MakeFusedStep = (slot: FusedChainSlot, downstream: HttpSyncNext) => HttpSyncNext;

function compileFusedStep(
  current: HttpMiddleware,
  handle: ReturnType<typeof compiledHandle>,
  direct: boolean,
  index: number,
): MakeFusedStep {
  const noThis = canElideThis(handle);
  if (handle.constructor === AsyncFunction) {
    return noThis
      ? (slot, downstream) => () => {
          if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
          slot.index = index;
          return handle(slot.ctx!, downstream) as Promise<Response>;
        }
      : (slot, downstream) => () => {
          if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
          slot.index = index;
          return handle.call(current, slot.ctx!, downstream) as Promise<Response>;
        };
  }
  return (slot, downstream) => () => {
    if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
    slot.index = index;
    try {
      const out = noThis
        ? handle(slot.ctx!, downstream)
        : handle.call(current, slot.ctx!, downstream);
      return direct || out instanceof Promise ? out : Promise.resolve(out);
    } catch (err) {
      return Promise.reject(err);
    }
  };
}

function buildTerminalStep(
  slot: FusedChainSlot,
  route: RouteRuntime,
  len: number,
  terminalDirect: boolean,
  mapError: RequestSettlement["mapError"],
): HttpSyncNext {
  const { directTerminal, terminalZeroArg, rawHandler, controller, elideThis, terminalSlow } =
    route;
  const terminal = route.terminal!;
  if (!directTerminal) {
    return () => {
      if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
      slot.index = len;
      const v = terminal(slot.ctx!);
      return terminalDirect || v instanceof Promise ? v : Promise.resolve(v);
    };
  }
  return () => {
    if (slot.index >= len) return Promise.reject(new Error(NEXT_TWICE));
    slot.index = len;
    try {
      const res = terminalZeroArg
        ? elideThis
          ? (rawHandler as () => unknown)()
          : rawHandler.call(controller)
        : rawHandler.call(controller, slot.ctx!);
      if (res instanceof Response) return terminalDirect ? res : Promise.resolve(res);
      const out = terminalSlow!(slot.ctx!, res);
      return terminalDirect || out instanceof Promise ? out : Promise.resolve(out);
    } catch (err) {
      const mapped = mapError(err, slot.ctx!);
      return terminalDirect || mapped instanceof Promise ? mapped : Promise.resolve(mapped);
    }
  };
}

/**
 * Compiles a single-slot fused native Tier 3 middleware handler for both `timeout === 0`
 * and `timeout > 0`. Synchronous responses and `Bun.peek`-fulfilled promises bypass
 * `WheelSlot` allocation and `new Promise(...)` timeout wrapping completely (lazy timeout).
 */
function buildFusedNativeMiddlewareHandler(
  dispatcher: HttpDispatcher,
  route: RouteRuntime,
  method: HttpMethod,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
  pools: PoolRegistry,
  timeout: number,
): BunRouteHandler {
  const mw = route.middlewares!;
  const len = mw.length;
  const first = mw[0]!;
  const handles = mw.map(compiledHandle);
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
  const capBody = route.captureBodyLength;
  const isGet = method === "GET";
  const maxPool = pools.maxPerRoute;

  let poolHead: FusedChainSlot | undefined;
  let poolSize = 0;

  pools.register((keep) => {
    const trimmed = trimFreelist(poolHead, keep);
    poolHead = trimmed.head;
    poolSize = trimmed.size;
  });

  const releaseSlot = (s: FusedChainSlot): void => {
    if (s.ctx === undefined) return;
    s.ctx = undefined;
    // A short circuit may have retained an unused next(). Invalidate and discard this slot.
    if (s.index !== len) {
      s.index = len;
      return;
    }
    if (poolSize < maxPool) {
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
      next: IGNORE_NEXT,
      release: () => releaseSlot(slot),
      onOk: (r: Response): Response | Promise<Response> => {
        const c = slot.ctx!;
        releaseSlot(slot);
        return fastFinishResponse(r, c, tracker) ?? settle._finishChainSlow(c, r);
      },
      onErr: (err: unknown): Response | Promise<Response> => {
        const c = slot.ctx!;
        releaseSlot(slot);
        return settle.finishError(c, err);
      },
    };
    let step = buildTerminalStep(slot, route, len, terminalDirect, settle.mapError);
    for (let i = steps.length - 1; i >= 0; i--) step = steps[i]!(slot, step);
    slot.next = step;
    return slot;
  };

  const acquireSlot = (ctx: RequestContext): FusedChainSlot => {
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

  const callFirst = (ctx: RequestContext, next: HttpSyncNext) =>
    h0ElideThis ? h0(ctx, next) : h0.call(first, ctx, next);

  if (h0Async) {
    return (req, srv) => {
      if (dispatcher.gated) return onDrain(req, srv);
      const ctx = capBody
        ? new RequestContext(req, liveTpl, undefined, undefined, true)
        : new RequestContext(req, liveTpl);
      ctx._trackIdx = -1;
      tracker._count++;
      const slot = acquireSlot(ctx);
      const out = callFirst(ctx, slot.next) as Promise<Response>;
      if (h0MaySettleSync && peek.status(out) === "fulfilled") {
        return slot.onOk(peek(out) as Response);
      }
      if (timeout > 0) {
        ctx._chainSlot = slot;
        return settle.chainWithTimeout(out, ctx, timeout);
      }
      return out.then(slot.onOk, slot.onErr);
    };
  }

  return (req, srv) => {
    if (dispatcher.gated) return onDrain(req, srv);
    const ctx = capBody
      ? new RequestContext(req, liveTpl, undefined, undefined, true)
      : new RequestContext(req, liveTpl);
    ctx._trackIdx = -3;
    const slot = acquireSlot(ctx);
    try {
      let out = callFirst(ctx, slot.next);
      if (out instanceof Response) {
        releaseSlot(slot);
        if (ctx._bag === undefined && ctx._chainSlot === undefined) {
          ctx._closed = true;
          return out;
        }
        if (ctx.fastClose()) return out;
        tracker.beginFast(ctx);
        const done = settle.finalize(ctx, ctx.applyCookies(out));
        return timeout > 0 && done instanceof Promise
          ? settle.withTimeout(done, ctx, timeout)
          : done;
      }
      if (!(out instanceof Promise)) {
        if (!isThenableObject(out)) {
          releaseSlot(slot);
          throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
        }
        out = Promise.resolve(out);
      }
      if (timeout > 0) {
        // Lazy timeout: only allocate WheelSlot when middleware returns a genuinely pending Promise.
        if (peek.status(out as Promise<Response>) === "fulfilled") {
          const val = peek(out as Promise<Response>);
          releaseSlot(slot);
          if (val instanceof Response && ctx.fastClose()) return val;
          tracker.beginFast(ctx);
          const done = settle._finishChainSlow(ctx, val);
          return done instanceof Promise ? settle.withTimeout(done, ctx, timeout) : done;
        }
        ctx._chainSlot = slot;
        tracker.beginFast(ctx);
        return settle.chainWithTimeout(out as Promise<Response>, ctx, timeout);
      }
      tracker.beginFast(ctx);
      return (out as Promise<Response>).then(slot.onOk, slot.onErr);
    } catch (err) {
      releaseSlot(slot);
      tracker.beginFast(ctx);
      const work = settle.finishError(ctx, err);
      return timeout > 0 && work instanceof Promise ? settle.withTimeout(work, ctx, timeout) : work;
    }
  };
}

/**
 * Native handler for middleware routes whose first middleware statically ignores `next()`.
 * Supports both `timeout === 0` and lazy `timeout > 0` without slot/closure-chain setup.
 */
function buildIgnoreNextNativeMiddlewareHandler(
  dispatcher: HttpDispatcher,
  route: RouteRuntime,
  method: HttpMethod,
  settle: RequestSettlement,
  tracker: RequestTracker<RequestContext>,
  timeout: number,
): BunRouteHandler {
  const first = route.middlewares![0]!;
  const h0 = first.handle;
  const h0Async = h0.constructor === AsyncFunction;
  const h0MaySettleSync = h0Async && !containsAwait(h0);
  const h0ElideThis = canElideThis(h0);
  const liveTpl = route.liveTpl;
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
  const callFirst = (ctx: RequestContext) =>
    h0ElideThis ? h0(ctx, IGNORE_NEXT) : h0.call(first, ctx, IGNORE_NEXT);

  if (h0Async) {
    return (req, srv) => {
      if (dispatcher.gated) return onDrain(req, srv);
      const ctx = capBody
        ? new RequestContext(req, liveTpl, undefined, undefined, true)
        : new RequestContext(req, liveTpl);
      ctx._trackIdx = -1;
      tracker._count++;
      const out = callFirst(ctx) as Promise<Response>;
      if (h0MaySettleSync && peek.status(out) === "fulfilled") {
        const val = peek(out);
        return fastFinishResponse(val, ctx, tracker) ?? settle._finishChainSlow(ctx, val);
      }
      return timeout > 0 ? settle.chainWithTimeout(out, ctx, timeout) : settle.chain(out, ctx);
    };
  }

  return (req, srv) => {
    if (dispatcher.gated) return onDrain(req, srv);
    const ctx = capBody
      ? new RequestContext(req, liveTpl, undefined, undefined, true)
      : new RequestContext(req, liveTpl);
    ctx._trackIdx = -3;
    try {
      let out: unknown = callFirst(ctx);
      if (out instanceof Response) {
        if (ctx._bag === undefined && ctx._chainSlot === undefined) {
          ctx._closed = true;
          return out;
        }
        if (ctx.fastClose()) return out;
        tracker.beginFast(ctx);
        const done = settle.finalize(ctx, ctx.applyCookies(out));
        return timeout > 0 && done instanceof Promise
          ? settle.withTimeout(done, ctx, timeout)
          : done;
      }
      if (!(out instanceof Promise)) {
        if (!isThenableObject(out)) {
          throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
        }
        out = Promise.resolve(out);
      }
      tracker.beginFast(ctx);
      return timeout > 0
        ? settle.chainWithTimeout(out as Promise<Response>, ctx, timeout)
        : settle.chain(out as Promise<Response>, ctx);
    } catch (err) {
      tracker.beginFast(ctx);
      const work = settle.finishError(ctx, err);
      return timeout > 0 && work instanceof Promise ? settle.withTimeout(work, ctx, timeout) : work;
    }
  };
}

/**
 * Hot-path route dispatcher & native `Bun.serve({ routes })` handler compiler for `HttpServer`.
 *
 * Keeps Tier 1 (`invokeZero`), Tier 2 (`fast`, split by sync vs `AsyncFunction`), and Tier 3
 * (single-slot fused middleware runner, both `timeout === 0` and lazy `timeout > 0`) compact
 * and monomorphic for JSC DFG/FTL inlining.
 */
export class HttpDispatcher {
  /** @internal Plain inline fields avoid ES `#private` brand checks inside native route closures. */
  readonly _options: HttpModuleOptions;
  readonly _trustedProxies: CompiledTrustedProxies;
  readonly _timeout: number;
  readonly _tracker: RequestTracker<RequestContext>;
  readonly _pools: PoolRegistry;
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
    pools: PoolRegistry,
    sessionManager: SessionManager,
    settle: RequestSettlement,
    serverRef: { current: Server<GatewaySocketData> | undefined },
  ) {
    this._options = options;
    this._trustedProxies = trustedProxies;
    this._timeout = timeout;
    this._tracker = tracker;
    this._pools = pools;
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
    const pools = this._pools;
    const liveTpl = route.liveTpl;
    const timeout = route.timeout;
    const isGet = method === "GET";

    // Tier 1: zero-arg fast route (e.g. GET /hello, GET /json, POST /hello, POST /json).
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
        const callZero = route.elideThis ? (rawFn as () => unknown) : () => rawFn.call(ctrl);
        if (rawFn.constructor === AsyncFunction) {
          const maySettleSync = !containsAwait(rawFn);
          if (timeout === 0) {
            const settleAsync = createTier2SettleFn(route, settle, tracker, pools, maySettleSync);
            return (req, srv) => {
              if (this.gated) return onDrainZero(req, srv);
              const ctx = new RequestContext(req, liveTpl);
              ctx._trackIdx = -1;
              tracker._count++;
              return settleAsync(callZero() as Promise<unknown>, ctx);
            };
          }
          return (req, srv) => {
            if (this.gated) return onDrainZero(req, srv);
            const ctx = new RequestContext(req, liveTpl);
            ctx._trackIdx = -1;
            tracker._count++;
            const p = callZero() as Promise<unknown>;
            if (maySettleSync && peek.status(p) === "fulfilled") {
              const val = peek(p);
              return (
                fastFinishResponse(val, ctx, tracker) ?? settle._finishFastSlow(route, ctx, val)
              );
            }
            return settle.fastWithTimeout(p, route, ctx, timeout);
          };
        }
        return (req, srv) => {
          if (this.gated) return onDrainZero(req, srv);
          let res: unknown;
          try {
            res = callZero();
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
        const callFast = route.elideThis
          ? (rawFn as (ctx: RequestContext) => unknown)
          : (ctx: RequestContext) => rawFn.call(ctrl, ctx);
        if (rawFn.constructor === AsyncFunction) {
          const maySettleSync = !containsAwait(rawFn);
          if (timeout === 0) {
            if (!maySettleSync) {
              const pool = createTier2SlotPool(route, settle, tracker, pools);
              return (req, srv) => {
                if (this.gated) return onDrainFast(req, srv);
                const ctx = new RequestContext(req, liveTpl);
                ctx._trackIdx = -1;
                tracker._count++;
                return settleWithTier2Pool(pool, callFast(ctx) as Promise<unknown>, ctx);
              };
            }
            const settleAsync = createTier2SettleFn(route, settle, tracker, pools, true);
            return (req, srv) => {
              if (this.gated) return onDrainFast(req, srv);
              const ctx = new RequestContext(req, liveTpl);
              ctx._trackIdx = -1;
              tracker._count++;
              return settleAsync(callFast(ctx) as Promise<unknown>, ctx);
            };
          }
          return (req, srv) => {
            if (this.gated) return onDrainFast(req, srv);
            const ctx = new RequestContext(req, liveTpl);
            ctx._trackIdx = -1;
            tracker._count++;
            const p = callFast(ctx) as Promise<unknown>;
            // Lazy timeout: skip WheelSlot & Promise wrapper when async handler already fulfilled.
            if (maySettleSync && peek.status(p) === "fulfilled") {
              const val = peek(p);
              return (
                fastFinishResponse(val, ctx, tracker) ?? settle._finishFastSlow(route, ctx, val)
              );
            }
            return settle.fastWithTimeout(p, route, ctx, timeout);
          };
        }

        const onSlowFast = createTier2SlowHandler(
          this,
          route,
          settle,
          tracker,
          pools,
          timeout,
          false,
        );
        return (req, srv) => {
          if (this.gated) return onDrainFast(req, srv);
          const ctx = new RequestContext(req, liveTpl);
          let res: unknown;
          try {
            res = callFast(ctx);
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
      const onSlowValidated = createTier2SlowHandler(
        this,
        route,
        settle,
        tracker,
        pools,
        timeout,
        !containsAwait(route.rawHandler),
      );
      return (req, srv) => {
        if (this.gated) return onDrainFast(req, srv);
        const ctx = new RequestContext(req, liveTpl);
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

    // Tier 3: non-SSE middleware route — single-slot fused runner for both timeout === 0 & > 0.
    if (route.middlewares !== undefined) {
      if (canIgnoreNext(route.middlewares[0]!.handle)) {
        return buildIgnoreNextNativeMiddlewareHandler(
          this,
          route,
          method,
          settle,
          tracker,
          timeout,
        );
      }
      return buildFusedNativeMiddlewareHandler(
        this,
        route,
        method,
        settle,
        tracker,
        pools,
        timeout,
      );
    }

    // Tier 3 fallback: SSE routes (which always have `timeout === 0`).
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

    if (route.staticEntry !== undefined) {
      const entry = route.staticEntry;
      return new Response(method === "HEAD" || entry.body.byteLength === 0 ? null : entry.body, {
        status: entry.status,
        headers: entry.headers,
      });
    }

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
