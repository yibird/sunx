import type { EventBus, LogContext, Logger } from "@sunxjs/core";
import type {
  ResilienceClock,
  ResilienceObservation,
  ResilienceObserver,
  ResilienceRuntimeHooks,
} from "../contracts.ts";
import { systemResilienceClock } from "../contracts.ts";
import { ResilienceConfigurationError } from "../errors.ts";
import type { ResilienceEventName } from "../events.ts";

/** 运行期只读聚合发射器：安全隔离 Logger、EventBus 与多个 ResilienceObserver。 */
export interface ResilienceEmitter {
  readonly clock: ResilienceClock;
  readonly hasObservers: boolean;
  readonly hasEventBus: boolean;
  readonly hasLogger: boolean;
  emitEvent(event: ResilienceEventName, payload: Readonly<Record<string, unknown>>): void;
  observe(observation: ResilienceObservation): void;
  logDebug(message: string, context: LogContext): void;
  logWarn(message: string, context: LogContext): void;
  logError(message: string, error: unknown, context: LogContext): void;
}

const NEVER_ABORTED_SIGNAL = new AbortController().signal;

export function getNeverAbortedSignal(): AbortSignal {
  return NEVER_ABORTED_SIGNAL;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验参数为普通对象且不破坏调用方已有的静态类型窄化。 */
export function assertObject(value: unknown, message: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ResilienceConfigurationError(message);
  }
}

export function assertPositiveFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ResilienceConfigurationError(`${label} must be a positive finite number.`);
  }
  return value;
}

export function assertNonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ResilienceConfigurationError(`${label} must be a non-negative finite number.`);
  }
  return value;
}

export function assertPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new ResilienceConfigurationError(`${label} must be a positive integer.`);
  }
  return value;
}

export function assertNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ResilienceConfigurationError(`${label} must be a non-negative integer.`);
  }
  return value;
}

export function assertUnitRate(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new ResilienceConfigurationError(`${label} must be a finite number in (0, 1].`);
  }
  return value;
}

export function assertPolicyName(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ResilienceConfigurationError("Policy name must be a non-empty string.");
  }
  return value.trim();
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "The operation was aborted.",
  );
  err.name = "AbortError";
  return err;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
}

/** 静默吞掉旁路或孤立 Promise 的异步拒绝，避免触发未处理拒绝崩溃。 */
export function silenceRejection(value: unknown): void {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  ) {
    void Promise.resolve(value).catch(() => undefined);
  }
}

/** 构造子 AbortController 并挂接父信号；返回解绑清理函数确保零监听泄漏。 */
export function linkAbortSignal(parent?: AbortSignal): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  if (!parent) {
    return { controller, cleanup: () => undefined };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => undefined };
  }
  const onAbort = (): void => {
    controller.abort(parent.reason);
  };
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => {
      parent.removeEventListener("abort", onAbort);
    },
  };
}

/** 支持 `AbortSignal` 的定时器休眠；定时器自动 `.unref?.()` 不阻塞进程优雅退出。 */
export function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function collectObservers(hooks?: ResilienceRuntimeHooks): readonly ResilienceObserver[] {
  const list: ResilienceObserver[] = [];
  if (hooks?.observer) list.push(hooks.observer);
  if (hooks?.observers) {
    for (const obs of hooks.observers) {
      if (obs) list.push(obs);
    }
  }
  return list;
}

/** @internal 标识由 `ResilienceRegistry` 动态转发的旁路观测器，无活跃观测器时保持零开销。 */
export const DYNAMIC_OBSERVER_ACTIVE = Symbol.for("sunx.resilience.dynamicObserverActive");

type DynamicResilienceObserver = ResilienceObserver & {
  [DYNAMIC_OBSERVER_ACTIVE]?: () => boolean;
};

function isDynamicActive(obs: DynamicResilienceObserver): boolean {
  const check = obs[DYNAMIC_OBSERVER_ACTIVE];
  return typeof check === "function" ? check() : true;
}

/** 创建旁路异常全隔离的发射器。 */
export function createEmitter(hooks?: ResilienceRuntimeHooks): ResilienceEmitter {
  const logger: Logger | undefined = hooks?.logger;
  const eventBus: EventBus | undefined = hooks?.eventBus;
  const observers = collectObservers(hooks) as DynamicResilienceObserver[];
  const clock: ResilienceClock = hooks?.clock ?? systemResilienceClock;
  const hasStaticObservers = observers.some(
    (obs) => typeof obs[DYNAMIC_OBSERVER_ACTIVE] !== "function",
  );
  const dynamicObservers = observers.filter(
    (obs) => typeof obs[DYNAMIC_OBSERVER_ACTIVE] === "function",
  );
  const hasActiveObserver = (): boolean =>
    hasStaticObservers || dynamicObservers.some((obs) => isDynamicActive(obs));

  const emitter: ResilienceEmitter = {
    clock,
    hasObservers: hasStaticObservers,
    hasEventBus: eventBus !== undefined,
    hasLogger: logger !== undefined,
    emitEvent(event, payload) {
      if (!eventBus) return;
      try {
        const frozen = Object.freeze({ ...payload });
        silenceRejection(eventBus.emit(event, frozen));
      } catch {
        // 隔离 EventBus 监听器异常
      }
    },
    observe(observation) {
      if (!hasActiveObserver()) return;
      const frozen = Object.freeze(observation);
      for (const observer of observers) {
        if (!isDynamicActive(observer)) continue;
        try {
          silenceRejection(observer.onObservation(frozen));
        } catch {
          // 隔离观测器同步异常
        }
      }
    },
    logDebug(message, context) {
      if (!logger) return;
      try {
        logger.debug(message, context);
      } catch {
        // 隔离日志异常
      }
    },
    logWarn(message, context) {
      if (!logger) return;
      try {
        logger.warn(message, context);
      } catch {
        // 隔离日志异常
      }
    },
    logError(message, error, context) {
      if (!logger) return;
      try {
        logger.error(message, error, context);
      } catch {
        // 隔离日志异常
      }
    },
  };
  if (dynamicObservers.length > 0 && !hasStaticObservers) {
    Object.defineProperty(emitter, "hasObservers", {
      get: hasActiveObserver,
      enumerable: true,
    });
  }
  return emitter;
}

/** 将 `ResilienceRuntimeHooks` 与外部默认 hooks 合并（策略自带配置优先，observers 合并）。 */
export function mergeRuntimeHooks(
  base?: ResilienceRuntimeHooks,
  override?: ResilienceRuntimeHooks,
): ResilienceRuntimeHooks {
  if (!base && !override) return {};
  const mergedObservers: ResilienceObserver[] = [
    ...collectObservers(base),
    ...collectObservers(override),
  ];
  return {
    logger: override?.logger ?? base?.logger,
    eventBus: override?.eventBus ?? base?.eventBus,
    clock: override?.clock ?? base?.clock,
    ...(mergedObservers.length > 0 ? { observers: mergedObservers } : {}),
  };
}
