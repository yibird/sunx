// @sunxjs/transform-ignore
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";

export type MiddlewareHandler = (ctx: HttpContext) => Response | Promise<Response>;

export const NEXT_TWICE = "next() called multiple times.";

/** Shared placeholder passed to middleware statically verified to ignore its `next` argument. */
export const IGNORE_NEXT: HttpNext = () => Promise.reject(new Error(NEXT_TWICE));

/**
 * Conservative static check: returns `true` only when the middleware's source has a simple
 * parameter list, no `arguments`/`eval`/`with`/unicode-escape access, and never references its
 * `next` parameter (or has none). Used to skip slot/closure-chain setup for short-circuit
 * middleware while preserving identical behavior.
 */
export function canIgnoreNext(handle: Function): boolean {
  const src = Function.prototype.toString.call(handle);
  if (src.includes("[native code]")) return false;
  const open = src.indexOf("(");
  if (open === -1) return false;
  const prefix = src.slice(0, open);
  if (!/^(?:async\s+)?(?:function\s+)?(?:[\w$]+\s*)?$/.test(prefix)) return false;
  const close = src.indexOf(")", open + 1);
  if (close === -1) return false;
  const rawParams = src.slice(open + 1, close).trim();
  if (rawParams !== "") {
    if (!/^[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)?,?$/.test(rawParams)) return false;
  }
  const names =
    rawParams === ""
      ? []
      : rawParams
          .replace(/,$/, "")
          .split(",")
          .map((s) => s.trim());
  const nextName = names[1];
  const body = src.slice(close + 1);
  if (/\\u/.test(body)) return false;
  if (/\b(?:arguments|eval|with)\b/.test(body)) return false;
  if (nextName === undefined) return true;
  const escaped = nextName.replace(/\$/g, "\\$");
  return !new RegExp(`(^|[^A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(body);
}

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
