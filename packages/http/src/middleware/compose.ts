import type { HttpContext, HttpMiddleware } from "../types.ts";

/** 中间件折叠后的统一请求执行函数签名。 */
export type MiddlewareHandler = (ctx: HttpContext) => Promise<Response>;

/**
 * 启动期将中间件链与路由处理器组合为单个执行函数。
 * 使用索引分发替代逐层闭包包裹以降低分配开销；将同步抛错统一转为 Promise 拒绝，
 * 并阻止同一层中间件多次调用 `next()`。
 */
export function composeMiddleware(
  middleware: readonly HttpMiddleware[],
  handler: MiddlewareHandler,
): MiddlewareHandler {
  const count = middleware.length;
  if (count === 0) return handler;

  return (ctx: HttpContext): Promise<Response> => {
    let lastIndex = -1;
    const dispatch = (index: number): Promise<Response> => {
      if (index <= lastIndex) {
        return Promise.reject(new Error("next() called multiple times."));
      }
      lastIndex = index;
      if (index === count) {
        try {
          return Promise.resolve(handler(ctx));
        } catch (error) {
          return Promise.reject(error);
        }
      }
      const current = middleware[index]!;
      try {
        return Promise.resolve(current.handle(ctx, () => dispatch(index + 1)));
      } catch (error) {
        return Promise.reject(error);
      }
    };
    return dispatch(0);
  };
}
