// @sunxjs/transform-ignore
import { peek, type BunRequest, type Server } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import {
  createRouteContextTemplate,
  RequestContext,
  type CompiledTrustedProxies,
  type RouteContextTemplate,
} from "../context/index.ts";
import { HttpError, notFound, unavailable } from "../errors/index.ts";
import { extractPathname, type MiddlewareHandler } from "../middleware/index.ts";
import type { HttpModuleOptions } from "../module.ts";
import { normalizePrefix } from "../routing/path.ts";
import { normalizeResult } from "../routing/response.ts";
import type { SessionManager } from "../session/index.ts";
import { SseStream } from "../sse/stream.ts";
import type { HttpMethod } from "../types.ts";
import type { GatewaySocketData } from "../ws/index.ts";
import type { RequestSettlement } from "./settlement.ts";
import type { RequestTracker } from "./tracker.ts";
import type { BunRouteHandler, RouteRuntime } from "./types.ts";
import { unmatchedInfo } from "./utils.ts";

/**
 * Hot-path route dispatcher & native `Bun.serve({ routes })` handler compiler for `HttpServer`.
 *
 * Keeps Tier 1 (`invokeZero`), Tier 2 (`fast`), and Tier 3 (`chain`) handlers compact and
 * monomorphic for JSC DFG/FTL inlining while sharing drain admission, unmatched 404 middleware
 * execution, and context template resolution with `HttpServer.fetch()`.
 */
export class HttpDispatcher {
  readonly #options: HttpModuleOptions;
  readonly #trustedProxies: CompiledTrustedProxies;
  readonly #timeout: number;
  readonly #tracker: RequestTracker<RequestContext>;
  readonly #sessionManager: SessionManager;
  readonly #settle: RequestSettlement;
  readonly #serverRef: { current: Server<GatewaySocketData> | undefined };
  draining = false;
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
    this.#options = options;
    this.#trustedProxies = trustedProxies;
    this.#timeout = timeout;
    this.#tracker = tracker;
    this.#sessionManager = sessionManager;
    this.#settle = settle;
    this.#serverRef = serverRef;
  }

  /**
   * Builds a route-specialized handler for Bun's native route table so hot paths stay compact
   * enough for JSC DFG/FTL inlining while skipping method FFI checks and `req.params` cloning.
   */
  buildNativeHandler(route: RouteRuntime, method: HttpMethod): BunRouteHandler {
    const liveTpl = route.liveTpl;

    // Tier 1: zero-arg fast route (e.g. GET /json) — cannot read ctx.method; Bun strips HEAD body natively.
    if (route.invokeZero !== undefined) {
      const invokeZero = route.invokeZero;
      return (req, srv) => {
        if (this.draining)
          return this.handleRoute(route, req, req.method as HttpMethod, undefined, undefined, srv);
        let res: unknown;
        try {
          res = invokeZero();
        } catch (err) {
          return this.#failNativeZero(route, req, srv, err);
        }
        return res instanceof Response ? res : this.#finishNativeZero(route, req, srv, res);
      };
    }

    // Tier 2: fast route with HttpContext (e.g. GET /users/:id, POST /echo, zero-mw validated routes).
    if (route.fast) {
      const invoke = route.invoke;
      return (req, srv) => {
        if (this.draining)
          return this.handleRoute(
            route,
            req,
            method === "GET" ? (req.method as HttpMethod) : method,
            undefined,
            undefined,
            srv,
          );
        const ctx = new RequestContext(req, liveTpl);
        let res: unknown;
        try {
          res = invoke(ctx);
        } catch (err) {
          return this.#settle.beginFail(ctx, route.timeoutMs, false, err);
        }
        return res instanceof Response && ctx.fastClose()
          ? res
          : this.#finishNativeFast(route, ctx, res);
      };
    }

    // Tier 3: middleware / SSE route (e.g. GET /mw).
    const chain = route.chain!;
    const timeoutMs = route.timeoutMs;
    const capBody = route.captureBodyLength;
    return (req, srv) => {
      if (this.draining)
        return this.handleRoute(
          route,
          req,
          method === "GET" ? (req.method as HttpMethod) : method,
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
          this.#tracker.beginFast(ctx);
          const done = this.#settle.finalize(ctx, ctx.applyCookies(res));
          return timeoutMs > 0 && done instanceof Promise
            ? this.#settle.withTimeout(done, ctx, timeoutMs)
            : done;
        }
        if (!(res instanceof Promise)) {
          if (!isThenableObject(res)) {
            throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
          }
          res = Promise.resolve(res);
        }
        this.#tracker.beginFast(ctx);
        return timeoutMs > 0
          ? this.#settle.chainWithTimeout(res, ctx, timeoutMs)
          : this.#settle.chain(res, ctx);
      } catch (err) {
        this.#tracker.beginFast(ctx);
        const work = this.#settle.finishError(ctx, err);
        return timeoutMs > 0 && work instanceof Promise
          ? this.#settle.withTimeout(work, ctx, timeoutMs)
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
    const draining = this.draining || this.#tracker.draining;
    const allow = draining ? this.#allowedDuringDrain(req, method, path) : false;
    if (draining && !allow) return unavailable();
    if (!this.unmatchedChain) return notFound();
    const ctx = new RequestContext(req, unmatchedInfo(method), this.fallbackModuleRef, {
      method,
      path,
      server: srv,
      remoteAddress: ip,
      trustedProxies: this.#trustedProxies,
      captureTransportBodyLength: this.unmatchedBodyLimit,
      sessionManager: this.#sessionManager,
    });
    return this.runChain(this.unmatchedChain, ctx, this.#timeout, allow);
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
    const draining = this.draining;
    const allow = draining
      ? this.#allowedDuringDrain(req, method, path ?? extractPathname(req.url))
      : false;
    if (draining && !allow) return unavailable();

    const invokeZero = route.invokeZero;
    if (invokeZero !== undefined) {
      let res: unknown;
      try {
        res = invokeZero();
      } catch (err) {
        return this.#settle.beginFail(
          this.#newCtx(route, req, method, params, srv, ip),
          route.timeoutMs,
          allow,
          err,
        );
      }
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        res = peek(res);
      }
      if (res instanceof Response) return res;
      if (!isThenableObject(res) && !(res instanceof SseStream)) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this.#settle.beginFail(
            this.#newCtx(route, req, method, params, srv, ip),
            route.timeoutMs,
            allow,
            err,
          );
        }
      }
      const ctx = this.#newCtx(route, req, method, params, srv, ip);
      return isThenableObject(res)
        ? this.#settle.startAsyncFast(route, ctx, res, allow)
        : this.#settle.finishSync(route, ctx, res, allow);
    }

    const ctx = this.#newCtx(route, req, method, params, srv, ip);
    if (route.fast) {
      const invoke = route.invoke;
      let res: unknown;
      try {
        res = invoke(ctx);
      } catch (err) {
        return this.#settle.beginFail(ctx, route.timeoutMs, allow, err);
      }
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        res = peek(res);
      }
      if (res instanceof Response && ctx.fastClose()) return res;
      if (!isThenableObject(res) && !(res instanceof SseStream) && ctx.fastClose()) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this.#settle.beginFail(ctx, route.timeoutMs, allow, err);
        }
      }
      return isThenableObject(res)
        ? this.#settle.startAsyncFast(route, ctx, res, allow)
        : this.#settle.finishSync(route, ctx, res, allow);
    }
    return this.runChain(route.chain!, ctx, route.timeoutMs, allow);
  }

  runChain(
    chain: MiddlewareHandler,
    ctx: RequestContext,
    timeout: number,
    allow: boolean,
  ): Response | Promise<Response> {
    if (this.#tracker.draining && !allow) return unavailable();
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
        if (!this.#tracker.begin(ctx, allow)) {
          if (!ctx.deferred) this.#settle.logDispose(ctx.dispose());
          return unavailable();
        }
        const done = this.#settle.finalize(ctx, ctx.applyCookies(res));
        return timeout > 0 && done instanceof Promise
          ? this.#settle.withTimeout(done, ctx, timeout)
          : done;
      }
      if (!(res instanceof Promise)) {
        if (!isThenableObject(res)) {
          throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
        }
        res = Promise.resolve(res);
      }
      if (!this.#tracker.begin(ctx, allow)) {
        void Promise.resolve(res).catch(() => undefined);
        if (ctx._chainSlot !== undefined) {
          const cs = ctx._chainSlot;
          ctx._chainSlot = undefined;
          cs.release();
        }
        if (!ctx.deferred) this.#settle.logDispose(ctx.dispose());
        return unavailable();
      }
      return timeout > 0
        ? this.#settle.chainWithTimeout(res, ctx, timeout)
        : this.#settle.chain(res, ctx);
    } catch (err) {
      if (!this.#tracker.begin(ctx, allow)) {
        if (!ctx.deferred) this.#settle.logDispose(ctx.dispose());
        return unavailable();
      }
      const work = this.#settle.finishError(ctx, err);
      return timeout > 0 && work instanceof Promise
        ? this.#settle.withTimeout(work, ctx, timeout)
        : work;
    }
  }

  #failNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    err: unknown,
  ): Response | Promise<Response> {
    return this.#settle.beginFail(
      this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined),
      route.timeoutMs,
      false,
      err,
    );
  }

  #finishNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    res: unknown,
  ): Response | Promise<Response> {
    if (res instanceof Promise && peek.status(res) === "fulfilled") {
      res = peek(res);
      if (res instanceof Response) return res;
    }
    if (!isThenableObject(res) && !(res instanceof SseStream)) {
      try {
        return normalizeResult(
          res as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this.#failNativeZero(route, req, srv, err);
      }
    }
    const ctx = this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined);
    if (res instanceof Promise) {
      this.#tracker.beginFast(ctx);
      return route.timeoutMs > 0
        ? this.#settle.fastWithTimeout(res, route, ctx, route.timeoutMs)
        : this.#settle.fast(res, route, ctx);
    }
    return isThenableObject(res)
      ? this.#settle.startAsyncFast(route, ctx, res, false)
      : this.#settle.finishSync(route, ctx, res, false);
  }

  #finishNativeFast(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
  ): Response | Promise<Response> {
    if (res instanceof Promise) {
      if (peek.status(res) === "fulfilled") {
        res = peek(res);
        if (res instanceof Response && ctx.fastClose()) return res;
      } else {
        this.#tracker.beginFast(ctx);
        return route.timeoutMs > 0
          ? this.#settle.fastWithTimeout(res, route, ctx, route.timeoutMs)
          : this.#settle.fast(res, route, ctx);
      }
    }
    if (!isThenableObject(res) && !(res instanceof SseStream) && ctx.fastClose()) {
      try {
        return normalizeResult(
          res as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this.#settle.beginFail(ctx, route.timeoutMs, false, err);
      }
    }
    return isThenableObject(res)
      ? this.#settle.startAsyncFast(route, ctx, res, false)
      : this.#settle.finishSync(route, ctx, res, false);
  }

  #allowedDuringDrain(req: Request, method: HttpMethod, path: string): boolean {
    if (
      this.drainAllowedPaths !== undefined &&
      this.drainAllowedPaths.size > 0 &&
      (method === "GET" || method === "HEAD") &&
      this.drainAllowedPaths.has(normalizePrefix(path))
    )
      return true;
    const pred = this.#options.shutdown?.allowDuringDrain;
    if (!pred) return false;
    try {
      return pred(req) === true;
    } catch {
      return false;
    }
  }

  #newCtx(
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
              this.#trustedProxies,
              false,
              this.#tracker,
              this.#sessionManager,
            ));
    } else if (srv !== undefined) {
      tpl =
        route.liveHeadTpl ??
        (route.liveHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          this.#serverRef,
          this.#trustedProxies,
          false,
          this.#tracker,
          this.#sessionManager,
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
          this.#trustedProxies,
          false,
          this.#tracker,
          this.#sessionManager,
        ));
    }
    const ctx = new RequestContext(req, tpl, params, ip, route.captureBodyLength);
    ctx._trackIdx = -3;
    return ctx;
  }
}
