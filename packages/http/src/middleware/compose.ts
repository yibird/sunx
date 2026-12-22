// @sunxjs/transform-ignore
import { RequestContext, type PooledChainSlot } from "../context/request-context.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import {
  callDirect,
  callPromised,
  NEXT_TWICE,
  runUnpooled,
  type MiddlewareHandler,
} from "./unpooled.ts";

const MAX_CHAIN_POOL = 2_048;

interface ChainPool {
  head: ChainSlot | undefined;
  size: number;
}

/** One shared prototype for all routes. Each pool and its pre-bound next functions stay route-local. */
class ChainSlot implements PooledChainSlot {
  ctx: HttpContext | undefined;
  free: ChainSlot | undefined;
  index = 0;
  readonly next: HttpNext;
  readonly length: number;
  readonly pool: ChainPool;

  constructor(
    pool: ChainPool,
    mw: readonly HttpMiddleware[],
    handles: readonly HttpMiddleware["handle"][],
    sync: readonly boolean[],
    handler: MiddlewareHandler,
  ) {
    this.pool = pool;
    const length = mw.length;
    this.length = length;
    const terminal = sync[length - 1] ? callDirect : callPromised;
    let step = (() => {
      if (this.index >= length) return Promise.reject(new Error(NEXT_TWICE));
      this.index = length;
      return terminal(handler, this.ctx!);
    }) as HttpNext;

    // Only build continuations when concurrency grows. Each step advances exactly one layer.
    for (let i = length - 1; i > 0; i--) {
      const current = mw[i]!;
      const handle = handles[i]!;
      const downstream = step;
      const direct = sync[i - 1];
      step = (() => {
        if (this.index >= i) return Promise.reject(new Error(NEXT_TWICE));
        this.index = i;
        try {
          const out = handle.call(current, this.ctx!, downstream);
          return direct || out instanceof Promise ? out : Promise.resolve(out);
        } catch (err) {
          return Promise.reject(err);
        }
      }) as HttpNext;
    }
    this.next = step;
  }

  release(): void {
    if (this.ctx === undefined) return;
    this.ctx = undefined;
    // A short circuit may have retained an unused next. Invalidate it and discard this slot.
    if (this.index !== this.length) {
      this.index = this.length;
      return;
    }
    const pool = this.pool;
    if (pool.size < MAX_CHAIN_POOL) {
      this.free = pool.head;
      pool.head = this;
      pool.size++;
    }
  }
}

/** Compile a middleware stack. The tracker owns asynchronous slots until request settlement. */
export function composeMiddleware(
  mw: readonly HttpMiddleware[],
  handler: MiddlewareHandler,
): MiddlewareHandler {
  if (mw.length === 0) return handler;
  const first = mw[0]!;
  const handles = mw.map((m) => m.handle);
  const handle = handles[0]!;
  const sync = mw.map((m) => m.sync === true);
  const pool: ChainPool = { head: undefined, size: 0 };

  return (ctx) => {
    if (!(ctx instanceof RequestContext) || ctx._trackIdx === -2 || ctx._chainSlot !== undefined) {
      return runUnpooled(mw, sync, handler, ctx);
    }
    let slot = pool.head;
    if (slot !== undefined) {
      pool.head = slot.free;
      slot.free = undefined;
      pool.size--;
    } else {
      slot = new ChainSlot(pool, mw, handles, sync, handler);
    }
    slot.ctx = ctx;
    slot.index = 0;
    try {
      const out = handle.call(first, ctx, slot.next);
      if (out instanceof Response) slot.release();
      else ctx._chainSlot = slot;
      return out;
    } catch (err) {
      slot.release();
      return Promise.reject(err);
    }
  };
}
