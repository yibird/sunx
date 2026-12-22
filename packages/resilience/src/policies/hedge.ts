import { isRecord } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import { ResilienceConfigurationError } from "../errors.ts";
import { RESILIENCE_EVENTS } from "../events.ts";
import {
  assertNonNegativeFinite,
  assertPolicyName,
  assertPositiveInteger,
  createAbortError,
  createEmitter,
  linkAbortSignal,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";

export interface HedgeSpawnInfo {
  readonly policy: string;
  readonly hedgeIndex: number;
  readonly delayMs: number;
}

/** `hedge()` / `HedgePolicy` 配置选项（适用于幂等读操作的 P99 尾延迟优化）。 */
export interface HedgePolicyOptions extends ResilienceRuntimeHooks {
  /** 策略名称，默认 `"hedge"`。 */
  readonly name?: string;
  /** 发起下一次对冲尝试前的等待时间（毫秒，非负有限数）。 */
  readonly delayMs: number;
  /** 除主请求外最多发起的备份对冲次数（正整数），默认 `1`（总并发上限 `1 + maxHedges`）。 */
  readonly maxHedges?: number;
  /** 可选错误判定：若主请求在 `delayMs` 前失败且返回 `true`（默认 `true`），立即发起下一次对冲。 */
  readonly shouldHedgeError?: (error: unknown) => boolean;
  /** 每次发起备份对冲请求时触发的旁路回调。 */
  readonly onHedge?: (info: HedgeSpawnInfo) => void;
}

/**
 * 对冲请求策略（Tail at Scale）：
 * 主请求超过 `delayMs` 未完成时并发拉起备份尝试，首个成功即返回并立即 `abort` 其余慢请求，
 * 显著降低幂等查询的 P99 长尾延迟。
 */
export class HedgePolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "hedge" as const;

  readonly #delayMs: number;
  readonly #maxHedges: number;
  readonly #shouldHedgeError: (error: unknown) => boolean;
  readonly #onHedge: ((info: HedgeSpawnInfo) => void) | undefined;
  readonly #emitter: ResilienceEmitter;

  constructor(options: HedgePolicyOptions) {
    if (!isRecord(options)) {
      throw new ResilienceConfigurationError("HedgePolicy options must be an object.");
    }
    this.name = assertPolicyName(options.name, "hedge");
    this.#delayMs = assertNonNegativeFinite(options.delayMs, "delayMs");
    this.#maxHedges =
      options.maxHedges === undefined ? 1 : assertPositiveInteger(options.maxHedges, "maxHedges");
    this.#shouldHedgeError = options.shouldHedgeError ?? (() => true);
    this.#onHedge = options.onHedge;
    this.#emitter = createEmitter(options);
  }

  execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    if (typeof fn !== "function") {
      return Promise.reject(new ResilienceConfigurationError("execute() requires a function."));
    }
    const parentSignal = options?.signal;
    try {
      throwIfAborted(parentSignal);
    } catch (error) {
      return Promise.reject(error);
    }

    const totalAttempts = 1 + this.#maxHedges;
    const startedAt = this.#emitter.clock.now();

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let launched = 0;
      let completedFailures = 0;
      let lastError: unknown;
      let nextTimer: ReturnType<typeof setTimeout> | undefined;
      const attempts: Array<{ controller: AbortController; cleanup: () => void }> = [];

      const clearTimer = (): void => {
        if (nextTimer !== undefined) {
          clearTimeout(nextTimer);
          nextTimer = undefined;
        }
      };

      const abortAllExcept = (winnerIndex: number, reason: unknown): void => {
        for (let i = 0; i < attempts.length; i++) {
          const entry = attempts[i]!;
          entry.cleanup();
          if (i !== winnerIndex && !entry.controller.signal.aborted) {
            entry.controller.abort(reason);
          }
        }
      };

      const finishResolve = (winnerIndex: number, value: T): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        parentSignal?.removeEventListener("abort", onParentAbort);
        abortAllExcept(winnerIndex, createAbortError("Hedged attempt won by another invocation."));
        if (this.#emitter.hasObservers) {
          this.#emitter.observe({
            policy: this.name,
            kind: this.kind,
            outcome: "success",
            attempt: winnerIndex + 1,
            durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
            metadata: { launchedAttempts: launched },
          });
        }
        resolve(value);
      };

      const finishReject = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        parentSignal?.removeEventListener("abort", onParentAbort);
        abortAllExcept(-1, error);
        if (this.#emitter.hasObservers) {
          this.#emitter.observe({
            policy: this.name,
            kind: this.kind,
            outcome: "failure",
            attempt: launched,
            durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
            error,
          });
        }
        reject(error);
      };

      const onParentAbort = (): void => {
        finishReject(createAbortError(parentSignal?.reason));
      };
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });

      const scheduleNext = (): void => {
        clearTimer();
        if (settled || launched >= totalAttempts) return;
        nextTimer = setTimeout(() => {
          nextTimer = undefined;
          if (settled || launched >= totalAttempts) return;
          launchAttempt(true);
        }, this.#delayMs);
        nextTimer.unref?.();
      };

      const launchAttempt = (isHedge: boolean): void => {
        if (settled || launched >= totalAttempts) return;
        const attemptIndex = launched;
        launched += 1;

        if (isHedge) {
          const info: HedgeSpawnInfo = Object.freeze({
            policy: this.name,
            hedgeIndex: attemptIndex,
            delayMs: this.#delayMs,
          });
          if (this.#onHedge) {
            try {
              this.#onHedge(info);
            } catch {
              // 隔离旁路异常
            }
          }
          if (this.#emitter.hasEventBus) {
            this.#emitter.emitEvent(
              RESILIENCE_EVENTS.HedgeSpawned,
              info as unknown as Record<string, unknown>,
            );
          }
          if (this.#emitter.hasLogger) {
            this.#emitter.logDebug(
              `Resilience hedge "${this.name}" spawned attempt ${attemptIndex + 1}`,
              {
                event: RESILIENCE_EVENTS.HedgeSpawned,
                policy: this.name,
                hedgeIndex: attemptIndex,
                delayMs: this.#delayMs,
              },
            );
          }
          if (this.#emitter.hasObservers) {
            this.#emitter.observe({
              policy: this.name,
              kind: this.kind,
              outcome: "hedge",
              attempt: attemptIndex + 1,
              durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
              event: RESILIENCE_EVENTS.HedgeSpawned,
              metadata: { hedgeIndex: attemptIndex, delayMs: this.#delayMs },
            });
          }
        }

        const linked = linkAbortSignal(parentSignal);
        attempts.push(linked);
        const context: ResilienceContext = Object.freeze({
          signal: linked.controller.signal,
          attempt: attemptIndex + 1,
          policyName: this.name,
        });

        if (launched < totalAttempts) {
          scheduleNext();
        }

        let promise: Promise<T>;
        try {
          promise = Promise.resolve(fn(context));
        } catch (syncError) {
          promise = Promise.reject(syncError);
        }

        promise.then(
          (value) => {
            finishResolve(attemptIndex, value);
          },
          (error) => {
            if (settled) return;
            lastError = error;
            completedFailures += 1;

            if (parentSignal?.aborted) {
              finishReject(createAbortError(parentSignal.reason));
              return;
            }

            // 当前在途尝试全部失败时：若允许对冲且还有剩余对冲额度则立即拉起，否则直接失败
            if (completedFailures === launched) {
              if (launched < totalAttempts && this.#shouldHedgeError(error)) {
                clearTimer();
                launchAttempt(true);
              } else {
                finishReject(lastError);
              }
            }
          },
        );
      };

      launchAttempt(false);
    });
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        delayMs: this.#delayMs,
        maxHedges: this.#maxHedges,
      }),
    });
  }
}

/** 创建对冲请求策略。 */
export function hedge(options: HedgePolicyOptions): HedgePolicy {
  return new HedgePolicy(options);
}
