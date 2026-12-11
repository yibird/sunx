import type { HttpContext, HttpMiddleware } from "../types.ts";

/** 中间件折叠后的统一请求执行函数签名。 */
export type MiddlewareHandler = (ctx: HttpContext) => Response | Promise<Response>;

const NEXT_TWICE_ERROR = "next() called multiple times.";

/**
 * 启动期将中间件链与路由处理器组合为单个执行函数。
 * 预先绑定每层的下游函数；将同步抛错统一转为 Promise 拒绝，
 * 并阻止同一层中间件多次调用 `next()`。
 *
 * 同步抛错只由链顶的一次 try/catch 统一转换：中间层的同步异常会先被上游
 * `next()` 的 try/catch 转为拒绝，因此逐层 try/catch 是冗余的。
 * `next()` 对已是 Promise 的下游结果直接透传（不额外包装），对同步值仍按
 * `() => Promise<Response>` 契约包装；两者的错误传播顺序与原有实现一致。
 */
export function composeMiddleware(
  middleware: readonly HttpMiddleware[],
  handler: MiddlewareHandler,
): MiddlewareHandler {
  if (middleware.length === 0) return handler;
  const chain = middleware.reduceRight<MiddlewareHandler>(
    (downstream, current) => (ctx) => {
      let called = false;
      return current.handle(ctx, () => {
        if (called) return Promise.reject(new Error(NEXT_TWICE_ERROR));
        called = true;
        try {
          const value = downstream(ctx);
          return value instanceof Promise ? value : Promise.resolve(value);
        } catch (error) {
          return Promise.reject(error);
        }
      });
    },
    handler,
  );
  return (ctx) => {
    try {
      return chain(ctx);
    } catch (error) {
      return Promise.reject(error);
    }
  };
}
