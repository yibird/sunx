import { isPromiseLike } from "@sunxjs/core/internal";
import type {
  CacheObservation,
  CacheObserver,
  CacheOperation,
  CacheOperationOutcome,
} from "../contracts.ts";
import { CacheConfigurationError } from "../errors.ts";
import { outcomeSuccess, TELEMETRY_SOURCE } from "./utils.ts";

export class CacheTelemetry {
  readonly #observers: CacheObserver[];
  #telemetrySources: Set<unknown> | undefined;

  constructor(observers: readonly CacheObserver[]) {
    this.#observers = [...observers];
  }

  get enabled(): boolean {
    return this.#observers.length > 0;
  }

  attach(observer: CacheObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onOperation !== "function"
    ) {
      throw new CacheConfigurationError("Cache observer must implement onOperation().");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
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

  report(
    operation: CacheOperation,
    outcome: CacheOperationOutcome,
    startedAt: number,
    error?: unknown,
  ): void {
    const observers = this.#observers;
    if (observers.length === 0) return;
    const observation: CacheObservation = Object.freeze({
      operation,
      outcome,
      durationMs: Math.max(0, performance.now() - startedAt),
      ...(error === undefined ? {} : { error }),
    });
    for (let i = 0; i < observers.length; i++) {
      try {
        const result: unknown = observers[i]!.onOperation!(observation);
        if (isPromiseLike(result)) {
          Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 忽略单个观测器同步异常，保障其余观测器与主路径稳定。
      }
    }
  }

  run<T>(
    operation: CacheOperation,
    run: () => Promise<T>,
    outcome: (value: T) => CacheOperationOutcome = outcomeSuccess,
  ): Promise<T> {
    if (this.#observers.length === 0) return run();
    return this.#runObserved(operation, run, outcome);
  }

  async #runObserved<T>(
    operation: CacheOperation,
    run: () => Promise<T>,
    outcome: (value: T) => CacheOperationOutcome,
  ): Promise<T> {
    const startedAt = performance.now();
    try {
      const value = await run();
      this.report(operation, outcome(value), startedAt);
      return value;
    } catch (error) {
      this.report(operation, "error", startedAt, error);
      throw error;
    }
  }
}
