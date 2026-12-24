import type { HttpContext, HttpMiddleware, HttpNext } from "@sunxjs/http";
import type { RateLimitDecision } from "../contracts.ts";
import { RateLimitExceededError, ResilienceConfigurationError } from "../errors.ts";
import { RateLimiterPolicy, type RateLimiterOptions } from "../policies/rate-limiter.ts";
import {
  type RateLimitHeaderStyle,
  defaultHttpRateLimitKey,
  buildRateLimitHeaders,
  attachHeaders,
} from "./headers.ts";
import { resilienceErrorToHttp } from "./errors.ts";
import { isFunc } from "@sunxjs/core/internal";

/** `httpRateLimit()` 中间件配置选项。 */
export interface HttpRateLimitOptions {
  /** 复用的 `RateLimiterPolicy` 实例或直接传入配置自动创建。 */
  readonly limiter: RateLimiterPolicy | RateLimiterOptions;
  /** 提取当前请求限流键；默认按 `METHOD:ROUTE:IP` 隔离。 */
  readonly keyGenerator?: (ctx: HttpContext) => string;
  /** 单次请求消耗的配额成本（数字或动态函数），默认 `1`。 */
  readonly cost?: number | ((ctx: HttpContext) => number);
  /** 跳过限流的请求判定函数（例如忽略 `/health`、内网探针）。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /** 响应头输出风格，默认 `"standard"`。 */
  readonly headers?: RateLimitHeaderStyle;
  /** 被限流时的自定义响应构造器；省略时抛出标准 429 `HttpError`。 */
  readonly onRejected?: (
    ctx: HttpContext,
    decision: RateLimitDecision,
  ) => Response | Promise<Response>;
}

/**
 * 专用 HTTP 限流中间件：自动写入 `RateLimit-*` 响应头并在超限时返回 `429 Too Many Requests` + `Retry-After`。
 */
export function httpRateLimit(options: HttpRateLimitOptions): HttpMiddleware {
  if (!options || typeof options !== "object" || !options.limiter) {
    throw new ResilienceConfigurationError(
      "httpRateLimit() requires a limiter instance or options.",
    );
  }
  const limiter =
    options.limiter instanceof RateLimiterPolicy
      ? options.limiter
      : new RateLimiterPolicy(options.limiter);
  const keyGenerator = options.keyGenerator ?? defaultHttpRateLimitKey;
  const headerStyle = options.headers ?? "standard";

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (options.skip && options.skip(ctx)) {
        return next();
      }
      const key = keyGenerator(ctx);
      const cost = isFunc(options.cost) ? options.cost(ctx) : (options.cost ?? 1);
      const decision = await limiter.consume(key, cost);

      if (!decision.allowed) {
        if (options.onRejected) {
          const custom = await options.onRejected(ctx, decision);
          return attachHeaders(
            custom,
            buildRateLimitHeaders(decision, headerStyle, true, limiter.clock),
          );
        }
        const err = new RateLimitExceededError({
          limit: decision.limit,
          remaining: decision.remaining,
          resetAt: decision.resetAt,
          retryAfter: decision.retryAfter,
          key,
          policyName: limiter.name,
        });
        throw resilienceErrorToHttp(err, headerStyle, limiter.clock)!;
      }

      const response = await next();
      return attachHeaders(
        response,
        buildRateLimitHeaders(decision, headerStyle, false, limiter.clock),
      );
    },
  };
}
