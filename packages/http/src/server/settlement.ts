// @sunxjs/transform-ignore
import { peek } from "bun";
import type { Logger } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import type { RequestContext } from "../context/index.ts";
import { ErrorFilter, fallback500, HttpError, unavailable } from "../errors/index.ts";
import { serializeBody } from "../routing/response.ts";
import { isTrackedStream, type TrackedStream } from "../sse/runtime.ts";
import type { HttpContext } from "../types.ts";
import { MAX_FREE, type RequestTracker } from "./tracker.ts";
import type { AsyncSettleSlot, RouteRuntime, WheelSlot } from "./types.ts";

/**
 * Static Promise executor shared by all timed request wrappers (`fastWithTimeout`,
 * `chainWithTimeout`, `withTimeout`). Avoids allocating per-request executor closures
 * and lexical environments while still executing synchronously inside `new Promise(...)`.
 */
let pendingTimedResolve: ((res: Response) => void) | undefined;
function captureTimedResolve(resolve: (res: Response) => void): void {
  pendingTimedResolve = resolve;
}

/**
 * Pooled async/timeout request settlement, error mapping, and scope disposal engine for `HttpServer`.
 *
 * Isolates freelist management (`AsyncSettleSlot`), pre-bound `WheelSlot` timeout handlers,
 * synchronous-first `ErrorFilter` mapping, and deferred DI scope cleanup away from `HttpServer`'s
 * lifecycle and hot-path dispatch table.
 */
export class RequestSettlement {
  /** @internal Plain inline fields avoid ES `#private` brand checks on hot async settlement. */
  readonly _logger: Logger;
  readonly _tracker: RequestTracker<RequestContext>;
  readonly _trackStream: (
    stream: TrackedStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ) => Response;
  _errorFilter: ErrorFilter | undefined;
  _freeSettle: AsyncSettleSlot | undefined = undefined;
  _freeSettleSize = 0;

  constructor(
    logger: Logger,
    tracker: RequestTracker<RequestContext>,
    trackStream: (
      stream: TrackedStream,
      ctx: RequestContext,
      headers: Bun.HeadersInit | undefined,
    ) => Response,
  ) {
    this._logger = logger;
    this._tracker = tracker;
    this._trackStream = trackStream;
  }

  get errorFilter(): ErrorFilter | undefined {
    return this._errorFilter;
  }

  setErrorFilter(filter: ErrorFilter): void {
    this._errorFilter = filter;
  }

  logDispose = (p: Promise<void> | undefined): void => {
    if (p) {
      void p.catch((c) =>
        this._logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        }),
      );
    }
  };

  startAsyncFast(
    route: RouteRuntime,
    ctx: RequestContext,
    res: PromiseLike<unknown>,
    allow: boolean,
  ): Response | Promise<Response> {
    if (!this._tracker.begin(ctx, allow)) {
      void Promise.resolve(res).catch(() => undefined);
      if (!ctx.deferred) this.logDispose(ctx.dispose());
      return unavailable();
    }
    const p = res instanceof Promise ? res : Promise.resolve(res);
    return route.timeout > 0
      ? this.fastWithTimeout(p, route, ctx, route.timeout)
      : this.fast(p, route, ctx);
  }

  /** Uses pooled `.then()` callbacks to avoid per-request async frames and closures. */
  fast(res: Promise<unknown>, route: RouteRuntime, ctx: RequestContext): Promise<Response> {
    const slot = this._allocSettleSlot();
    slot.ctx = ctx;
    slot.route = route;
    return res.then(slot.onFastOk, slot.onErr);
  }

  chain(res: Promise<Response>, ctx: RequestContext): Promise<Response> {
    const slot = this._allocSettleSlot();
    slot.ctx = ctx;
    return res.then(slot.onChainOk, slot.onErr);
  }

  fastWithTimeout(
    res: Promise<unknown>,
    route: RouteRuntime,
    ctx: RequestContext,
    timeout: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this._tracker.acquireRequestTimeout(timeout, this._onRequestTimeout, ctx, resolve);
    slot.route = route;
    if (slot.onFastOk === undefined) this._bindTimedSlotHandlers(slot);
    void res.then(slot.onFastOk!, slot.onErr!);
    return promise;
  }

  chainWithTimeout(
    res: Promise<Response>,
    ctx: RequestContext,
    timeout: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this._tracker.acquireRequestTimeout(timeout, this._onRequestTimeout, ctx, resolve);
    if (slot.onChainOk === undefined) this._bindTimedSlotHandlers(slot);
    void res.then(slot.onChainOk!, slot.onErr!);
    return promise;
  }

  withTimeout(work: Promise<Response>, ctx: RequestContext, timeout: number): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this._tracker.acquireRequestTimeout(timeout, this._onRequestTimeout, ctx, resolve);
    if (slot.onErr === undefined) this._bindTimedSlotHandlers(slot);
    void work.then(this._doneHandler(slot), slot.onErr!);
    return promise;
  }

  _renderValue(route: RouteRuntime, ctx: RequestContext, value: unknown): Response {
    return isTrackedStream(value)
      ? this._trackStream(value, ctx, route.preparedHeaders?.raw)
      : serializeBody(
          value,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
  }

  finishSync(
    route: RouteRuntime,
    ctx: RequestContext,
    value: unknown,
    allow: boolean,
  ): Response | Promise<Response> {
    let res: Response;
    try {
      res = this._renderValue(route, ctx, value);
    } catch (err) {
      return this.beginFail(ctx, route.timeout, allow, err);
    }
    return this.finishResponse(route, ctx, res, allow);
  }

  finishResponse(
    route: RouteRuntime,
    ctx: RequestContext,
    res: Response,
    allow: boolean,
  ): Response | Promise<Response> {
    // Serialization (including user-defined toJSON) can itself write cookies or open a scope.
    if (ctx.fastClose()) return res;
    try {
      const response = ctx.applyCookies(res);
      if (ctx.deferred) return response;
      const disposal = ctx.dispose();
      if (!disposal) return response;
      return this._awaitFinishSyncDispose(disposal, ctx, response, allow);
    } catch (err) {
      return this.beginFail(ctx, route.timeout, allow, err);
    }
  }

  /** @internal Slow path for route-local Tier 2 pooled async settlement. */
  _finishFastSlow(
    route: RouteRuntime,
    ctx: RequestContext,
    val: unknown,
  ): Response | Promise<Response> {
    try {
      return this._finishAsync(route, ctx, val);
    } catch (err) {
      return this.finishError(ctx, err);
    }
  }

  /** @internal Slow path for route-local Tier 3 fused middleware settlement. */
  _finishChainSlow(ctx: RequestContext, r: unknown): Response | Promise<Response> {
    if (r instanceof Response) {
      if (ctx.fastClose()) {
        this._tracker.finishFast(ctx);
        return r;
      }
      try {
        return this.finalize(ctx, ctx.applyCookies(r));
      } catch (err) {
        return this.finishError(ctx, err);
      }
    }
    return this.finishError(
      ctx,
      new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
    );
  }

  _finishAsync(
    route: RouteRuntime,
    ctx: RequestContext,
    value: unknown,
  ): Response | Promise<Response> {
    const res = value instanceof Response ? value : this._renderValue(route, ctx, value);
    if (ctx.fastClose()) {
      this._tracker.finishFast(ctx);
      return res;
    }
    return this.finalize(ctx, ctx.applyCookies(res));
  }

  beginFail(
    ctx: RequestContext,
    timeout: number,
    allow: boolean,
    err: unknown,
  ): Response | Promise<Response> {
    if (this._tracker.draining && !allow) {
      if (!ctx.deferred) this.logDispose(ctx.dispose());
      return unavailable();
    }
    const mapped = this.mapError(err, ctx);
    if (mapped instanceof Response) {
      const response = this._safeCookies(ctx, mapped);
      if (ctx.fastClose()) return response;
      if (!ctx.deferred) {
        let disposal: Promise<void> | undefined;
        try {
          disposal = ctx.dispose();
        } catch (c) {
          this._logger.error("HTTP request scope dispose failed", c, {
            event: "http.scope.disposeFailed",
          });
          return response;
        }
        if (disposal !== undefined) {
          const done = this._awaitFinishSyncDispose(disposal, ctx, response, allow);
          return timeout > 0 ? this.withTimeout(done, ctx, timeout) : done;
        }
      }
      return response;
    }
    if (!this._tracker.begin(ctx, allow)) {
      void mapped.catch(() => undefined);
      if (!ctx.deferred) this.logDispose(ctx.dispose());
      return unavailable();
    }
    const work = this._finishErrorAsync(ctx, mapped);
    return timeout > 0 ? this.withTimeout(work, ctx, timeout) : work;
  }

  finalize(ctx: RequestContext, response: Response): Response | Promise<Response> {
    const cleanup = this._completeAsync(ctx);
    return cleanup !== undefined ? this._awaitFinalize(cleanup, response) : response;
  }

  finishError(ctx: RequestContext, err: unknown): Response | Promise<Response> {
    const mapped = this.mapError(err, ctx);
    if (mapped instanceof Response) {
      const response = this._safeCookies(ctx, mapped);
      const cleanup = this._completeAsync(ctx);
      return cleanup !== undefined ? this._awaitFinalize(cleanup, response) : response;
    }
    return this._finishErrorAsync(ctx, mapped);
  }

  mapError = (error: unknown, ctx: HttpContext): Response | Promise<Response> => {
    try {
      const filter = (this._errorFilter ??= new ErrorFilter(this._logger));
      let res = filter.handleError(error, ctx);
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        res = peek(res) as Response;
      }
      if (res instanceof Response) return res;
      if (isThenableObject(res)) {
        return Promise.resolve(res).then(
          (resolved) => this._validateErrorResponse(resolved, ctx),
          (err) => this._onErrorFilterThrow(err, ctx),
        );
      }
      return this._validateErrorResponse(res, ctx);
    } catch (err) {
      return this._onErrorFilterThrow(err, ctx);
    }
  };

  _allocSettleSlot(): AsyncSettleSlot {
    const existing = this._freeSettle;
    if (existing !== undefined) {
      this._freeSettle = existing.free;
      this._freeSettleSize--;
      existing.free = undefined;
      return existing;
    }
    const tracker = this._tracker;
    const slot: AsyncSettleSlot = {
      ctx: undefined,
      route: undefined,
      free: undefined,
      onFastOk: (val: unknown): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        if (val instanceof Response && ctx._bag === undefined) {
          this._releaseSettleSlot(slot);
          ctx._closed = true;
          ctx._trackIdx = -2;
          if (tracker._count > 0 && --tracker._count === 0 && tracker._idleResolve !== undefined)
            tracker._resolveIdle();
          return val;
        }
        const route = slot.route!;
        this._releaseSettleSlot(slot);
        try {
          return this._finishAsync(route, ctx, val);
        } catch (err) {
          return this.finishError(ctx, err);
        }
      },
      onChainOk: (r: Response): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        this._releaseSettleSlot(slot);
        if (r instanceof Response) {
          if (ctx.fastClose()) {
            tracker.finishFast(ctx);
            return r;
          }
          try {
            return this.finalize(ctx, ctx.applyCookies(r));
          } catch (err) {
            return this.finishError(ctx, err);
          }
        }
        return this.finishError(
          ctx,
          new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
        );
      },
      onErr: (err: unknown): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        this._releaseSettleSlot(slot);
        return this.finishError(ctx, err);
      },
    };
    return slot;
  }

  _releaseSettleSlot(slot: AsyncSettleSlot): void {
    slot.ctx = undefined;
    slot.route = undefined;
    if (this._freeSettleSize < MAX_FREE) {
      slot.free = this._freeSettle;
      this._freeSettle = slot;
      this._freeSettleSize++;
    }
  }

  _awaitFinishSyncDispose(
    disposal: Promise<void>,
    ctx: RequestContext,
    response: Response,
    allow: boolean,
  ): Promise<Response> {
    const tracked = this._tracker.begin(ctx, allow);
    return disposal.then(
      () => {
        if (tracked) this._tracker.finish(ctx);
        return response;
      },
      (c) => {
        this._logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        if (tracked) this._tracker.finish(ctx);
        return response;
      },
    );
  }

  _awaitFinalize(cleanup: Promise<void>, response: Response): Promise<Response> {
    return cleanup.then(() => response);
  }

  async _finishErrorAsync(ctx: RequestContext, mapped: Promise<Response>): Promise<Response> {
    try {
      return this._safeCookies(ctx, await mapped);
    } finally {
      const cleanup = this._completeAsync(ctx);
      if (cleanup) await cleanup;
    }
  }

  _completeAsync(ctx: RequestContext): Promise<void> | undefined {
    if (!ctx.deferred) {
      let disposal: Promise<void> | undefined;
      try {
        disposal = ctx.dispose();
      } catch (c) {
        this._logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this._tracker.finish(ctx);
        return undefined;
      }
      if (disposal !== undefined) return this._awaitScopeDispose(disposal, ctx);
    }
    this._tracker.finish(ctx);
    return undefined;
  }

  _awaitScopeDispose(disposal: Promise<void>, ctx: RequestContext): Promise<void> {
    return disposal.then(
      () => this._tracker.finish(ctx),
      (c) => {
        this._logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this._tracker.finish(ctx);
      },
    );
  }

  readonly _onRequestTimeout = (slot: WheelSlot): void => {
    const ctx = slot.ctx as RequestContext | undefined;
    const resolve = slot.resolve;
    slot.resolve = undefined;
    if (!ctx || !resolve) return;
    const err = new HttpError(504, "Request timed out");
    ctx.abort(err);
    const mapped = this.mapError(err, ctx);
    if (mapped instanceof Response) {
      resolve(this._safeCookies(ctx, mapped));
      return;
    }
    void mapped.then((res) => {
      resolve(this._safeCookies(ctx, res));
    });
  };

  _settleTimedError(slot: WheelSlot, ctx: RequestContext, err: unknown): void {
    const res = this.finishError(ctx, err);
    if (res instanceof Promise) {
      void res.then(this._doneHandler(slot));
      return;
    }
    const resolve = slot.resolve!;
    this._tracker.cancelRequestTimeout(slot);
    resolve(res);
  }

  _finishAfterTimeout(ctx: RequestContext): void {
    if (!ctx.deferred) this.logDispose(ctx.dispose());
    this._tracker.finish(ctx);
  }

  /** Lazily binds reusable settlement handlers once per pooled `WheelSlot`. */
  _bindTimedSlotHandlers(slot: WheelSlot): void {
    slot.onFastOk = (val: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      const route = slot.route as RouteRuntime | undefined;
      if (!ctx || !route) return;
      if (slot.state === 0) {
        let finalized: Response | Promise<Response>;
        try {
          finalized = this._finishAsync(route, ctx, val);
        } catch (err) {
          this._settleTimedError(slot, ctx, err);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(this._doneHandler(slot), slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this._tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this._tracker.releaseTimedOutSlot(slot);
        // A late fast-path handler never went through _renderValue. Attach the
        // stream to the already aborted context so cancellation owns cleanup.
        if (isTrackedStream(val)) {
          try {
            this._trackStream(val, ctx, undefined);
          } catch (cause) {
            this._logger.error("Late stream cleanup failed", cause, {
              event: "http.stream.cleanupFailed",
            });
          }
        }
        this._finishAfterTimeout(ctx);
      }
    };
    slot.onChainOk = (r: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        if (!(r instanceof Response)) {
          this._settleTimedError(
            slot,
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          );
          return;
        }
        if (ctx.fastClose()) {
          const resolve = slot.resolve!;
          this._tracker.cancelRequestTimeout(slot);
          this._tracker.finish(ctx);
          resolve(r);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          finalized = this.finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          this._settleTimedError(slot, ctx, err);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(this._doneHandler(slot), slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this._tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this._tracker.releaseTimedOutSlot(slot);
        this._finishAfterTimeout(ctx);
      }
    };
    slot.onErr = (err: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        this._settleTimedError(slot, ctx, err);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this._tracker.releaseTimedOutSlot(slot);
        this._finishAfterTimeout(ctx);
      }
    };
  }

  // Ordinary successful requests never need a separate async cleanup continuation.
  _doneHandler(slot: WheelSlot): (res: Response) => void {
    return (slot.onDoneOk ??= (res: Response): void => {
      if (slot.state === 0) {
        const resolve = slot.resolve!;
        this._tracker.cancelRequestTimeout(slot);
        resolve(res);
      } else if (slot.state === 2) {
        const ctx = slot.ctx as RequestContext | undefined;
        slot.ctx = undefined;
        slot.route = undefined;
        this._tracker.releaseTimedOutSlot(slot);
        if (ctx) this._finishAfterTimeout(ctx);
      }
    });
  }

  _safeCookies(ctx: RequestContext, res: Response): Response {
    try {
      return ctx.applyCookies(res);
    } catch (cause) {
      this._logger.error("Failed to apply cookies to error response", cause, {
        event: "http.cookies.applyFailed",
        method: ctx.method,
        path: ctx.path,
      });
      return res;
    }
  }

  _validateErrorResponse(res: unknown, ctx: HttpContext): Response {
    if (res instanceof Response) return res;
    this._logger.error("HTTP error filter did not return a Response", undefined, {
      event: "http.errorFilter.invalidResponse",
      method: ctx.method,
      path: ctx.path,
    });
    return fallback500();
  }

  _onErrorFilterThrow(err: unknown, ctx: HttpContext): Response {
    this._logger.error("HTTP error filter failed", err, {
      event: "http.errorFilter.failed",
      method: ctx.method,
      path: ctx.path,
    });
    return fallback500();
  }
}
