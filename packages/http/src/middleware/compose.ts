// @sunxjs/transform-ignore
import { RequestContext, type PooledChainSlot } from "../context/request-context.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import {
  callDirect,
  callPromised,
  NEXT_TWICE,
  runUnpooled1,
  runUnpooled2,
  runUnpooled3,
  runUnpooledN,
  type MiddlewareHandler,
} from "./unpooled.ts";

const MAX_CHAIN_POOL = 2_048;

/**
 * Composes an onion middleware stack around `handler`.
 *
 * Invariants & performance design:
 * - Calling `next()` more than once in any layer always rejects with `NEXT_TWICE`.
 * - Synchronous throws at any layer convert into rejected Promises.
 * - For all middleware stack depths (`1..N`) executed on a `RequestContext`, monomorphic pooled slot
 *   runners (`Chain1Slot`..`Chain3Slot`, `ChainNSlot`) reuse pre-bound `next()` closures across requests.
 *   A slot is recycled on `release()` only if all downstream `next()` steps completed, preventing
 *   a retained stale `next()` closure from mutating a recycled request after a short-circuit.
 * - Cold unpooled fallbacks are extracted into `unpooled.ts` so JSC skips allocating dead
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
    const s0 = m0.sync === true;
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
        this.n0 = (
          s0
            ? () => {
                if (this.called) return Promise.reject(new Error(NEXT_TWICE));
                this.called = true;
                return callDirect(handler, this.ctx!);
              }
            : () => {
                if (this.called) return Promise.reject(new Error(NEXT_TWICE));
                this.called = true;
                return callPromised(handler, this.ctx!);
              }
        ) as HttpNext;
      }
      release(): void {
        const complete = this.called;
        this.ctx = undefined;
        this.called = true;
        if (complete) pushFree(this);
      }
    }

    return (ctx) => {
      if (ctx instanceof RequestContext && ctx._chainSlot === undefined) {
        const canPoolAsync = ctx._trackIdx !== -2;
        let slot = freeHead;
        if (slot !== undefined) {
          freeHead = slot.nextFree;
          slot.nextFree = undefined;
          poolSize--;
        } else if (canPoolAsync) {
          slot = new Chain1Slot();
        }
        if (slot !== undefined) {
          slot.ctx = ctx;
          slot.called = false;
          let out: Response | Promise<Response>;
          try {
            out = h0.call(m0, ctx, slot.n0);
          } catch (err) {
            slot.release();
            return Promise.reject(err);
          }
          if (out instanceof Response) {
            slot.release();
            return out;
          }
          if (canPoolAsync) {
            ctx._chainSlot = slot;
            return out;
          }
          return out.finally(() => slot!.release());
        }
      }
      return runUnpooled1(m0, h0, s0, handler, ctx);
    };
  }
  if (len === 2) {
    const m0 = mw[0]!,
      m1 = mw[1]!;
    const h0 = m0.handle,
      h1 = m1.handle;
    const s0 = m0.sync === true,
      s1 = m1.sync === true;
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
        this.n1 = (
          s1
            ? () => {
                if (this.mask & 2) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 2;
                return callDirect(handler, this.ctx!);
              }
            : () => {
                if (this.mask & 2) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 2;
                return callPromised(handler, this.ctx!);
              }
        ) as HttpNext;
        this.n0 = (
          s0
            ? () => {
                if (this.mask & 1) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 1;
                try {
                  return h1.call(m1, this.ctx!, this.n1);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
            : () => {
                if (this.mask & 1) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 1;
                try {
                  const v = h1.call(m1, this.ctx!, this.n1);
                  return v instanceof Promise ? v : Promise.resolve(v);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
        ) as HttpNext;
      }
      release(): void {
        const complete = this.mask === 3;
        this.ctx = undefined;
        this.mask = 3;
        if (complete) pushFree(this);
      }
    }

    return (ctx) => {
      if (ctx instanceof RequestContext && ctx._chainSlot === undefined) {
        const canPoolAsync = ctx._trackIdx !== -2;
        let slot = freeHead;
        if (slot !== undefined) {
          freeHead = slot.nextFree;
          slot.nextFree = undefined;
          poolSize--;
        } else if (canPoolAsync) {
          slot = new Chain2Slot();
        }
        if (slot !== undefined) {
          slot.ctx = ctx;
          slot.mask = 0;
          let out: Response | Promise<Response>;
          try {
            out = h0.call(m0, ctx, slot.n0);
          } catch (err) {
            slot.release();
            return Promise.reject(err);
          }
          if (out instanceof Response) {
            slot.release();
            return out;
          }
          if (canPoolAsync) {
            ctx._chainSlot = slot;
            return out;
          }
          return out.finally(() => slot!.release());
        }
      }
      return runUnpooled2(m0, m1, h0, h1, s0, s1, handler, ctx);
    };
  }
  if (len === 3) {
    const m0 = mw[0]!,
      m1 = mw[1]!,
      m2 = mw[2]!;
    const h0 = m0.handle,
      h1 = m1.handle,
      h2 = m2.handle;
    const s0 = m0.sync === true,
      s1 = m1.sync === true,
      s2 = m2.sync === true;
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
        this.n2 = (
          s2
            ? () => {
                if (this.mask & 4) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 4;
                return callDirect(handler, this.ctx!);
              }
            : () => {
                if (this.mask & 4) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 4;
                return callPromised(handler, this.ctx!);
              }
        ) as HttpNext;
        this.n1 = (
          s1
            ? () => {
                if (this.mask & 2) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 2;
                try {
                  return h2.call(m2, this.ctx!, this.n2);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
            : () => {
                if (this.mask & 2) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 2;
                try {
                  const v = h2.call(m2, this.ctx!, this.n2);
                  return v instanceof Promise ? v : Promise.resolve(v);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
        ) as HttpNext;
        this.n0 = (
          s0
            ? () => {
                if (this.mask & 1) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 1;
                try {
                  return h1.call(m1, this.ctx!, this.n1);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
            : () => {
                if (this.mask & 1) return Promise.reject(new Error(NEXT_TWICE));
                this.mask |= 1;
                try {
                  const v = h1.call(m1, this.ctx!, this.n1);
                  return v instanceof Promise ? v : Promise.resolve(v);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
        ) as HttpNext;
      }
      release(): void {
        const complete = this.mask === 7;
        this.ctx = undefined;
        this.mask = 7;
        if (complete) pushFree(this);
      }
    }

    return (ctx) => {
      if (ctx instanceof RequestContext && ctx._chainSlot === undefined) {
        const canPoolAsync = ctx._trackIdx !== -2;
        let slot = freeHead;
        if (slot !== undefined) {
          freeHead = slot.nextFree;
          slot.nextFree = undefined;
          poolSize--;
        } else if (canPoolAsync) {
          slot = new Chain3Slot();
        }
        if (slot !== undefined) {
          slot.ctx = ctx;
          slot.mask = 0;
          let out: Response | Promise<Response>;
          try {
            out = h0.call(m0, ctx, slot.n0);
          } catch (err) {
            slot.release();
            return Promise.reject(err);
          }
          if (out instanceof Response) {
            slot.release();
            return out;
          }
          if (canPoolAsync) {
            ctx._chainSlot = slot;
            return out;
          }
          return out.finally(() => slot!.release());
        }
      }
      return runUnpooled3(m0, m1, m2, h0, h1, h2, s0, s1, s2, handler, ctx);
    };
  }
  const syncFlags = mw.map((m) => m.sync === true);
  const m0 = mw[0]!;
  const h0 = m0.handle;
  let freeHead: ChainNSlot | undefined;
  let poolSize = 0;

  const pushFree = (slot: ChainNSlot): void => {
    if (poolSize < MAX_CHAIN_POOL) {
      slot.nextFree = freeHead;
      freeHead = slot;
      poolSize++;
    }
  };

  class ChainNSlot implements PooledChainSlot {
    ctx: HttpContext | undefined = undefined;
    index = 0;
    nextFree: ChainNSlot | undefined = undefined;
    readonly n0: HttpNext;

    constructor() {
      const lastSync = syncFlags[len - 1]!;
      let nextStep: HttpNext = (
        lastSync
          ? () => {
              if (this.index >= len) return Promise.reject(new Error(NEXT_TWICE));
              this.index = len;
              return callDirect(handler, this.ctx!);
            }
          : () => {
              if (this.index >= len) return Promise.reject(new Error(NEXT_TWICE));
              this.index = len;
              return callPromised(handler, this.ctx!);
            }
      ) as HttpNext;

      for (let i = len - 2; i >= 0; i--) {
        const stepIdx = i + 1;
        const mi = mw[stepIdx]!;
        const hi = mi.handle;
        const downstream = nextStep;
        const isSync = syncFlags[i]!;
        nextStep = (
          isSync
            ? () => {
                if (this.index >= stepIdx) return Promise.reject(new Error(NEXT_TWICE));
                this.index = stepIdx;
                try {
                  return hi.call(mi, this.ctx!, downstream);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
            : () => {
                if (this.index >= stepIdx) return Promise.reject(new Error(NEXT_TWICE));
                this.index = stepIdx;
                try {
                  const v = hi.call(mi, this.ctx!, downstream);
                  return v instanceof Promise ? v : Promise.resolve(v);
                } catch (err) {
                  return Promise.reject(err);
                }
              }
        ) as HttpNext;
      }
      this.n0 = nextStep;
    }

    release(): void {
      const complete = this.index === len;
      this.ctx = undefined;
      this.index = len;
      if (complete) pushFree(this);
    }
  }

  return (ctx) => {
    if (ctx instanceof RequestContext && ctx._chainSlot === undefined) {
      const canPoolAsync = ctx._trackIdx !== -2;
      let slot = freeHead;
      if (slot !== undefined) {
        freeHead = slot.nextFree;
        slot.nextFree = undefined;
        poolSize--;
      } else if (canPoolAsync) {
        slot = new ChainNSlot();
      }
      if (slot !== undefined) {
        slot.ctx = ctx;
        slot.index = 0;
        let out: Response | Promise<Response>;
        try {
          out = h0.call(m0, ctx, slot.n0);
        } catch (err) {
          slot.release();
          return Promise.reject(err);
        }
        if (out instanceof Response) {
          slot.release();
          return out;
        }
        if (canPoolAsync) {
          ctx._chainSlot = slot;
          return out;
        }
        return out.finally(() => slot!.release());
      }
    }
    return runUnpooledN(mw, syncFlags, len, handler, ctx);
  };
}
