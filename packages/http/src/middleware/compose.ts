import type { HttpContext, HttpMiddleware } from "../types.ts";

/** 中间件折叠后的统一请求执行函数签名。 */
export type MiddlewareHandler = (ctx: HttpContext) => Response | Promise<Response>;

/**
 * 启动期将中间件链与路由处理器组合为单个执行函数。
 * 预先绑定每层的下游函数；将同步抛错统一转为 Promise 拒绝，
 * 并阻止同一层中间件多次调用 `next()`。
 */
export function composeMiddleware(
  middleware: readonly HttpMiddleware[],
  handler: MiddlewareHandler,
): MiddlewareHandler {
  return middleware.reduceRight<MiddlewareHandler>(
    (downstream, current) => (ctx) => {
      let called = false;
      try {
        return current.handle(ctx, () => {
          if (called) return Promise.reject(new Error("next() called multiple times."));
          called = true;
          try {
            return Promise.resolve(downstream(ctx));
          } catch (error) {
            return Promise.reject(error);
          }
        });
      } catch (error) {
        return Promise.reject(error);
      }
    },
    handler,
  );
}
