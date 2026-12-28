import { isFunc, isRecord } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  RESILIENCE_EXTRA_RETURN,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import { ResilienceConfigurationError } from "../errors.ts";
import { RESILIENCE_EVENTS } from "../events.ts";
import {
  assertPolicyName,
  createEmitter,
  getNeverAbortedSignal,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";

export interface FallbackEventInfo {
  readonly policy: string;
  readonly error: unknown;
  readonly duration: number;
}

/** `fallback()` / `FallbackPolicy` 配置选项。 */
export interface FallbackPolicyOptions<TFallback = unknown> extends ResilienceRuntimeHooks {
  /** 策略名称，默认 `"fallback"`。 */
  readonly name?: string;
  /** 降级处理函数：接收主流程抛出的错误与执行上下文，返回兜底值。 */
  readonly handler: (error: unknown, context: ResilienceContext) => TFallback | Promise<TFallback>;
  /** 可选判定函数：返回 `false` 时直接透传原始错误而不降级；默认忽略主动取消外的所有异常。 */
  readonly shouldFallback?: (error: unknown) => boolean;
  /** 是否在调用方 `signal.aborted` 时也触发降级，默认 `false`（尊重调用方主动取消）。 */
  readonly fallbackOnAbort?: boolean;
  /** 触发降级时的旁路回调（异常自动隔离）。 */
  readonly onFallback?: (info: FallbackEventInfo) => void;
}

/**
 * 降级回退策略：主逻辑失败时平滑执行兜底逻辑（如返回陈旧缓存、空列表或默认响应）。
 */
export class FallbackPolicy<TFallback = unknown> implements ResiliencePolicy<TFallback> {
  declare readonly [RESILIENCE_EXTRA_RETURN]: () => TFallback;
  readonly name: string;
  readonly kind = "fallback" as const;

  readonly #handler: (error: unknown, context: ResilienceContext) => TFallback | Promise<TFallback>;
  readonly #shouldFallback: ((error: unknown) => boolean) | undefined;
  readonly #fallbackOnAbort: boolean;
  readonly #onFallback: ((info: FallbackEventInfo) => void) | undefined;
  readonly #emitter: ResilienceEmitter;

  constructor(options: FallbackPolicyOptions<TFallback>) {
    if (!isRecord(options)) {
      throw new ResilienceConfigurationError("FallbackPolicy options must be an object.");
    }
    if (!isFunc(options.handler)) {
      if ("value" in options) {
        throw new ResilienceConfigurationError(
          'FallbackPolicy requires a "handler" function (received "value"). Use fallback(() => value) or fallback({ handler: () => value }).',
        );
      }
      throw new ResilienceConfigurationError("FallbackPolicy requires a handler function.");
    }
    if (options.shouldFallback !== undefined && !isFunc(options.shouldFallback)) {
      throw new ResilienceConfigurationError("FallbackPolicy shouldFallback must be a function.");
    }
    this.name = assertPolicyName(options.name, "fallback");
    this.#handler = options.handler;
    this.#shouldFallback = options.shouldFallback;
    this.#fallbackOnAbort = options.fallbackOnAbort ?? false;
    this.#onFallback = options.onFallback;
    this.#emitter = createEmitter(options);
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T | TFallback> {
    if (!isFunc(fn)) {
      throw new ResilienceConfigurationError("execute() requires a function.");
    }
    const signal = options?.signal;
    throwIfAborted(signal);

    const startedAt = this.#emitter.clock.now();
    const context: ResilienceContext = Object.freeze({
      signal: signal ?? getNeverAbortedSignal(),
      attempt: 1,
      policyName: this.name,
    });

    try {
      const result = await fn(context);
      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "success",
          duration: Math.max(0, this.#emitter.clock.now() - startedAt),
        });
      }
      return result;
    } catch (error) {
      if (signal?.aborted && !this.#fallbackOnAbort) {
        throw error;
      }
      if (this.#shouldFallback && !this.#shouldFallback(error)) {
        throw error;
      }

      const fallbackValue = await this.#handler(error, context);
      const duration = Math.max(0, this.#emitter.clock.now() - startedAt);
      if (this.#onFallback) {
        try {
          this.#onFallback(Object.freeze({ policy: this.name, error, duration }));
        } catch {
          // 隔离旁路异常
        }
      }
      if (this.#emitter.hasEventBus) {
        this.#emitter.emitEvent(RESILIENCE_EVENTS.FallbackTriggered, {
          policy: this.name,
          duration,
        });
      }
      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "fallback",
          duration,
          event: RESILIENCE_EVENTS.FallbackTriggered,
          error,
        });
      }
      if (this.#emitter.hasLogger) {
        this.#emitter.logWarn(`Resilience fallback "${this.name}" triggered`, {
          event: RESILIENCE_EVENTS.FallbackTriggered,
          policy: this.name,
          duration,
        });
      }
      return fallbackValue;
    }
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
    });
  }
}

/** 创建降级回退策略（可直接传兜底函数或完整选项对象）。 */
export function fallback<TFallback = unknown>(
  options:
    | ((error: unknown, context: ResilienceContext) => TFallback | Promise<TFallback>)
    | FallbackPolicyOptions<TFallback>,
): FallbackPolicy<TFallback> {
  return new FallbackPolicy(isFunc(options) ? { handler: options } : options);
}
