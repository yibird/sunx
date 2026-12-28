import type { EventBus, Logger } from "@sunxjs/core";
import type { ResilienceEventName } from "./events.ts";

/** 支持的弹性策略类型标识。 */
export type ResiliencePolicyKind =
  | "timeout"
  | "retry"
  | "circuit-breaker"
  | "bulkhead"
  | "rate-limiter"
  | "fallback"
  | "hedge"
  | "pipeline";

/** 可注入时钟接口，便于 0ms 确定性单元测试。 */
export interface ResilienceClock {
  now(): number;
}

/** 默认系统时钟实现。 */
export const systemResilienceClock: ResilienceClock = Object.freeze({
  now: () => Date.now(),
});

/** 每次通过弹性策略执行函数时注入的上下文。 */
export interface ResilienceContext {
  /** 合并外部取消、超时或对冲胜出信号的协作取消信号。 */
  readonly signal: AbortSignal;
  /** 当前执行序号（从 1 开始；重试或对冲场景下递增）。 */
  readonly attempt: number;
  /** 当前最内层执行策略名称。 */
  readonly policyName: string;
}

/** 单次执行的可选控制参数。 */
export interface ExecuteOptions {
  /** 调用方取消信号；一旦中止，所有等待、退避与队列将立即响应取消。 */
  readonly signal?: AbortSignal;
  /** 限流或分桶策略使用的维度键（如用户 ID、租户 ID、客户端 IP）。 */
  readonly key?: string;
  /** 限流器消耗配额权重，默认 1。 */
  readonly cost?: number;
}

/** 策略运行态只读诊断快照，适合暴露给健康检查或运维接口。 */
export interface ResiliencePolicySnapshot {
  readonly name: string;
  readonly kind: ResiliencePolicyKind;
  readonly state?: string;
  readonly metrics?: Readonly<Record<string, unknown>>;
}

/**
 * 仅供类型系统提取策略额外返回类型（如 `FallbackPolicy` / `ResiliencePipeline`），
 * 防止无额外返回值的策略（如 `RetryPolicy`、`TimeoutPolicy`）在 `compose()` 中把返回类型退化为 `unknown`。
 * @internal
 */
export declare const RESILIENCE_EXTRA_RETURN: unique symbol;

/** 统一弹性策略协议：所有内置策略与组合管线均实现该接口。 */
export interface ResiliencePolicy<TExtraReturn = never> {
  readonly name: string;
  readonly kind: ResiliencePolicyKind;
  readonly [RESILIENCE_EXTRA_RETURN]?: () => TExtraReturn;
  execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T | TExtraReturn>;
  snapshot?(): ResiliencePolicySnapshot;
  dispose?(): void | Promise<void>;
}

/** 旁路观测事件类型。 */
export type ResilienceObservationOutcome =
  "success" | "failure" | "timeout" | "retry" | "rejected" | "fallback" | "hedge" | "state-change";

/** 传给 `ResilienceObserver` 的结构化观测快照。 */
export interface ResilienceObservation {
  readonly policy: string;
  readonly kind: ResiliencePolicyKind;
  readonly outcome: ResilienceObservationOutcome;
  readonly duration: number;
  readonly event?: ResilienceEventName;
  readonly attempt?: number;
  readonly key?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly error?: unknown;
}

/** 旁路观测器协议（供 `@sunxjs/observability` 或业务指标接入）；同步抛错与异步拒绝均自动隔离。 */
export interface ResilienceObserver {
  onObservation(observation: ResilienceObservation): void | Promise<void>;
}

/** 策略共享的运行期观测与日志上下文（可由策略单独传入或由 `ResilienceRegistry` 统一绑定）。 */
export interface ResilienceRuntimeHooks {
  readonly logger?: Logger;
  readonly eventBus?: EventBus;
  readonly observer?: ResilienceObserver;
  readonly observers?: readonly ResilienceObserver[];
  readonly clock?: ResilienceClock;
}

/** 限流算法类型。 */
export type RateLimitAlgorithm = "sliding-window" | "token-bucket";

/** 单次限流判定的返回结果。 */
export interface RateLimitDecision {
  readonly allowed: boolean;
  /** 当前周期/桶的配额上限。 */
  readonly limit: number;
  /** 本次判定后剩余可用配额（非负整数）。 */
  readonly remaining: number;
  /** 预计配额重置或完全恢复的时间戳（毫秒）。 */
  readonly resetAt: number;
  /** 被拒绝时建议等待后重试的毫秒数；放行时为 0。 */
  readonly retryAfter: number;
}

/** 限流存储消费输入参数。 */
export interface RateLimitConsumeInput {
  readonly key: string;
  readonly algorithm: RateLimitAlgorithm;
  /** 窗口配额上限（`sliding-window`）或桶容量（`token-bucket`）。 */
  readonly limit: number;
  /** 窗口时长（毫秒，`sliding-window`）或补充 1 个完整 `limit` 周期所需毫秒（`token-bucket`）。 */
  readonly window: number;
  /** 本次请求消耗的令牌数（正整数，默认 1）。 */
  readonly cost: number;
  /** 令牌桶专用：每秒补充令牌速率（未显式设置时由 `limit / (window / 1000)` 推导）。 */
  readonly refillPerSecond?: number;
}

/**
 * 限流存储抽象协议：支持进程内 `MemoryRateLimitStore` 与跨节点 `RedisRateLimitStore`。
 */
export interface RateLimitStore {
  readonly name: string;
  consume(input: RateLimitConsumeInput): Promise<RateLimitDecision>;
  reset(key: string): Promise<void>;
  close?(): void | Promise<void>;
}
