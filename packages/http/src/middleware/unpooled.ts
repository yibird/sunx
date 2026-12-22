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

/** Standalone and nested chains do not own a tracker slot. */
export function runUnpooled(
  mw: readonly HttpMiddleware[],
  syncFlags: readonly boolean[],
  handler: MiddlewareHandler,
  ctx: HttpContext,
): Response | Promise<Response> {
  let index = -1;
  const dispatch = (i: number): Response | Promise<Response> => {
    if (i <= index) return Promise.reject(new Error(NEXT_TWICE));
    index = i;
    if (i === mw.length) return handler(ctx);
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
