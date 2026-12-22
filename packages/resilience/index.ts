/**
 * `@sunxjs/resilience` 受兼容性保护的零依赖根入口。
 * 可选子路径导出：
 * - `@sunxjs/resilience/http`（HTTP 限流/弹性中间件与路由装饰器）
 * - `@sunxjs/resilience/redis`（基于 Bun 原生 Redis 的分布式限流存储）
 * - `@sunxjs/resilience/testing`（限流存储契约测试套件）
 */

export {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceError,
  ResiliencePolicyNotFoundError,
  ResilienceStoreError,
  ResilienceTimeoutError,
} from "./src/errors.ts";
export type { CircuitState } from "./src/errors.ts";

export { RESILIENCE_EVENTS } from "./src/events.ts";
export type {
  ResilienceBulkheadRejectedEvent,
  ResilienceCircuitRejectedEvent,
  ResilienceCircuitStateEvent,
  ResilienceEventName,
  ResilienceEventPayloadMap,
  ResilienceFallbackTriggeredEvent,
  ResilienceHedgeSpawnedEvent,
  ResilienceRateLimitRejectedEvent,
  ResilienceRetryAttemptedEvent,
  ResilienceRetryExhaustedEvent,
  ResilienceTimeoutEvent,
} from "./src/events.ts";

export { systemResilienceClock } from "./src/contracts.ts";
export type {
  ExecuteOptions,
  RateLimitAlgorithm,
  RateLimitConsumeInput,
  RateLimitDecision,
  RateLimitStore,
  ResilienceClock,
  ResilienceContext,
  ResilienceObservation,
  ResilienceObservationOutcome,
  ResilienceObserver,
  ResiliencePolicy,
  ResiliencePolicyKind,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "./src/contracts.ts";

export { timeout, TimeoutPolicy } from "./src/policies/timeout.ts";
export type {
  TimeoutEventInfo,
  TimeoutPolicyOptions,
  TimeoutStrategy,
} from "./src/policies/timeout.ts";

export { calculateRetryDelay } from "./src/policies/backoff.ts";
export { retry, RetryPolicy } from "./src/policies/retry.ts";
export { RetryBudget } from "./src/policies/retry-budget.ts";
export type { RetryAttemptInfo, RetryPolicyOptions } from "./src/policies/retry.ts";
export type { RetryBackoffStrategy, RetryJitterStrategy } from "./src/policies/backoff.ts";
export type { RetryBudgetOptions, RetryBudgetStats } from "./src/policies/retry-budget.ts";

export { circuitBreaker, CircuitBreakerPolicy } from "./src/policies/circuit-breaker.ts";
export type {
  CircuitBreakerMetrics,
  CircuitBreakerOptions,
} from "./src/policies/circuit-breaker.ts";

export { bulkhead, BulkheadPolicy } from "./src/policies/bulkhead.ts";
export type { BulkheadPolicyOptions, BulkheadStats } from "./src/policies/bulkhead.ts";

export { MemoryRateLimitStore } from "./src/stores/memory-rate-limit.ts";
export type { MemoryRateLimitStoreOptions } from "./src/stores/memory-rate-limit.ts";

export { rateLimiter, RateLimiterPolicy } from "./src/policies/rate-limiter.ts";
export type {
  RateLimitFailureMode,
  RateLimitMode,
  RateLimiterOptions,
} from "./src/policies/rate-limiter.ts";

export { fallback, FallbackPolicy } from "./src/policies/fallback.ts";
export type { FallbackEventInfo, FallbackPolicyOptions } from "./src/policies/fallback.ts";

export { hedge, HedgePolicy } from "./src/policies/hedge.ts";
export type { HedgePolicyOptions, HedgeSpawnInfo } from "./src/policies/hedge.ts";

export {
  compose,
  pipeline,
  ResiliencePipeline,
  ResiliencePipelineBuilder,
} from "./src/policies/compose.ts";

export { createPolicyKey, createResilienceRegistry, ResilienceRegistry } from "./src/registry.ts";
export type {
  PolicyKey,
  ResiliencePolicyDefinition,
  ResilienceRegistryOptions,
} from "./src/registry.ts";

export { ResilienceModule } from "./src/module.ts";
export type { ResilienceModuleAsyncOptions, ResilienceModuleOptions } from "./src/module.ts";
