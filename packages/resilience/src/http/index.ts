import type { HttpContext, HttpMiddleware, HttpNext } from "@sunxjs/http";
import {
  systemResilienceClock,
  type RateLimitDecision,
  type ResilienceClock,
  type ResiliencePolicy,
} from "../contracts.ts";
import { ResilienceConfigurationError } from "../errors.ts";
import { BulkheadPolicy } from "../policies/bulkhead.ts";
import { CircuitBreakerPolicy } from "../policies/circuit-breaker.ts";
import { compose, ResiliencePipeline } from "../policies/compose.ts";
import { EXECUTE_WITH_DECISION, RateLimiterPolicy } from "../policies/rate-limiter.ts";
import { TimeoutPolicy } from "../policies/timeout.ts";
import {
  REGISTER_DISPOSABLE,
  resolvePolicyKeyName,
  type PolicyKey,
  type ResilienceRegistry,
} from "../registry.ts";
import {
  type RateLimitHeaderStyle,
  defaultHttpRateLimitKey,
  buildRateLimitHeaders,
  attachHeaders,
} from "./headers.ts";
import {
  RESILIENCE_POLICY_METADATA,
  RATE_LIMIT_METADATA,
  CIRCUIT_BREAKER_METADATA,
  BULKHEAD_METADATA,
  TIMEOUT_METADATA,
} from "./decorators.ts";
import { resilienceErrorToHttp } from "./errors.ts";

export { type RateLimitHeaderStyle, defaultHttpRateLimitKey } from "./headers.ts";
export {
  RESILIENCE_POLICY_METADATA,
  RATE_LIMIT_METADATA,
  CIRCUIT_BREAKER_METADATA,
  BULKHEAD_METADATA,
  TIMEOUT_METADATA,
  UseResilience,
  RateLimit,
  CircuitBreaker,
  Bulkhead,
  Timeout,
} from "./decorators.ts";
export { resilienceErrorToHttp } from "./errors.ts";
export { type HttpRateLimitOptions, httpRateLimit } from "./rate-limit.ts";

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
  /** 可选时钟，用于计算 `RateLimit-Reset` 响应头（默认取 `registry.hooks.clock` 或系统时钟）。 */
  readonly clock?: ResilienceClock;
}

/** `httpResilience()` 返回的可销毁 HTTP 中间件实例。 */
export interface HttpResilienceMiddleware extends HttpMiddleware {
  /** 幂等销毁所有由路由装饰器隐式创建的弹性策略实例。 */
  dispose(): Promise<void>;
}

interface CachedRouteEntry {
  readonly policy: ResiliencePolicy<any>;
  readonly needsKey: boolean;
  readonly needsSignal: boolean;
  readonly rateLimiterClock: ResilienceClock | undefined;
}

function policyNeedsKey(policy: ResiliencePolicy<any>): boolean {
  if (policy instanceof RateLimiterPolicy || policy.kind === "rate-limiter") return true;
  if (policy instanceof ResiliencePipeline) {
    return policy.policies.some(policyNeedsKey);
  }
  return false;
}

function policyNeedsSignal(policy: ResiliencePolicy<any>): boolean {
  if (
    policy.kind === "timeout" ||
    policy.kind === "retry" ||
    policy.kind === "hedge" ||
    policy.kind === "fallback"
  ) {
    return true;
  }
  if (policy instanceof BulkheadPolicy) return policy.maxQueue > 0;
  if (policy instanceof RateLimiterPolicy) return policy.mode === "wait";
  if (policy instanceof ResiliencePipeline) {
    return policy.policies.some(policyNeedsSignal);
  }
  if (policy.kind === "circuit-breaker") return false;
  return true;
}

function wrapRateLimiterForHeaders(
  limiter: RateLimiterPolicy,
  headerStyle: RateLimitHeaderStyle,
  clock: ResilienceClock,
): ResiliencePolicy<any> {
  return {
    name: limiter.name,
    kind: limiter.kind,
    async execute(fn, execOptions) {
      let captured: RateLimitDecision | undefined;
      const result = await limiter[EXECUTE_WITH_DECISION](fn, execOptions, (decision) => {
        captured = decision;
      });
      if (captured !== undefined && result instanceof Response && headerStyle !== "none") {
        return attachHeaders(result, buildRateLimitHeaders(captured, headerStyle, false, clock));
      }
      return result;
    },
    snapshot: () => limiter.snapshot(),
  };
}

/**
 * 统一 HTTP 弹性保护中间件：
 * - 自动发现并按路由缓存 `@UseResilience` / `@RateLimit` / `@CircuitBreaker` / `@Bulkhead` / `@Timeout` 装饰器声明；
 * - 仅在存在限流策略时评估 `keyGenerator(ctx)`，仅在策略需要协作取消时读取 `ctx.signal`；
 * - 为 `@RateLimit()` 放行响应自动写入 `RateLimit-*` 头（使用 `ResilienceClock`），并在中间件或 `registry` 关闭时自动销毁装饰器创建的策略。
 */
export function httpResilience(options: HttpResilienceOptions = {}): HttpResilienceMiddleware {
  const registry = options.registry;
  const keyGenerator = options.keyGenerator ?? defaultHttpRateLimitKey;
  const mapErrors = options.mapErrors ?? true;
  const headerStyle = options.headers ?? "standard";
  const defaultClock = options.clock ?? registry?.hooks.clock ?? systemResilienceClock;
  const routeCache = new WeakMap<object, CachedRouteEntry | null>();
  const ownedPolicies = new Set<ResiliencePolicy<any>>();

  const dispose = async (): Promise<void> => {
    const policies = [...ownedPolicies];
    ownedPolicies.clear();
    const errors: unknown[] = [];
    for (const policy of policies) {
      if (typeof policy.dispose === "function") {
        try {
          await policy.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to dispose decorator-created resilience policies.");
    }
  };

  if (registry && typeof registry[REGISTER_DISPOSABLE] === "function") {
    registry[REGISTER_DISPOSABLE](dispose);
  }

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

  const buildRouteEntry = (ctx: HttpContext): CachedRouteEntry | null => {
    const route = ctx.route;
    if (route && routeCache.has(route)) {
      return routeCache.get(route)!;
    }

    const hooks = registry?.hooks ?? {};
    const chain: ResiliencePolicy<any>[] = [];
    let needsKey = false;
    let needsSignal = false;
    let rateLimiterClock: ResilienceClock | undefined;

    if (options.policy !== undefined) {
      const p = resolveNamedOrInline(options.policy);
      needsKey = needsKey || policyNeedsKey(p);
      needsSignal = needsSignal || policyNeedsSignal(p);
      chain.push(p);
      if (p instanceof RateLimiterPolicy) {
        rateLimiterClock = options.clock ?? p.clock;
      }
    }

    const metadata = route?.metadata;
    if (metadata) {
      const explicit = metadata.get(RESILIENCE_POLICY_METADATA);
      if (explicit !== undefined) {
        const p = resolveNamedOrInline(explicit);
        needsKey = needsKey || policyNeedsKey(p);
        needsSignal = needsSignal || policyNeedsSignal(p);
        chain.push(p);
        if (p instanceof RateLimiterPolicy) {
          rateLimiterClock = options.clock ?? p.clock;
        }
      }

      const rlMeta = metadata.get(RATE_LIMIT_METADATA);
      if (rlMeta !== undefined) {
        const isExisting = rlMeta instanceof RateLimiterPolicy;
        const limiter = isExisting
          ? rlMeta
          : new RateLimiterPolicy({
              ...hooks,
              name: rlMeta.name ?? `${route.method} ${route.path}:rate-limit`,
              ...rlMeta,
            });
        if (!isExisting) ownedPolicies.add(limiter);
        needsKey = true;
        needsSignal = needsSignal || limiter.mode === "wait";
        const effectiveClock = options.clock ?? limiter.clock;
        rateLimiterClock = effectiveClock;
        chain.push(
          headerStyle === "none"
            ? limiter
            : wrapRateLimiterForHeaders(limiter, headerStyle, effectiveClock),
        );
      }

      const cbMeta = metadata.get(CIRCUIT_BREAKER_METADATA);
      if (cbMeta !== undefined) {
        const isExisting = cbMeta instanceof CircuitBreakerPolicy;
        const cb = isExisting
          ? cbMeta
          : new CircuitBreakerPolicy({
              ...hooks,
              name: cbMeta.name ?? `${route.method} ${route.path}:circuit-breaker`,
              ...cbMeta,
            });
        if (!isExisting) ownedPolicies.add(cb);
        chain.push(cb);
      }

      const bhMeta = metadata.get(BULKHEAD_METADATA);
      if (bhMeta !== undefined) {
        const isExisting = bhMeta instanceof BulkheadPolicy;
        const bh = isExisting
          ? bhMeta
          : new BulkheadPolicy({
              ...hooks,
              name: bhMeta.name ?? `${route.method} ${route.path}:bulkhead`,
              ...bhMeta,
            });
        if (!isExisting) ownedPolicies.add(bh);
        needsSignal = needsSignal || bh.maxQueue > 0;
        chain.push(bh);
      }

      const toMeta = metadata.get(TIMEOUT_METADATA);
      if (toMeta !== undefined) {
        const isExisting = toMeta instanceof TimeoutPolicy;
        const to = isExisting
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
              });
        if (!isExisting) ownedPolicies.add(to);
        needsSignal = true;
        chain.push(to);
      }
    }

    const entry: CachedRouteEntry | null =
      chain.length === 0
        ? null
        : {
            policy: chain.length === 1 ? chain[0]! : compose(...chain),
            needsKey,
            needsSignal,
            rateLimiterClock,
          };
    if (route) {
      routeCache.set(route, entry);
    }
    return entry;
  };

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (options.skip && options.skip(ctx)) {
        return next();
      }
      const entry = buildRouteEntry(ctx);
      if (!entry) {
        return next();
      }

      const execOptions =
        entry.needsKey && entry.needsSignal
          ? { key: keyGenerator(ctx), signal: ctx.signal }
          : entry.needsKey
            ? { key: keyGenerator(ctx) }
            : entry.needsSignal
              ? { signal: ctx.signal }
              : undefined;

      try {
        return await entry.policy.execute(() => next(), execOptions);
      } catch (error) {
        if (mapErrors) {
          const mapped = resilienceErrorToHttp(
            error,
            headerStyle,
            entry.rateLimiterClock ?? defaultClock,
          );
          if (mapped) {
            throw mapped;
          }
        }
        throw error;
      }
    },
    dispose,
  };
}
