import { isRecord, silenceRejection } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import { ResilienceConfigurationError, ResilienceTimeoutError } from "../errors.ts";
import { RESILIENCE_EVENTS } from "../events.ts";
import {
  assertPolicyName,
  assertPositiveFinite,
  createEmitter,
  linkAbortSignal,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";

/** 超时策略执行模式：`"aggressive"` 立即拒绝并中止信号；`"cooperative"` 中止信号并等待清理完成。 */
export type TimeoutStrategy = "aggressive" | "cooperative";

export interface TimeoutEventInfo {
  readonly policy: string;
  readonly timeoutMs: number;
  readonly durationMs: number;
  readonly strategy: TimeoutStrategy;
}

/** `timeout()` / `TimeoutPolicy` 配置选项。 */
export interface TimeoutPolicyOptions extends ResilienceRuntimeHooks {
  /** 策略名称，用于日志、错误与观测标签，默认 `"timeout"`。 */
  readonly name?: string;
  /** 超时时间（毫秒），必须为正有限数。 */
  readonly timeoutMs: number;
  /** 超时行为模式，默认 `"aggressive"`。 */
  readonly strategy?: TimeoutStrategy;
  /** 超时触发时的旁路回调（异常自动隔离）。 */
  readonly onTimeout?: (info: TimeoutEventInfo) => void;
}

/**
 * 通用超时策略：为任意同步/异步调用施加严格时限，联动上游 `AbortSignal`，
 * 并在 `aggressive` 模式下安全吞掉孤立 Promise 的迟到拒绝，避免进程未处理拒绝崩溃。
 */
export class TimeoutPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "timeout" as const;

  readonly #timeoutMs: number;
  readonly #strategy: TimeoutStrategy;
  readonly #onTimeout: ((info: TimeoutEventInfo) => void) | undefined;
  readonly #emitter: ResilienceEmitter;

  constructor(options: TimeoutPolicyOptions) {
    if (!isRecord(options)) {
      throw new ResilienceConfigurationError("TimeoutPolicy options must be an object.");
    }
    this.name = assertPolicyName(options.name, "timeout");
    this.#timeoutMs = assertPositiveFinite(options.timeoutMs, "timeoutMs");
    const strategy = options.strategy ?? "aggressive";
    if (strategy !== "aggressive" && strategy !== "cooperative") {
      throw new ResilienceConfigurationError(
        `TimeoutPolicy strategy must be "aggressive" or "cooperative", received "${String(strategy)}".`,
      );
    }
    if (options.onTimeout !== undefined && typeof options.onTimeout !== "function") {
      throw new ResilienceConfigurationError("TimeoutPolicy onTimeout must be a function.");
    }
    this.#strategy = strategy;
    this.#onTimeout = options.onTimeout;
    this.#emitter = createEmitter(options);
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  get strategy(): TimeoutStrategy {
    return this.#strategy;
  }

  execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    if (typeof fn !== "function") {
      return Promise.reject(new ResilienceConfigurationError("execute() requires a function."));
    }
    try {
      throwIfAborted(options?.signal);
    } catch (error) {
      return Promise.reject(error);
    }

    const startedAt = this.#emitter.clock.now();
    const { controller, cleanup } = linkAbortSignal(options?.signal);
    const context: ResilienceContext = Object.freeze({
      signal: controller.signal,
      attempt: 1,
      policyName: this.name,
    });

    if (this.#strategy === "cooperative") {
      return this.#executeCooperative(fn, context, controller, cleanup, startedAt);
    }
    return this.#executeAggressive(fn, context, controller, cleanup, startedAt);
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        timeoutMs: this.#timeoutMs,
        strategy: this.#strategy,
      }),
    });
  }

  #notifyTimeout(durationMs: number): void {
    const info: TimeoutEventInfo = Object.freeze({
      policy: this.name,
      timeoutMs: this.#timeoutMs,
      durationMs,
      strategy: this.#strategy,
    });
    if (this.#onTimeout) {
      try {
        this.#onTimeout(info);
      } catch {
        // 隔离用户旁路回调异常
      }
    }
    if (this.#emitter.hasEventBus) {
      this.#emitter.emitEvent(
        RESILIENCE_EVENTS.TimeoutOccurred,
        info as unknown as Record<string, unknown>,
      );
    }
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "timeout",
        durationMs,
        event: RESILIENCE_EVENTS.TimeoutOccurred,
        metadata: { timeoutMs: this.#timeoutMs, strategy: this.#strategy },
      });
    }
    if (this.#emitter.hasLogger) {
      this.#emitter.logWarn(
        `Resilience policy "${this.name}" timed out after ${this.#timeoutMs}ms`,
        {
          event: RESILIENCE_EVENTS.TimeoutOccurred,
          policy: this.name,
          timeoutMs: this.#timeoutMs,
          durationMs,
          strategy: this.#strategy,
        },
      );
    }
  }

  #executeAggressive<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    context: ResilienceContext,
    controller: AbortController,
    cleanup: () => void,
    startedAt: number,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
        const timeoutError = new ResilienceTimeoutError(this.#timeoutMs, this.name);
        controller.abort(timeoutError);
        this.#notifyTimeout(durationMs);
        reject(timeoutError);
      }, this.#timeoutMs);
      timer.unref?.();

      let resultPromise: Promise<T>;
      try {
        resultPromise = Promise.resolve(fn(context));
      } catch (syncError) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          if (this.#emitter.hasObservers) {
            const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
            this.#emitter.observe({
              policy: this.name,
              kind: this.kind,
              outcome: "failure",
              durationMs,
              error: syncError,
            });
          }
          reject(syncError);
        }
        return;
      }

      resultPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          if (this.#emitter.hasObservers) {
            const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
            this.#emitter.observe({
              policy: this.name,
              kind: this.kind,
              outcome: "success",
              durationMs,
            });
          }
          resolve(value);
        },
        (error) => {
          if (settled) {
            // 超时后孤立 Promise 的迟到拒绝已被吞掉，避免未处理拒绝崩溃。
            return;
          }
          settled = true;
          clearTimeout(timer);
          cleanup();
          if (this.#emitter.hasObservers) {
            const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
            this.#emitter.observe({
              policy: this.name,
              kind: this.kind,
              outcome: "failure",
              durationMs,
              error,
            });
          }
          reject(error);
        },
      );
    });
  }

  async #executeCooperative<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    context: ResilienceContext,
    controller: AbortController,
    cleanup: () => void,
    startedAt: number,
  ): Promise<T> {
    let timedOut = false;
    let timeoutError: ResilienceTimeoutError | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutError = new ResilienceTimeoutError(this.#timeoutMs, this.name);
      controller.abort(timeoutError);
    }, this.#timeoutMs);
    timer.unref?.();

    try {
      const value = await fn(context);
      const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
      if (timedOut) {
        this.#notifyTimeout(durationMs);
        throw timeoutError!;
      }
      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "success",
          durationMs,
        });
      }
      return value;
    } catch (error) {
      const durationMs = Math.max(0, this.#emitter.clock.now() - startedAt);
      if (timedOut) {
        this.#notifyTimeout(durationMs);
        if (error === timeoutError) {
          throw timeoutError;
        }
        throw new ResilienceTimeoutError(this.#timeoutMs, this.name, undefined, { cause: error });
      }
      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "failure",
          durationMs,
          error,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      cleanup();
      silenceRejection(undefined);
    }
  }
}

/** 创建超时策略（支持数字简写或完整配置对象）。 */
export function timeout(options: number | TimeoutPolicyOptions): TimeoutPolicy {
  return new TimeoutPolicy(typeof options === "number" ? { timeoutMs: options } : options);
}
