import type {
  ExecuteOptions,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import {
  CircuitOpenError,
  ResilienceClosedError,
  ResilienceConfigurationError,
  type CircuitState,
} from "../errors.ts";
import { RESILIENCE_EVENTS, type ResilienceCircuitStateEvent } from "../events.ts";
import {
  assertObject,
  assertPolicyName,
  assertPositiveFinite,
  assertPositiveInteger,
  assertUnitRate,
  createEmitter,
  getNeverAbortedSignal,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";

/** `circuitBreaker()` / `CircuitBreakerPolicy` 配置选项。 */
export interface CircuitBreakerOptions extends ResilienceRuntimeHooks {
  /** 策略名称，默认 `"circuit-breaker"`。 */
  readonly name?: string;
  /**
   * 连续失败熔断阈值。
   * 当未显式配置 `failureRateThreshold` 与 `slowCallRateThreshold` 时，默认 `5`。
   */
  readonly failureThreshold?: number;
  /** 时间滑动窗口内失败率阈值 `(0, 1]`（例如 `0.5` 表示 50% 失败即熔断）。 */
  readonly failureRateThreshold?: number;
  /** 滑动窗口时长（毫秒），默认 `10_000`。 */
  readonly windowMs?: number;
  /** 滑动窗口环形桶数量（1–100），默认 `10`。 */
  readonly bucketCount?: number;
  /** 启用比率判定（失败率/慢调用率）前的最小样本调用数，默认 `10`（防冷启动误触发）。 */
  readonly minimumCalls?: number;
  /** 慢调用耗时阈值（毫秒）；耗时 `>= slowCallDurationMs` 的调用计为慢调用。 */
  readonly slowCallDurationMs?: number;
  /** 慢调用率阈值 `(0, 1]`，需配合 `slowCallDurationMs` 使用。 */
  readonly slowCallRateThreshold?: number;
  /** 熔断打开后的冷却时长（毫秒），到期后自动进入 `half-open` 探测，默认 `30_000`。 */
  readonly openDurationMs?: number;
  /** `half-open` 状态允许同时放行的最大探测并发数，默认 `1`。 */
  readonly halfOpenMaxCalls?: number;
  /** `half-open` 状态连续成功多少次后恢复为 `closed`，默认 `1`。 */
  readonly halfOpenSuccessThreshold?: number;
  /** 自定义错误是否计为故障；默认忽略调用方 AbortError 与配置/关闭错误。 */
  readonly shouldTrip?: (error: unknown) => boolean;
  /** 可选返回值故障判定（例如 HTTP 5xx `Response` 计为故障）。 */
  readonly shouldTripResult?: (result: unknown) => boolean;
  /** 状态切换旁路回调（异常自动隔离）。 */
  readonly onStateChange?: (event: ResilienceCircuitStateEvent) => void;
}

export interface CircuitBreakerMetrics {
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly windowTotalCalls: number;
  readonly windowFailedCalls: number;
  readonly windowSlowCalls: number;
  readonly failureRate: number;
  readonly slowCallRate: number;
  readonly halfOpenInFlight: number;
  readonly halfOpenSuccesses: number;
  readonly openedAt: number | undefined;
}

interface WindowBucket {
  slot: number;
  total: number;
  failed: number;
  slow: number;
}

function defaultShouldTrip(error: unknown): boolean {
  if (error instanceof ResilienceConfigurationError || error instanceof ResilienceClosedError) {
    return false;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  ) {
    return false;
  }
  return true;
}

/**
 * 生产级熔断器：支持 `closed / open / half-open / isolated` 四态流转、
 * 连续失败计数、$O(1)$ 环形桶时间滑动窗口失败率与慢调用率检测，以及运维手动隔离与复位。
 */
export class CircuitBreakerPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "circuit-breaker" as const;

  readonly #failureThreshold: number | undefined;
  readonly #failureRateThreshold: number | undefined;
  readonly #slowCallDurationMs: number | undefined;
  readonly #slowCallRateThreshold: number | undefined;
  readonly #windowMs: number;
  readonly #bucketCount: number;
  readonly #bucketMs: number;
  readonly #minimumCalls: number;
  readonly #openDurationMs: number;
  readonly #halfOpenMaxCalls: number;
  readonly #halfOpenSuccessThreshold: number;
  readonly #shouldTrip: (error: unknown) => boolean;
  readonly #shouldTripResult: ((result: unknown) => boolean) | undefined;
  readonly #onStateChange: ((event: ResilienceCircuitStateEvent) => void) | undefined;
  readonly #emitter: ResilienceEmitter;
  readonly #buckets: WindowBucket[];

  #state: CircuitState = "closed";
  #openedAt: number | undefined;
  #consecutiveFailures = 0;
  #halfOpenInFlight = 0;
  #halfOpenSuccesses = 0;

  constructor(options: CircuitBreakerOptions = {}) {
    assertObject(options, "CircuitBreakerOptions must be an object.");
    this.name = assertPolicyName(options.name, "circuit-breaker");

    const hasRateRule =
      options.failureRateThreshold !== undefined || options.slowCallRateThreshold !== undefined;

    this.#failureThreshold =
      options.failureThreshold !== undefined
        ? assertPositiveInteger(options.failureThreshold, "failureThreshold")
        : hasRateRule
          ? undefined
          : 5;

    this.#failureRateThreshold =
      options.failureRateThreshold === undefined
        ? undefined
        : assertUnitRate(options.failureRateThreshold, "failureRateThreshold");

    if (options.slowCallRateThreshold !== undefined && options.slowCallDurationMs === undefined) {
      throw new ResilienceConfigurationError(
        "slowCallDurationMs is required when slowCallRateThreshold is configured.",
      );
    }
    this.#slowCallDurationMs =
      options.slowCallDurationMs === undefined
        ? undefined
        : assertPositiveFinite(options.slowCallDurationMs, "slowCallDurationMs");
    this.#slowCallRateThreshold =
      options.slowCallRateThreshold === undefined
        ? undefined
        : assertUnitRate(options.slowCallRateThreshold, "slowCallRateThreshold");

    this.#windowMs =
      options.windowMs === undefined ? 10_000 : assertPositiveFinite(options.windowMs, "windowMs");
    const bucketCount =
      options.bucketCount === undefined
        ? 10
        : assertPositiveInteger(options.bucketCount, "bucketCount");
    if (bucketCount > 100) {
      throw new ResilienceConfigurationError("CircuitBreaker bucketCount must be <= 100.");
    }
    this.#bucketCount = bucketCount;
    this.#bucketMs = Math.max(1, this.#windowMs / bucketCount);
    this.#minimumCalls =
      options.minimumCalls === undefined
        ? 10
        : assertPositiveInteger(options.minimumCalls, "minimumCalls");
    this.#openDurationMs =
      options.openDurationMs === undefined
        ? 30_000
        : assertPositiveFinite(options.openDurationMs, "openDurationMs");
    this.#halfOpenMaxCalls =
      options.halfOpenMaxCalls === undefined
        ? 1
        : assertPositiveInteger(options.halfOpenMaxCalls, "halfOpenMaxCalls");
    this.#halfOpenSuccessThreshold =
      options.halfOpenSuccessThreshold === undefined
        ? 1
        : assertPositiveInteger(options.halfOpenSuccessThreshold, "halfOpenSuccessThreshold");
    this.#shouldTrip = options.shouldTrip ?? defaultShouldTrip;
    this.#shouldTripResult = options.shouldTripResult;
    this.#onStateChange = options.onStateChange;
    this.#emitter = createEmitter(options);
    this.#buckets = Array.from({ length: bucketCount }, () => ({
      slot: -1,
      total: 0,
      failed: 0,
      slow: 0,
    }));
  }

  /** 读取当前熔断状态（若 `open` 冷却期已过会自动切换为 `half-open`）。 */
  get state(): CircuitState {
    this.#maybeAdvanceFromOpen(this.#emitter.clock.now());
    return this.#state;
  }

  /** 运维手动隔离：立即锁定在 `isolated` 状态拒绝所有请求，直到显式调用 `reset()`。 */
  isolate(): void {
    if (this.#state === "isolated") return;
    const from = this.#state;
    this.#state = "isolated";
    this.#openedAt = this.#emitter.clock.now();
    this.#halfOpenInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#transitionNotify(from, "isolated");
  }

  /** 运维手动复位：切回 `closed` 并清空滑动窗口与连续失败计数。 */
  reset(): void {
    const from = this.#state;
    this.#state = "closed";
    this.#openedAt = undefined;
    this.#consecutiveFailures = 0;
    this.#halfOpenInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#clearBuckets();
    if (from !== "closed") {
      this.#transitionNotify(from, "closed");
    }
  }

  /** 读取熔断器实时指标快照。 */
  metrics(): CircuitBreakerMetrics {
    const now = this.#emitter.clock.now();
    this.#maybeAdvanceFromOpen(now);
    const agg = this.#aggregateWindow(now);
    return Object.freeze({
      state: this.#state,
      consecutiveFailures: this.#consecutiveFailures,
      windowTotalCalls: agg.total,
      windowFailedCalls: agg.failed,
      windowSlowCalls: agg.slow,
      failureRate: agg.total === 0 ? 0 : agg.failed / agg.total,
      slowCallRate: agg.total === 0 ? 0 : agg.slow / agg.total,
      halfOpenInFlight: this.#halfOpenInFlight,
      halfOpenSuccesses: this.#halfOpenSuccesses,
      openedAt: this.#openedAt,
    });
  }

  snapshot(): ResiliencePolicySnapshot {
    const m = this.metrics();
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      state: m.state,
      metrics: m as unknown as Readonly<Record<string, unknown>>,
    });
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    if (typeof fn !== "function") {
      throw new ResilienceConfigurationError("execute() requires a function.");
    }
    const signal = options?.signal;
    throwIfAborted(signal);

    const now = this.#emitter.clock.now();
    this.#maybeAdvanceFromOpen(now);

    if (this.#state === "isolated") {
      this.#reject("isolated", this.#openDurationMs);
    }

    if (this.#state === "open") {
      const remaining = Math.max(0, (this.#openedAt ?? now) + this.#openDurationMs - now);
      this.#reject("open", remaining);
    }

    const isHalfOpenProbe = this.#state === "half-open";
    if (isHalfOpenProbe) {
      if (this.#halfOpenInFlight >= this.#halfOpenMaxCalls) {
        this.#reject("half-open", 0);
      }
      this.#halfOpenInFlight += 1;
    }

    const context: ResilienceContext = Object.freeze({
      signal: signal ?? getNeverAbortedSignal(),
      attempt: 1,
      policyName: this.name,
    });

    try {
      const result = await fn(context);
      const finishedAt = this.#emitter.clock.now();
      const durationMs = Math.max(0, finishedAt - now);
      const isSlow =
        this.#slowCallDurationMs !== undefined && durationMs >= this.#slowCallDurationMs;
      const resultTripped = this.#shouldTripResult !== undefined && this.#shouldTripResult(result);

      if (resultTripped) {
        this.#onCallFailure(finishedAt, isSlow, isHalfOpenProbe);
        if (this.#emitter.hasObservers) {
          this.#emitter.observe({
            policy: this.name,
            kind: this.kind,
            outcome: "failure",
            durationMs,
            metadata: { state: this.#state, slow: isSlow, resultTripped: true },
          });
        }
      } else {
        this.#onCallSuccess(finishedAt, isSlow, isHalfOpenProbe);
        if (this.#emitter.hasObservers) {
          this.#emitter.observe({
            policy: this.name,
            kind: this.kind,
            outcome: "success",
            durationMs,
            metadata: { state: this.#state, slow: isSlow },
          });
        }
      }
      return result;
    } catch (error) {
      const finishedAt = this.#emitter.clock.now();
      const durationMs = Math.max(0, finishedAt - now);
      const isSlow =
        this.#slowCallDurationMs !== undefined && durationMs >= this.#slowCallDurationMs;
      const tripped = !signal?.aborted && this.#shouldTrip(error);

      if (tripped) {
        this.#onCallFailure(finishedAt, isSlow, isHalfOpenProbe);
      } else if (isHalfOpenProbe) {
        // 非故障错误（如业务 4xx 或主动取消）释放半开探测槽位但不重新触发熔断
        this.#halfOpenInFlight = Math.max(0, this.#halfOpenInFlight - 1);
      }
      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "failure",
          durationMs,
          error,
          metadata: { state: this.#state, tripped },
        });
      }
      throw error;
    }
  }

  #maybeAdvanceFromOpen(now: number): void {
    if (this.#state !== "open" || this.#openedAt === undefined) return;
    if (now - this.#openedAt >= this.#openDurationMs) {
      const from = this.#state;
      this.#state = "half-open";
      this.#halfOpenInFlight = 0;
      this.#halfOpenSuccesses = 0;
      this.#transitionNotify(from, "half-open");
    }
  }

  #onCallSuccess(now: number, isSlow: boolean, wasHalfOpenProbe: boolean): void {
    if (wasHalfOpenProbe) {
      this.#halfOpenInFlight = Math.max(0, this.#halfOpenInFlight - 1);
      if (this.#state !== "half-open") return;
      if (isSlow && this.#slowCallRateThreshold !== undefined) {
        // 半开探测慢调用且启用慢调用熔断时视为探测未恢复
        this.#tripToOpen(now);
        return;
      }
      this.#halfOpenSuccesses += 1;
      if (this.#halfOpenSuccesses >= this.#halfOpenSuccessThreshold) {
        const from = this.#state;
        this.#state = "closed";
        this.#openedAt = undefined;
        this.#consecutiveFailures = 0;
        this.#halfOpenInFlight = 0;
        this.#halfOpenSuccesses = 0;
        this.#clearBuckets();
        this.#transitionNotify(from, "closed");
      }
      return;
    }

    if (this.#state !== "closed") return;
    this.#consecutiveFailures = 0;
    this.#recordBucket(now, false, isSlow);
    this.#evaluateClosedThresholds(now);
  }

  #onCallFailure(now: number, isSlow: boolean, wasHalfOpenProbe: boolean): void {
    if (wasHalfOpenProbe) {
      this.#halfOpenInFlight = Math.max(0, this.#halfOpenInFlight - 1);
      if (this.#state === "half-open") {
        this.#tripToOpen(now);
      }
      return;
    }

    if (this.#state !== "closed") return;
    this.#consecutiveFailures += 1;
    this.#recordBucket(now, true, isSlow);
    this.#evaluateClosedThresholds(now);
  }

  #evaluateClosedThresholds(now: number): void {
    if (this.#state !== "closed") return;
    if (
      this.#failureThreshold !== undefined &&
      this.#consecutiveFailures >= this.#failureThreshold
    ) {
      this.#tripToOpen(now);
      return;
    }

    if (this.#failureRateThreshold !== undefined || this.#slowCallRateThreshold !== undefined) {
      const agg = this.#aggregateWindow(now);
      if (agg.total < this.#minimumCalls) return;
      const failureRate = agg.failed / agg.total;
      const slowRate = agg.slow / agg.total;
      if (
        (this.#failureRateThreshold !== undefined && failureRate >= this.#failureRateThreshold) ||
        (this.#slowCallRateThreshold !== undefined && slowRate >= this.#slowCallRateThreshold)
      ) {
        this.#tripToOpen(now, failureRate, agg.total);
      }
    }
  }

  #tripToOpen(now: number, failureRate?: number, totalCalls?: number): void {
    const from = this.#state;
    this.#state = "open";
    this.#openedAt = now;
    this.#halfOpenInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#transitionNotify(from, "open", failureRate, totalCalls);
  }

  #reject(state: Exclude<CircuitState, "closed">, retryAfterMs: number): never {
    const error = new CircuitOpenError({
      state,
      retryAfterMs,
      policyName: this.name,
    });
    if (this.#emitter.hasEventBus) {
      this.#emitter.emitEvent(RESILIENCE_EVENTS.CircuitRejected, {
        policy: this.name,
        state,
        retryAfterMs,
      });
    }
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "rejected",
        durationMs: 0,
        event: RESILIENCE_EVENTS.CircuitRejected,
        metadata: { state, retryAfterMs },
        error,
      });
    }
    throw error;
  }

  #transitionNotify(
    from: CircuitState,
    to: CircuitState,
    failureRate?: number,
    totalCalls?: number,
  ): void {
    const eventName =
      to === "open"
        ? RESILIENCE_EVENTS.CircuitOpened
        : to === "half-open"
          ? RESILIENCE_EVENTS.CircuitHalfOpened
          : to === "isolated"
            ? RESILIENCE_EVENTS.CircuitIsolated
            : RESILIENCE_EVENTS.CircuitClosed;

    const payload: ResilienceCircuitStateEvent = Object.freeze({
      policy: this.name,
      from,
      to,
      ...(failureRate === undefined ? {} : { failureRate }),
      ...(totalCalls === undefined ? {} : { totalCalls }),
      ...(to === "open" ? { openDurationMs: this.#openDurationMs } : {}),
    });

    if (this.#onStateChange) {
      try {
        this.#onStateChange(payload);
      } catch {
        // 隔离旁路异常
      }
    }

    if (this.#emitter.hasEventBus) {
      this.#emitter.emitEvent(eventName, payload as unknown as Record<string, unknown>);
    }
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "state-change",
        durationMs: 0,
        event: eventName,
        metadata: payload as unknown as Readonly<Record<string, unknown>>,
      });
    }
    if (this.#emitter.hasLogger) {
      this.#emitter.logWarn(`Circuit breaker "${this.name}" transitioned ${from} -> ${to}`, {
        event: eventName,
        policy: this.name,
        from,
        to,
        ...(failureRate === undefined ? {} : { failureRate }),
        ...(totalCalls === undefined ? {} : { totalCalls }),
      });
    }
  }

  #recordBucket(now: number, failed: boolean, slow: boolean): void {
    const slot = Math.floor(now / this.#bucketMs);
    const index = ((slot % this.#bucketCount) + this.#bucketCount) % this.#bucketCount;
    const bucket = this.#buckets[index]!;
    if (bucket.slot !== slot) {
      bucket.slot = slot;
      bucket.total = 0;
      bucket.failed = 0;
      bucket.slow = 0;
    }
    bucket.total += 1;
    if (failed) bucket.failed += 1;
    if (slow) bucket.slow += 1;
  }

  #aggregateWindow(now: number): { total: number; failed: number; slow: number } {
    const nowSlot = Math.floor(now / this.#bucketMs);
    const oldestValidSlot = nowSlot - this.#bucketCount + 1;
    let total = 0;
    let failed = 0;
    let slow = 0;
    for (const bucket of this.#buckets) {
      if (bucket.slot >= oldestValidSlot && bucket.slot <= nowSlot) {
        total += bucket.total;
        failed += bucket.failed;
        slow += bucket.slow;
      }
    }
    return { total, failed, slow };
  }

  #clearBuckets(): void {
    for (const bucket of this.#buckets) {
      bucket.slot = -1;
      bucket.total = 0;
      bucket.failed = 0;
      bucket.slow = 0;
    }
  }
}

/** 创建熔断器策略。 */
export function circuitBreaker(options: CircuitBreakerOptions = {}): CircuitBreakerPolicy {
  return new CircuitBreakerPolicy(options);
}
