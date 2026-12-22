// @sunxjs/transform-ignore
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";

export type MiddlewareHandler = (ctx: HttpContext) => Response | Promise<Response>;

export const NEXT_TWICE = "next() called multiple times.";

export function callPromised(fn: MiddlewareHandler, ctx: HttpContext): Promise<Response> {
  try {
    const v = fn(ctx);
    return v instanceof Promise ? v : Promise.resolve(v);
  } catch (err) {
    return Promise.reject(err);
  }
}

export function callDirect(fn: MiddlewareHandler, ctx: HttpContext): Response | Promise<Response> {
  try {
    return fn(ctx);
  } catch (err) {
    return Promise.reject(err);
  }
}

/** Cold unpooled fallbacks for standalone tests or contexts outside `RequestTracker`. */
export function runUnpooled1(
  m0: HttpMiddleware,
  h0: HttpMiddleware["handle"],
  s0: boolean,
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let called = false;
  try {
    return h0.call(
      m0,
      ctx,
      (s0
        ? () => {
            if (called) return Promise.reject(new Error(NEXT_TWICE));
            called = true;
            return callDirect(handler, ctx);
          }
        : () => {
            if (called) return Promise.reject(new Error(NEXT_TWICE));
            called = true;
            return callPromised(handler, ctx);
          }) as HttpNext,
    );
  } catch (err) {
    return Promise.reject(err);
  }
}

export function runUnpooled2(
  m0: HttpMiddleware,
  m1: HttpMiddleware,
  h0: HttpMiddleware["handle"],
  h1: HttpMiddleware["handle"],
  s0: boolean,
  s1: boolean,
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let mask = 0;
  const n1 = (
    s1
      ? () => {
          if (mask & 2) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 2;
          return callDirect(handler, ctx);
        }
      : () => {
          if (mask & 2) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 2;
          return callPromised(handler, ctx);
        }
  ) as HttpNext;
  const n0 = (
    s0
      ? () => {
          if (mask & 1) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 1;
          try {
            return h1.call(m1, ctx, n1);
          } catch (err) {
            return Promise.reject(err);
          }
        }
      : () => {
          if (mask & 1) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 1;
          try {
            const v = h1.call(m1, ctx, n1);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        }
  ) as HttpNext;
  try {
    return h0.call(m0, ctx, n0);
  } catch (err) {
    return Promise.reject(err);
  }
}

export function runUnpooled3(
  m0: HttpMiddleware,
  m1: HttpMiddleware,
  m2: HttpMiddleware,
  h0: HttpMiddleware["handle"],
  h1: HttpMiddleware["handle"],
  h2: HttpMiddleware["handle"],
  s0: boolean,
  s1: boolean,
  s2: boolean,
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let mask = 0;
  const n2 = (
    s2
      ? () => {
          if (mask & 4) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 4;
          return callDirect(handler, ctx);
        }
      : () => {
          if (mask & 4) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 4;
          return callPromised(handler, ctx);
        }
  ) as HttpNext;
  const n1 = (
    s1
      ? () => {
          if (mask & 2) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 2;
          try {
            return h2.call(m2, ctx, n2);
          } catch (err) {
            return Promise.reject(err);
          }
        }
      : () => {
          if (mask & 2) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 2;
          try {
            const v = h2.call(m2, ctx, n2);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        }
  ) as HttpNext;
  const n0 = (
    s0
      ? () => {
          if (mask & 1) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 1;
          try {
            return h1.call(m1, ctx, n1);
          } catch (err) {
            return Promise.reject(err);
          }
        }
      : () => {
          if (mask & 1) return Promise.reject(new Error(NEXT_TWICE));
          mask |= 1;
          try {
            const v = h1.call(m1, ctx, n1);
            return v instanceof Promise ? v : Promise.resolve(v);
          } catch (err) {
            return Promise.reject(err);
          }
        }
  ) as HttpNext;
  try {
    return h0.call(m0, ctx, n0);
  } catch (err) {
    return Promise.reject(err);
  }
}

export function runUnpooledN(
  mw: readonly HttpMiddleware[],
  syncFlags: readonly boolean[],
  len: number,
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let index = -1;
  const dispatch = (i: number): Response | Promise<Response> => {
    if (i <= index) return Promise.reject(new Error(NEXT_TWICE));
    index = i;
    if (i === len) return handler(ctx);
    const isSync = syncFlags[i]!;
    return mw[i]!.handle(
      ctx,
      (isSync
        ? () => {
            try {
              return dispatch(i + 1);
            } catch (err) {
              return Promise.reject(err);
            }
          }
        : () => {
            try {
              const v = dispatch(i + 1);
              return v instanceof Promise ? v : Promise.resolve(v);
            } catch (err) {
              return Promise.reject(err);
            }
          }) as HttpNext,
    );
  };
  try {
    return dispatch(0);
  } catch (err) {
    return Promise.reject(err);
  }
}
