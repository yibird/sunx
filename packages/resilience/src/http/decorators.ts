import { createMetadataKey, SetMetadata, type MetadataKey } from "@sunxjs/http";
import type { ResiliencePolicy } from "../contracts.ts";
import { BulkheadPolicy, type BulkheadPolicyOptions } from "../policies/bulkhead.ts";
import { CircuitBreakerPolicy, type CircuitBreakerOptions } from "../policies/circuit-breaker.ts";
import { RateLimiterPolicy, type RateLimiterOptions } from "../policies/rate-limiter.ts";
import { TimeoutPolicy, type TimeoutPolicyOptions } from "../policies/timeout.ts";
import type { PolicyKey } from "../registry.ts";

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

/** 在 Controller 类或路由方法上声明弹性超时元数据（与 `@sunxjs/http` 内置 `timeoutMs` 互补）。 */
export function Timeout(options: number | TimeoutPolicy | TimeoutPolicyOptions) {
  return SetMetadata(TIMEOUT_METADATA, options);
}
