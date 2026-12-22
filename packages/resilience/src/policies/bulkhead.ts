import { isRecord } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import {
  BulkheadRejectedError,
  ResilienceClosedError,
  ResilienceConfigurationError,
} from "../errors.ts";
import { RESILIENCE_EVENTS } from "../events.ts";
import {
  assertNonNegativeInteger,
  assertPolicyName,
  assertPositiveFinite,
  assertPositiveInteger,
  createAbortError,
  createEmitter,
  getNeverAbortedSignal,
  throwIfAborted,
  type ResilienceEmitter,
} from "../internal/utils.ts";

/** `bulkhead()` / `BulkheadPolicy` 配置选项。 */
export interface BulkheadPolicyOptions extends ResilienceRuntimeHooks {
  /** 策略名称，默认 `"bulkhead"`。 */
  readonly name?: string;
  /** 允许同时执行的最大并发数（正整数）。 */
  readonly maxConcurrent: number;
  /** 槽位占满时允许排队的最大等待数（非负整数，默认 `0` 即立即拒绝）。 */
  readonly maxQueue?: number;
  /** 可选队列最大等待超时（毫秒），超时后自动移出队列并抛出 `BulkheadRejectedError`。 */
  readonly queueTimeoutMs?: number;
}

export interface BulkheadStats {
  readonly active: number;
  readonly queued: number;
  readonly maxConcurrent: number;
  readonly maxQueue: number;
  readonly availableSlots: number;
  readonly availableQueue: number;
}

interface QueuedWaiter {
  settled: boolean;
  inQueue: boolean;
  prev: QueuedWaiter | undefined;
  next: QueuedWaiter | undefined;
  grant(): void;
  fail(error: unknown): void;
  cleanup(): void;
}

/**
 * 舱壁隔离策略（并发信号量 + O(1) 侵入式双向链表 FIFO 队列）：
 * 隔离慢依赖对主线程/连接池的并发占用，支持队列超时、`AbortSignal` 即时出队与优雅销毁。
 */
export class BulkheadPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "bulkhead" as const;

  readonly #maxConcurrent: number;
  readonly #maxQueue: number;
  readonly #queueTimeoutMs: number | undefined;
  readonly #emitter: ResilienceEmitter;
  #head: QueuedWaiter | undefined;
  #tail: QueuedWaiter | undefined;
  #queued = 0;

  #active = 0;
  #disposed = false;

  constructor(options: BulkheadPolicyOptions) {
    if (!isRecord(options)) {
      throw new ResilienceConfigurationError("BulkheadPolicy options must be an object.");
    }
    this.name = assertPolicyName(options.name, "bulkhead");
    this.#maxConcurrent = assertPositiveInteger(options.maxConcurrent, "maxConcurrent");
    this.#maxQueue =
      options.maxQueue === undefined ? 0 : assertNonNegativeInteger(options.maxQueue, "maxQueue");
    this.#queueTimeoutMs =
      options.queueTimeoutMs === undefined
        ? undefined
        : assertPositiveFinite(options.queueTimeoutMs, "queueTimeoutMs");
    this.#emitter = createEmitter(options);
  }

  /** 当前允许排队的最大等待数（供 HTTP 中间件判断是否需要协作取消信号）。 */
  get maxQueue(): number {
    return this.#maxQueue;
  }

  /** 读取当前并发槽位与等待队列实时统计。 */
  stats(): BulkheadStats {
    return Object.freeze({
      active: this.#active,
      queued: this.#queued,
      maxConcurrent: this.#maxConcurrent,
      maxQueue: this.#maxQueue,
      availableSlots: Math.max(0, this.#maxConcurrent - this.#active),
      availableQueue: Math.max(0, this.#maxQueue - this.#queued),
    });
  }

  snapshot(): ResiliencePolicySnapshot {
    const s = this.stats();
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: s as unknown as Readonly<Record<string, unknown>>,
    });
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    if (typeof fn !== "function") {
      throw new ResilienceConfigurationError("execute() requires a function.");
    }
    if (this.#disposed) {
      throw new ResilienceClosedError(`Bulkhead "${this.name}" is disposed.`);
    }
    const signal = options?.signal;
    throwIfAborted(signal);

    await this.#acquire(signal);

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
          durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
        });
      }
      return result;
    } catch (error) {
      if (this.#emitter.hasObservers) {
        this.#emitter.observe({
          policy: this.name,
          kind: this.kind,
          outcome: "failure",
          durationMs: Math.max(0, this.#emitter.clock.now() - startedAt),
          error,
        });
      }
      throw error;
    } finally {
      this.#release();
    }
  }

  /** 幂等销毁：拒绝所有排队等待者并清理定时器与取消监听。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    while (this.#head !== undefined) {
      const waiter = this.#dequeue()!;
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanup();
      waiter.fail(
        new BulkheadRejectedError({
          maxConcurrent: this.#maxConcurrent,
          maxQueue: this.#maxQueue,
          policyName: this.name,
          reason: "disposed",
        }),
      );
    }
  }

  #enqueue(waiter: QueuedWaiter): void {
    waiter.inQueue = true;
    waiter.prev = this.#tail;
    waiter.next = undefined;
    if (this.#tail !== undefined) {
      this.#tail.next = waiter;
    } else {
      this.#head = waiter;
    }
    this.#tail = waiter;
    this.#queued += 1;
  }

  #remove(waiter: QueuedWaiter): void {
    if (!waiter.inQueue) return;
    waiter.inQueue = false;
    const prev = waiter.prev;
    const next = waiter.next;
    if (prev !== undefined) {
      prev.next = next;
    } else {
      this.#head = next;
    }
    if (next !== undefined) {
      next.prev = prev;
    } else {
      this.#tail = prev;
    }
    waiter.prev = undefined;
    waiter.next = undefined;
    this.#queued -= 1;
  }

  #dequeue(): QueuedWaiter | undefined {
    const head = this.#head;
    if (head === undefined) return undefined;
    this.#remove(head);
    return head;
  }

  #acquire(signal?: AbortSignal): Promise<void> {
    if (this.#active < this.#maxConcurrent) {
      this.#active += 1;
      return Promise.resolve();
    }

    if (this.#queued >= this.#maxQueue) {
      const error = new BulkheadRejectedError({
        maxConcurrent: this.#maxConcurrent,
        maxQueue: this.#maxQueue,
        policyName: this.name,
        reason: "capacity",
      });
      this.#notifyRejection("capacity", error);
      return Promise.reject(error);
    }

    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.#remove(waiter);
        waiter.cleanup();
        reject(createAbortError(signal?.reason));
      };

      const waiter: QueuedWaiter = {
        settled: false,
        inQueue: false,
        prev: undefined,
        next: undefined,
        grant: () => {
          waiter.cleanup();
          resolve();
        },
        fail: (error) => {
          waiter.cleanup();
          reject(error);
        },
        cleanup: () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          signal?.removeEventListener("abort", onAbort);
        },
      };

      if (this.#queueTimeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.#remove(waiter);
          waiter.cleanup();
          const error = new BulkheadRejectedError({
            maxConcurrent: this.#maxConcurrent,
            maxQueue: this.#maxQueue,
            policyName: this.name,
            reason: "queue-timeout",
          });
          this.#notifyRejection("queue-timeout", error);
          reject(error);
        }, this.#queueTimeoutMs);
        timer.unref?.();
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      this.#enqueue(waiter);
    });
  }

  #release(): void {
    while (this.#head !== undefined) {
      const next = this.#dequeue()!;
      if (next.settled) continue;
      next.settled = true;
      // 直接交接当前活跃槽位，避免并发竞争抢占
      next.grant();
      return;
    }
    this.#active = Math.max(0, this.#active - 1);
  }

  #notifyRejection(
    reason: "capacity" | "queue-timeout" | "disposed",
    error: BulkheadRejectedError,
  ): void {
    if (this.#emitter.hasEventBus) {
      this.#emitter.emitEvent(RESILIENCE_EVENTS.BulkheadRejected, {
        policy: this.name,
        active: this.#active,
        queued: this.#queued,
        maxConcurrent: this.#maxConcurrent,
        maxQueue: this.#maxQueue,
        reason,
      });
    }
    if (this.#emitter.hasObservers) {
      this.#emitter.observe({
        policy: this.name,
        kind: this.kind,
        outcome: "rejected",
        durationMs: 0,
        event: RESILIENCE_EVENTS.BulkheadRejected,
        metadata: {
          active: this.#active,
          queued: this.#queued,
          maxConcurrent: this.#maxConcurrent,
          maxQueue: this.#maxQueue,
          reason,
        },
        error,
      });
    }
    if (this.#emitter.hasLogger) {
      this.#emitter.logWarn(`Bulkhead "${this.name}" rejected execution (${reason})`, {
        event: RESILIENCE_EVENTS.BulkheadRejected,
        policy: this.name,
        active: this.#active,
        queued: this.#queued,
        maxConcurrent: this.#maxConcurrent,
        maxQueue: this.#maxQueue,
        reason,
      });
    }
  }
}

/** 创建舱壁并发隔离策略。 */
export function bulkhead(options: BulkheadPolicyOptions): BulkheadPolicy {
  return new BulkheadPolicy(options);
}
