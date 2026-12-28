// @sunxjs/transform-ignore
import { RequestContext, type PooledChainSlot } from "../context/request-context.ts";
import type {
  HttpContext,
  RegisteredMiddleware as HttpMiddleware,
  HttpSyncNext,
} from "../types.ts";
import {
  DEFAULT_ROUTE_POOL_MAX,
  trimFreelist,
  type PoolRegistry,
} from "../server/pool-registry.ts";
import {
  canIgnoreNext,
  compiledHandle,
  IGNORE_NEXT,
  NEXT_TWICE,
  runUnpooled,
  type MiddlewareHandler,
} from "./unpooled.ts";

const AsyncFunction = (async () => {}).constructor;

export interface ComposePoolOptions {
  readonly maxSize: number;
  readonly registry?: PoolRegistry;
}

interface ChainPool {
  head: ChainSlot | undefined;
  size: number;
  readonly maxSize: number;
}

type MakeStep = (slot: ChainSlot, downstream: HttpSyncNext) => HttpSyncNext;

// Capture route metadata once. Per-concurrency continuations retain only their slot and successor.
function compileStep(
  current: HttpMiddleware,
  handle: ReturnType<typeof compiledHandle>,
  direct: boolean,
  index: number,
): MakeStep {
  // Per ECMAScript §27.7.5.1, genuine AsyncFunctions never throw synchronously and always return a Promise.
  if (handle.constructor === AsyncFunction) {
    return (slot, downstream) => () => {
      if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
      slot.index = index;
      return handle.call(current, slot.ctx!, downstream) as Promise<Response>;
    };
  }
  return (slot, downstream) => () => {
    if (slot.index >= index) return Promise.reject(new Error(NEXT_TWICE));
    slot.index = index;
    try {
      const out = handle.call(current, slot.ctx!, downstream);
      return direct || out instanceof Promise ? out : Promise.resolve(out);
    } catch (err) {
      return Promise.reject(err);
    }
  };
}

/** One shared prototype for all routes. Each pool and its pre-bound next functions stay route-local. */
class ChainSlot implements PooledChainSlot {
  ctx: HttpContext | undefined;
  free: ChainSlot | undefined;
  index = 0;
  readonly next: HttpSyncNext;
  readonly length: number;
  readonly pool: ChainPool;

  constructor(
    pool: ChainPool,
    steps: readonly MakeStep[],
    handler: MiddlewareHandler,
    terminalDirect: boolean,
  ) {
    this.pool = pool;
    this.length = steps.length + 1;
    let step = terminalDirect
      ? () => {
          if (this.index >= this.length) return Promise.reject(new Error(NEXT_TWICE));
          this.index = this.length;
          try {
            return handler(this.ctx!);
          } catch (err) {
            return Promise.reject(err);
          }
        }
      : () => {
          if (this.index >= this.length) return Promise.reject(new Error(NEXT_TWICE));
          this.index = this.length;
          try {
            const v = handler(this.ctx!);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        };
    for (let i = steps.length - 1; i >= 0; i--) step = steps[i]!(this, step);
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
    if (pool.size < pool.maxSize) {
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
  poolOpts?: ComposePoolOptions,
): MiddlewareHandler {
  if (mw.length === 0) return handler;
  const first = mw[0]!;
  const handles = mw.map(compiledHandle);
  const handle = handles[0]!;
  if (canIgnoreNext(handle)) {
    if (handle.constructor === AsyncFunction) {
      return (ctx) => handle.call(first, ctx, IGNORE_NEXT) as Response | Promise<Response>;
    }
    return (ctx) => {
      try {
        return handle.call(first, ctx, IGNORE_NEXT) as Response | Promise<Response>;
      } catch (err) {
        return Promise.reject(err);
      }
    };
  }
  const sync = mw.map((m) => m.sync === true);
  const steps: MakeStep[] = [];
  for (let i = 1; i < mw.length; i++) {
    steps.push(compileStep(mw[i]!, handles[i]!, sync[i - 1]!, i));
  }
  const terminalDirect = sync[mw.length - 1] === true;
  const maxSize = poolOpts?.maxSize ?? DEFAULT_ROUTE_POOL_MAX;
  const pool: ChainPool = { head: undefined, size: 0, maxSize };
  poolOpts?.registry?.register((keep) => {
    const trimmed = trimFreelist(pool.head, keep);
    pool.head = trimmed.head;
    pool.size = trimmed.size;
  });

  if (handle.constructor === AsyncFunction) {
    return (ctx) => {
      if (
        !(ctx instanceof RequestContext) ||
        ctx._trackIdx === -2 ||
        ctx._chainSlot !== undefined
      ) {
        return runUnpooled(mw, sync, handler, ctx);
      }
      let slot = pool.head;
      if (slot !== undefined) {
        pool.head = slot.free;
        slot.free = undefined;
        pool.size--;
      } else {
        slot = new ChainSlot(pool, steps, handler, terminalDirect);
      }
      slot.ctx = ctx;
      slot.index = 0;
      ctx._chainSlot = slot;
      return handle.call(first, ctx, slot.next) as Promise<Response>;
    };
  }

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
      slot = new ChainSlot(pool, steps, handler, terminalDirect);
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
