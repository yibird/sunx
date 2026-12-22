// @sunxjs/transform-ignore
import { peek } from "bun";
import type { Logger } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import type { RequestContext } from "../context/index.ts";
import { ErrorFilter, fallback500, HttpError, unavailable } from "../errors/index.ts";
import { normalizeResult } from "../routing/response.ts";
import { SseStream } from "../sse/stream.ts";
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
  readonly #logger: Logger;
  readonly #tracker: RequestTracker<RequestContext>;
  readonly #trackSse: (
    stream: SseStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ) => Response;
  #errorFilter: ErrorFilter | undefined;
  #freeSettle: AsyncSettleSlot | undefined = undefined;
  #freeSettleSize = 0;

  constructor(
    logger: Logger,
    tracker: RequestTracker<RequestContext>,
    trackSse: (
      stream: SseStream,
      ctx: RequestContext,
      headers: Bun.HeadersInit | undefined,
    ) => Response,
  ) {
    this.#logger = logger;
    this.#tracker = tracker;
    this.#trackSse = trackSse;
  }

  get errorFilter(): ErrorFilter | undefined {
    return this.#errorFilter;
  }

  setErrorFilter(filter: ErrorFilter): void {
    this.#errorFilter = filter;
  }

  logDispose = (p: Promise<void> | undefined): void => {
    if (p) {
      void p.catch((c) =>
        this.#logger.error("HTTP request scope dispose failed", c, {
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
    if (!this.#tracker.begin(ctx, allow)) {
      void Promise.resolve(res).catch(() => undefined);
      if (!ctx.deferred) this.logDispose(ctx.dispose());
      return unavailable();
    }
    const p = res instanceof Promise ? res : Promise.resolve(res);
    return route.timeoutMs > 0
      ? this.fastWithTimeout(p, route, ctx, route.timeoutMs)
      : this.fast(p, route, ctx);
  }

  /** Uses pooled `.then()` callbacks to avoid per-request async frames and closures. */
  fast(res: Promise<unknown>, route: RouteRuntime, ctx: RequestContext): Promise<Response> {
    const slot = this.#allocSettleSlot();
    slot.ctx = ctx;
    slot.route = route;
    return res.then(slot.onFastOk, slot.onErr);
  }

  chain(res: Promise<Response>, ctx: RequestContext): Promise<Response> {
    const slot = this.#allocSettleSlot();
    slot.ctx = ctx;
    return res.then(slot.onChainOk, slot.onErr);
  }

  fastWithTimeout(
    res: Promise<unknown>,
    route: RouteRuntime,
    ctx: RequestContext,
    timeoutMs: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    slot.route = route;
    if (slot.onFastOk === undefined) this.#bindTimedSlotHandlers(slot);
    void res.then(slot.onFastOk!, slot.onErr!);
    return promise;
  }

  chainWithTimeout(
    res: Promise<Response>,
    ctx: RequestContext,
    timeoutMs: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    if (slot.onChainOk === undefined) this.#bindTimedSlotHandlers(slot);
    void res.then(slot.onChainOk!, slot.onErr!);
    return promise;
  }

  withTimeout(work: Promise<Response>, ctx: RequestContext, timeoutMs: number): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    if (slot.onDoneOk === undefined) this.#bindTimedSlotHandlers(slot);
    void work.then(slot.onDoneOk!, slot.onErr!);
    return promise;
  }

  finishSync(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
    allow: boolean,
  ): Response | Promise<Response> {
    try {
      const out =
        res instanceof SseStream ? this.#trackSse(res, ctx, route.preparedHeaders?.raw) : res;
      const response = ctx.applyCookies(
        normalizeResult(
          out as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        ),
      );
      if (ctx.deferred) return response;
      const disposal = ctx.dispose();
      if (!disposal) return response;
      return this.#awaitFinishSyncDispose(disposal, ctx, response, allow);
    } catch (err) {
      return this.beginFail(ctx, route.timeoutMs, allow, err);
    }
  }

  beginFail(
    ctx: RequestContext,
    timeoutMs: number,
    allow: boolean,
    err: unknown,
  ): Response | Promise<Response> {
    if (this.#tracker.draining && !allow) {
      if (!ctx.deferred) this.logDispose(ctx.dispose());
      return unavailable();
    }
    const mapped = this.mapError(err, ctx);
    if (mapped instanceof Response) {
      const response = this.#safeCookies(ctx, mapped);
      if (ctx.fastClose()) return response;
      if (!ctx.deferred) {
        let disposal: Promise<void> | undefined;
        try {
          disposal = ctx.dispose();
        } catch (c) {
          this.#logger.error("HTTP request scope dispose failed", c, {
            event: "http.scope.disposeFailed",
          });
          return response;
        }
        if (disposal !== undefined) {
          const done = this.#awaitFinishSyncDispose(disposal, ctx, response, allow);
          return timeoutMs > 0 ? this.withTimeout(done, ctx, timeoutMs) : done;
        }
      }
      return response;
    }
    if (!this.#tracker.begin(ctx, allow)) {
      void mapped.catch(() => undefined);
      if (!ctx.deferred) this.logDispose(ctx.dispose());
      return unavailable();
    }
    const work = this.#finishErrorAsync(ctx, mapped);
    return timeoutMs > 0 ? this.withTimeout(work, ctx, timeoutMs) : work;
  }

  finalize(ctx: RequestContext, response: Response): Response | Promise<Response> {
    const cleanup = this.#completeAsync(ctx);
    return cleanup !== undefined ? this.#awaitFinalize(cleanup, response) : response;
  }

  finishError(ctx: RequestContext, err: unknown): Response | Promise<Response> {
    const mapped = this.mapError(err, ctx);
    if (mapped instanceof Response) {
      const response = this.#safeCookies(ctx, mapped);
      const cleanup = this.#completeAsync(ctx);
      return cleanup !== undefined ? this.#awaitFinalize(cleanup, response) : response;
    }
    return this.#finishErrorAsync(ctx, mapped);
  }

  mapError = (error: unknown, ctx: HttpContext): Response | Promise<Response> => {
    try {
      const filter = (this.#errorFilter ??= new ErrorFilter(this.#logger));
      let res = filter.handleError(error, ctx);
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        res = peek(res) as Response;
      }
      if (res instanceof Response) return res;
      if (isThenableObject(res)) {
        return Promise.resolve(res).then(
          (resolved) => this.#validateErrorResponse(resolved, ctx),
          (err) => this.#onErrorFilterThrow(err, ctx),
        );
      }
      return this.#validateErrorResponse(res, ctx);
    } catch (err) {
      return this.#onErrorFilterThrow(err, ctx);
    }
  };

  #allocSettleSlot(): AsyncSettleSlot {
    const existing = this.#freeSettle;
    if (existing !== undefined) {
      this.#freeSettle = existing.free;
      this.#freeSettleSize--;
      existing.free = undefined;
      return existing;
    }
    const slot: AsyncSettleSlot = {
      ctx: undefined,
      route: undefined,
      free: undefined,
      onFastOk: (val: unknown): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        const route = slot.route!;
        this.#releaseSettleSlot(slot);
        if (val instanceof Response && ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return val;
        }
        try {
          const out =
            val instanceof SseStream ? this.#trackSse(val, ctx, route.preparedHeaders?.raw) : val;
          return this.finalize(
            ctx,
            ctx.applyCookies(
              normalizeResult(
                out as never,
                route.preparedHeaders,
                route.status,
                route.defaultStatus,
                route.syncResponseSerializer,
              ),
            ),
          );
        } catch (err) {
          return this.finishError(ctx, err);
        }
      },
      onChainOk: (r: Response): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        this.#releaseSettleSlot(slot);
        if (!(r instanceof Response)) {
          return this.finishError(
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          );
        }
        if (ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return r;
        }
        try {
          return this.finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          return this.finishError(ctx, err);
        }
      },
      onErr: (err: unknown): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        this.#releaseSettleSlot(slot);
        return this.finishError(ctx, err);
      },
    };
    return slot;
  }

  #releaseSettleSlot(slot: AsyncSettleSlot): void {
    slot.ctx = undefined;
    slot.route = undefined;
    if (this.#freeSettleSize < MAX_FREE) {
      slot.free = this.#freeSettle;
      this.#freeSettle = slot;
      this.#freeSettleSize++;
    }
  }

  #awaitFinishSyncDispose(
    disposal: Promise<void>,
    ctx: RequestContext,
    response: Response,
    allow: boolean,
  ): Promise<Response> {
    const tracked = this.#tracker.begin(ctx, allow);
    return disposal.then(
      () => {
        if (tracked) this.#tracker.finish(ctx);
        return response;
      },
      (c) => {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        if (tracked) this.#tracker.finish(ctx);
        return response;
      },
    );
  }

  #awaitFinalize(cleanup: Promise<void>, response: Response): Promise<Response> {
    return cleanup.then(() => response);
  }

  async #finishErrorAsync(ctx: RequestContext, mapped: Promise<Response>): Promise<Response> {
    try {
      return this.#safeCookies(ctx, await mapped);
    } finally {
      const cleanup = this.#completeAsync(ctx);
      if (cleanup) await cleanup;
    }
  }

  #completeAsync(ctx: RequestContext): Promise<void> | undefined {
    if (!ctx.deferred) {
      let disposal: Promise<void> | undefined;
      try {
        disposal = ctx.dispose();
      } catch (c) {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
        return undefined;
      }
      if (disposal !== undefined) return this.#awaitScopeDispose(disposal, ctx);
    }
    this.#tracker.finish(ctx);
    return undefined;
  }

  #awaitScopeDispose(disposal: Promise<void>, ctx: RequestContext): Promise<void> {
    return disposal.then(
      () => this.#tracker.finish(ctx),
      (c) => {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
      },
    );
  }

  readonly #onRequestTimeout = (slot: WheelSlot): void => {
    const ctx = slot.ctx as RequestContext | undefined;
    const resolve = slot.resolve;
    slot.resolve = undefined;
    if (!ctx || !resolve) return;
    const err = new HttpError(504, "Request timed out");
    ctx.abort(err);
    const mapped = this.mapError(err, ctx);
    if (mapped instanceof Response) {
      resolve(this.#safeCookies(ctx, mapped));
      return;
    }
    void mapped.then((res) => {
      resolve(this.#safeCookies(ctx, res));
    });
  };

  #settleTimedError(slot: WheelSlot, ctx: RequestContext, err: unknown): void {
    const res = this.finishError(ctx, err);
    if (res instanceof Promise) {
      void res.then(slot.onDoneOk!);
      return;
    }
    const resolve = slot.resolve!;
    this.#tracker.cancelRequestTimeout(slot);
    resolve(res);
  }

  #finishAfterTimeout(ctx: RequestContext): void {
    if (!ctx.deferred) this.logDispose(ctx.dispose());
    this.#tracker.finish(ctx);
  }

  /** Lazily binds reusable settlement handlers once per pooled `WheelSlot`. */
  #bindTimedSlotHandlers(slot: WheelSlot): void {
    slot.onFastOk = (val: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      const route = slot.route as RouteRuntime | undefined;
      if (!ctx || !route) return;
      if (slot.state === 0) {
        if (val instanceof Response && ctx.fastClose()) {
          const resolve = slot.resolve!;
          this.#tracker.cancelRequestTimeout(slot);
          this.#tracker.finish(ctx);
          resolve(val);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          const out =
            val instanceof SseStream ? this.#trackSse(val, ctx, route.preparedHeaders?.raw) : val;
          finalized = this.finalize(
            ctx,
            ctx.applyCookies(
              normalizeResult(
                out as never,
                route.preparedHeaders,
                route.status,
                route.defaultStatus,
                route.syncResponseSerializer,
              ),
            ),
          );
        } catch (err) {
          this.#settleTimedError(slot, ctx, err);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(slot.onDoneOk!, slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
    slot.onChainOk = (r: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        if (!(r instanceof Response)) {
          this.#settleTimedError(
            slot,
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          );
          return;
        }
        if (ctx.fastClose()) {
          const resolve = slot.resolve!;
          this.#tracker.cancelRequestTimeout(slot);
          this.#tracker.finish(ctx);
          resolve(r);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          finalized = this.finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          this.#settleTimedError(slot, ctx, err);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(slot.onDoneOk!, slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
    slot.onDoneOk = (res: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (slot.state === 0) {
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(res);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        if (ctx) this.#finishAfterTimeout(ctx);
      }
    };
    slot.onErr = (err: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        this.#settleTimedError(slot, ctx, err);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
  }

  #safeCookies(ctx: RequestContext, res: Response): Response {
    try {
      return ctx.applyCookies(res);
    } catch (cause) {
      this.#logger.error("Failed to apply cookies to error response", cause, {
        event: "http.cookies.applyFailed",
        method: ctx.method,
        path: ctx.path,
      });
      return res;
    }
  }

  #validateErrorResponse(res: unknown, ctx: HttpContext): Response {
    if (res instanceof Response) return res;
    this.#logger.error("HTTP error filter did not return a Response", undefined, {
      event: "http.errorFilter.invalidResponse",
      method: ctx.method,
      path: ctx.path,
    });
    return fallback500();
  }

  #onErrorFilterThrow(err: unknown, ctx: HttpContext): Response {
    this.#logger.error("HTTP error filter failed", err, {
      event: "http.errorFilter.failed",
      method: ctx.method,
      path: ctx.path,
    });
    return fallback500();
  }
}
