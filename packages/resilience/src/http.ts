import {
  createMetadataKey,
  HttpError,
  HttpStatus,
  SetMetadata,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type MetadataKey,
} from "@sunx/http";
import type { RateLimitDecision, ResiliencePolicy } from "./contracts.ts";
import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceStoreError,
  ResilienceTimeoutError,
} from "./errors.ts";
import { BulkheadPolicy, type BulkheadPolicyOptions } from "./policies/bulkhead.ts";
import { CircuitBreakerPolicy, type CircuitBreakerOptions } from "./policies/circuit-breaker.ts";
import { compose } from "./policies/compose.ts";
import { RateLimiterPolicy, type RateLimiterOptions } from "./policies/rate-limiter.ts";
import { TimeoutPolicy, type TimeoutPolicyOptions } from "./policies/timeout.ts";
import { resolvePolicyKeyName, type PolicyKey, type ResilienceRegistry } from "./registry.ts";

/** 响应头风格：`"standard"` 使用 IETF `RateLimit-*`；`"legacy"` 使用 `X-RateLimit-*`。 */
export type RateLimitHeaderStyle = "standard" | "legacy" | "both" | "none";

/** 路由级 `@UseResilience` 元数据键。 */
export const RESILIENCE_POLICY_METADATA: MetadataKey<
  string | PolicyKey<any> | ResiliencePolicy<any>
> = createMetadataKey<string | PolicyKey<any> | ResiliencePolicy<any>>("sunx.resilience.policy");

/** 路由级 `@RateLimit` 元数据键。 */
export const RATE_LIMIT_METADATA: MetadataKey<RateLimiterPolicy | RateLimiterOptions> =
  createMetadataKey<RateLimiterPolicy | RateLimiterOptions>("sunx.resilience.rateLimit");

/** 路由级 `@CircuitBreaker` 元数据键。 */
export const CIRCUIT_BREAKER_METADATA: MetadataKey<CircuitBreakerPolicy | CircuitBreakerOptions> =
  createMetadataKey<CircuitBreakerPolicy | CircuitBreakerOptions>("sunx.resilience.circuitBreaker");

/** 路由级 `@Bulkhead` 元数据键。 */
export const BULKHEAD_METADATA: MetadataKey<BulkheadPolicy | BulkheadPolicyOptions> =
  createMetadataKey<BulkheadPolicy | BulkheadPolicyOptions>("sunx.resilience.bulkhead");

/** 路由级 `@Timeout` 元数据键。 */
export const TIMEOUT_METADATA: MetadataKey<TimeoutPolicy | TimeoutPolicyOptions | number> =
  createMetadataKey<TimeoutPolicy | TimeoutPolicyOptions | number>("sunx.resilience.timeout");

/** 在 Controller 类或路由方法上绑定命名策略、`PolicyKey` 或内联 `ResiliencePolicy`。 */
export function UseResilience(policyOrName: string | PolicyKey<any> | ResiliencePolicy<any>) {
  return SetMetadata(RESILIENCE_POLICY_METADATA, policyOrName);
}

/** 在 Controller 类或路由方法上声明限流元数据（由 `httpResilience()` 自动生效）。 */
export function RateLimit(options: RateLimiterPolicy | RateLimiterOptions) {
  return SetMetadata(RATE_LIMIT_METADATA, options);
}

/** 在 Controller 类或路由方法上声明熔断器元数据（由 `httpResilience()` 自动生效）。 */
export function CircuitBreaker(options: CircuitBreakerPolicy | CircuitBreakerOptions) {
  return SetMetadata(CIRCUIT_BREAKER_METADATA, options);
}

/** 在 Controller 类或路由方法上声明舱壁并发限制元数据（由 `httpResilience()` 自动生效）。 */
export function Bulkhead(options: BulkheadPolicy | BulkheadPolicyOptions) {
  return SetMetadata(BULKHEAD_METADATA, options);
}

/** 在 Controller 类或路由方法上声明弹性超时元数据（与 `@sunx/http` 内置 `timeoutMs` 互补）。 */
export function Timeout(options: number | TimeoutPolicy | TimeoutPolicyOptions) {
  return SetMetadata(TIMEOUT_METADATA, options);
}

/** 提取默认客户端限流键（优先使用 `ctx.ip`，回退路由与转发头）。 */
export function defaultHttpRateLimitKey(ctx: HttpContext): string {
  const ip =
    ctx.ip && ctx.ip.length > 0
      ? ctx.ip
      : ctx.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        ctx.headers.get("x-real-ip")?.trim() ||
        "anonymous";
  const route = ctx.route?.path || ctx.path;
  return `${ctx.method}:${route}:${ip}`;
}

function buildRateLimitHeaders(
  decision: Pick<RateLimitDecision, "limit" | "remaining" | "resetAt" | "retryAfterMs">,
  style: RateLimitHeaderStyle,
  includeRetryAfter: boolean,
): Array<readonly [string, string]> {
  if (style === "none" && !includeRetryAfter) return [];
  const headers: Array<readonly [string, string]> = [];
  const resetSeconds = Math.max(0, Math.ceil((decision.resetAt - Date.now()) / 1000));
  const resetEpochSeconds = Math.ceil(decision.resetAt / 1000);

  if (style === "standard" || style === "both") {
    headers.push(["ratelimit-limit", String(decision.limit)]);
    headers.push(["ratelimit-remaining", String(Math.max(0, decision.remaining))]);
    headers.push(["ratelimit-reset", String(resetSeconds)]);
  }
  if (style === "legacy" || style === "both") {
    headers.push(["x-ratelimit-limit", String(decision.limit)]);
    headers.push(["x-ratelimit-remaining", String(Math.max(0, decision.remaining))]);
    headers.push(["x-ratelimit-reset", String(resetEpochSeconds)]);
  }
  if (includeRetryAfter) {
    const retryAfterSec = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    headers.push(["retry-after", String(retryAfterSec)]);
  }
  return headers;
}

/** 安全附加响应头；若响应头不可变（如 `Response.redirect`）则无损克隆。 */
function attachHeaders(
  response: Response,
  pairs: ReadonlyArray<readonly [string, string]>,
): Response {
  if (pairs.length === 0) return response;
  try {
    for (const [k, v] of pairs) {
      response.headers.set(k, v);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [k, v] of pairs) {
      headers.set(k, v);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/**
 * 将 `@sunx/resilience` 错误映射为标准 `@sunx/http` `HttpError`（含 `Retry-After` 与 `RateLimit-*` 头）。
 * 非弹性保护错误返回 `undefined`，适合在自定义 `ErrorFilter` 中复用。
 */
export function resilienceErrorToHttp(
  error: unknown,
  headerStyle: RateLimitHeaderStyle = "standard",
): HttpError | undefined {
  if (error instanceof RateLimitExceededError) {
    const pairs = buildRateLimitHeaders(error, headerStyle, true);
    return new HttpError(HttpStatus.TOO_MANY_REQUESTS, "Too Many Requests", {
      code: error.code,
      cause: error,
      headers: Object.fromEntries(pairs),
      details: {
        policy: error.policyName,
        limit: error.limit,
        remaining: error.remaining,
        retryAfterMs: error.retryAfterMs,
      },
    });
  }

  if (error instanceof CircuitOpenError) {
    const retryAfterSec = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
    return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", {
      code: error.code,
      cause: error,
      headers: { "retry-after": String(retryAfterSec) },
      details: {
        policy: error.policyName,
        state: error.state,
        retryAfterMs: error.retryAfterMs,
      },
    });
  }

  if (error instanceof BulkheadRejectedError) {
    return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", {
      code: error.code,
      cause: error,
      headers: { "retry-after": "1" },
      details: {
        policy: error.policyName,
        reason: error.reason,
      },
    });
  }

  if (error instanceof ResilienceTimeoutError) {
    return new HttpError(HttpStatus.GATEWAY_TIMEOUT, "Gateway Timeout", {
      code: error.code,
      cause: error,
      details: {
        policy: error.policyName,
        timeoutMs: error.timeoutMs,
      },
    });
  }

  if (error instanceof ResilienceStoreError || error instanceof ResilienceClosedError) {
    return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", {
      code: error.code,
      cause: error,
      expose: false,
    });
  }

  return undefined;
}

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
      const cost = typeof options.cost === "function" ? options.cost(ctx) : (options.cost ?? 1);
      const decision = await limiter.consume(key, cost);

      if (!decision.allowed) {
        if (options.onRejected) {
          const custom = await options.onRejected(ctx, decision);
          return attachHeaders(custom, buildRateLimitHeaders(decision, headerStyle, true));
        }
        const err = new RateLimitExceededError({
          limit: decision.limit,
          remaining: decision.remaining,
          resetAt: decision.resetAt,
          retryAfterMs: decision.retryAfterMs,
          key,
          policyName: limiter.name,
        });
        throw resilienceErrorToHttp(err, headerStyle)!;
      }

      const response = await next();
      return attachHeaders(response, buildRateLimitHeaders(decision, headerStyle, false));
    },
  };
}

/** `httpResilience()` 统一弹性保护中间件配置选项。 */
export interface HttpResilienceOptions {
  /** 可选 `ResilienceRegistry`，用于按名称解析 `@UseResilience("name")` 与 `policy: "name"`。 */
  readonly registry?: ResilienceRegistry;
  /** 可选默认策略（作用于所有未跳过路由，位于路由装饰器策略外层）。 */
  readonly policy?: ResiliencePolicy<any> | PolicyKey<any> | string;
  /** 跳过指定路由（如 `/health`、`/metrics`）。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /** 透传给限流策略的键解析器；默认按 `METHOD:ROUTE:IP` 隔离。 */
  readonly keyGenerator?: (ctx: HttpContext) => string;
  /** 是否自动将弹性保护异常映射为 HTTP 429/503/504 `HttpError`，默认 `true`。 */
  readonly mapErrors?: boolean;
  /** 限流响应头风格，默认 `"standard"`。 */
  readonly headers?: RateLimitHeaderStyle;
}

/**
 * 统一 HTTP 弹性保护中间件：
 * - 自动发现并按路由缓存 `@UseResilience` / `@RateLimit` / `@CircuitBreaker` / `@Bulkhead` / `@Timeout` 装饰器声明；
 * - 将 `ctx.signal` 联动到所有弹性策略，自动把限流/熔断/舱壁/超时异常映射为标准 429/503/504 响应。
 */
export function httpResilience(options: HttpResilienceOptions = {}): HttpMiddleware {
  const registry = options.registry;
  const keyGenerator = options.keyGenerator ?? defaultHttpRateLimitKey;
  const mapErrors = options.mapErrors ?? true;
  const headerStyle = options.headers ?? "standard";
  const routeCache = new WeakMap<object, ResiliencePolicy<any> | null>();

  const resolveNamedOrInline = (
    ref: ResiliencePolicy<any> | PolicyKey<any> | string,
  ): ResiliencePolicy<any> => {
    if (
      typeof ref === "object" &&
      ref !== null &&
      "execute" in ref &&
      typeof ref.execute === "function"
    ) {
      return ref;
    }
    const name = resolvePolicyKeyName(ref as string | PolicyKey<any>);
    if (!registry) {
      throw new ResilienceConfigurationError(
        `httpResilience() requires a ResilienceRegistry to resolve named policy "${name}".`,
      );
    }
    return registry.get(name);
  };

  const buildRoutePolicy = (ctx: HttpContext): ResiliencePolicy<any> | null => {
    const route = ctx.route;
    if (route && routeCache.has(route)) {
      return routeCache.get(route)!;
    }

    const hooks = registry?.hooks ?? {};
    const chain: ResiliencePolicy<any>[] = [];

    if (options.policy !== undefined) {
      chain.push(resolveNamedOrInline(options.policy));
    }

    const metadata = route?.metadata;
    if (metadata) {
      const explicit = metadata.get(RESILIENCE_POLICY_METADATA);
      if (explicit !== undefined) {
        chain.push(resolveNamedOrInline(explicit));
      }

      const rlMeta = metadata.get(RATE_LIMIT_METADATA);
      if (rlMeta !== undefined) {
        chain.push(
          rlMeta instanceof RateLimiterPolicy
            ? rlMeta
            : new RateLimiterPolicy({
                ...hooks,
                name: rlMeta.name ?? `${route.method} ${route.path}:rate-limit`,
                ...rlMeta,
              }),
        );
      }

      const cbMeta = metadata.get(CIRCUIT_BREAKER_METADATA);
      if (cbMeta !== undefined) {
        chain.push(
          cbMeta instanceof CircuitBreakerPolicy
            ? cbMeta
            : new CircuitBreakerPolicy({
                ...hooks,
                name: cbMeta.name ?? `${route.method} ${route.path}:circuit-breaker`,
                ...cbMeta,
              }),
        );
      }

      const bhMeta = metadata.get(BULKHEAD_METADATA);
      if (bhMeta !== undefined) {
        chain.push(
          bhMeta instanceof BulkheadPolicy
            ? bhMeta
            : new BulkheadPolicy({
                ...hooks,
                name: bhMeta.name ?? `${route.method} ${route.path}:bulkhead`,
                ...bhMeta,
              }),
        );
      }

      const toMeta = metadata.get(TIMEOUT_METADATA);
      if (toMeta !== undefined) {
        chain.push(
          toMeta instanceof TimeoutPolicy
            ? toMeta
            : typeof toMeta === "number"
              ? new TimeoutPolicy({
                  ...hooks,
                  name: `${route.method} ${route.path}:timeout`,
                  timeoutMs: toMeta,
                })
              : new TimeoutPolicy({
                  ...hooks,
                  name: toMeta.name ?? `${route.method} ${route.path}:timeout`,
                  ...toMeta,
                }),
        );
      }
    }

    const resolved = chain.length === 0 ? null : chain.length === 1 ? chain[0]! : compose(...chain);
    if (route) {
      routeCache.set(route, resolved);
    }
    return resolved;
  };

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (options.skip && options.skip(ctx)) {
        return next();
      }
      const policy = buildRoutePolicy(ctx);
      if (!policy) {
        return next();
      }

      const key = keyGenerator(ctx);
      try {
        return await policy.execute(() => next(), {
          signal: ctx.signal,
          key,
        });
      } catch (error) {
        if (mapErrors) {
          const mapped = resilienceErrorToHttp(error, headerStyle);
          if (mapped) {
            throw mapped;
          }
        }
        throw error;
      }
    },
  };
}
