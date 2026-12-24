import type { EventBus, Logger } from "@sunxjs/core";
import type { QueueObservation, QueueObserver } from "../contracts.ts";
import { QueueConfigurationError } from "../errors.ts";
import { TELEMETRY_SOURCE } from "./types.ts";
import { isArray, isFunc } from "@sunxjs/core/internal";

/**
 * 隔离的队列观测、事件发布与结构化日志旁路组件。
 * 所有监听器、观测器及日志器故障均在此捕获，绝不影响任务主流程。
 */
export class QueueTelemetry {
  readonly #events: EventBus;
  readonly #observers: QueueObserver[];
  readonly #logger: Logger;
  #telemetrySources: Set<unknown> | undefined;

  constructor(events: EventBus, observers: readonly QueueObserver[], logger: Logger) {
    this.#events = events;
    this.#observers = [...observers];
    this.#logger = logger;
  }

  get hasObservers(): boolean {
    return this.#observers.length > 0;
  }

  get isDebugEnabled(): boolean {
    return this.#logger.level === "debug";
  }

  /** 向 Core `EventBus` 发布冻结负载，彻底隔离同步与异步监听器异常。 */
  emit(event: string, payload: Record<string, unknown>): void {
    const frozen = Object.freeze(payload);
    try {
      const output: unknown = this.#events.emit(event, frozen);
      if (output && isFunc((output as Promise<unknown>).catch)) {
        void (output as Promise<unknown>).catch((cause) => {
          this.logError(
            "queue.event.listenerFailed",
            `Event listener for "${event}" rejected.`,
            cause,
            { eventName: event },
          );
        });
      }
    } catch (cause) {
      this.logError("queue.event.listenerFailed", `Event listener for "${event}" threw.`, cause, {
        eventName: event,
      });
    }
  }

  /** 向所有 `QueueObserver` 报告观测事实，彻底隔离同步与异步异常。 */
  observe(observation: QueueObservation): void {
    if (this.#observers.length === 0) return;
    const frozen = Object.freeze(observation);
    for (const observer of this.#observers) {
      try {
        const result = observer.record(frozen);
        if (result && isFunc((result as Promise<unknown>).catch)) {
          void (result as Promise<unknown>).catch((cause) => {
            this.logError(
              "queue.observer.failed",
              "QueueObserver rejected asynchronously.",
              cause,
              { queue: observation.queue, jobId: observation.jobId, kind: observation.kind },
            );
          });
        }
      } catch (cause) {
        this.logError("queue.observer.failed", "QueueObserver threw synchronously.", cause, {
          queue: observation.queue,
          jobId: observation.jobId,
          kind: observation.kind,
        });
      }
    }
  }

  /** 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `QueueObserver`，按 source 去重。 */
  attach(observer: QueueObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      isArray(observer) ||
      !isFunc(observer.record)
    ) {
      throw new QueueConfigurationError("Queue observer must implement record(observation).");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureSources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  logDebug(event: string, message: string, context: Record<string, unknown>): void {
    if (!this.isDebugEnabled) return;
    try {
      this.#logger.debug(message, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  logInfo(event: string, message: string, context: Record<string, unknown>): void {
    try {
      this.#logger.info(message, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  logWarn(event: string, message: string, context: Record<string, unknown>): void {
    try {
      this.#logger.warn(message, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  logError(event: string, message: string, error: unknown, context: Record<string, unknown>): void {
    try {
      this.#logger.error(message, error, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  #ensureSources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#observers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }
}
