// @sunxjs/transform-ignore
import type { DependencyGraphSnapshot } from "@sunxjs/core";

export interface DevToolsTraceEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
  readonly requestId?: string;
}

export interface DevToolsLogEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly level: string;
  readonly message: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface DevToolsScheduleAdapter {
  list(): readonly unknown[] | Promise<readonly unknown[]>;
  trigger(id: string): unknown | Promise<unknown>;
}

export interface DevToolsLiveEvent {
  readonly kind: "trace" | "log";
  readonly entry: DevToolsTraceEntry | DevToolsLogEntry;
}

/** Bounded in-memory ring buffer storing recent HTTP traces and log entries for the dashboard. */
export class DevToolsCollector {
  readonly startedAt = Date.now();
  readonly #maxTraces: number;
  readonly #maxLogs: number;
  readonly #traces: DevToolsTraceEntry[] = [];
  readonly #logs: DevToolsLogEntry[] = [];
  readonly #listeners = new Set<(event: DevToolsLiveEvent) => void>();
  #nextTraceId = 1;
  #nextLogId = 1;
  #graphProvider: (() => DependencyGraphSnapshot | undefined) | undefined;
  #scheduler: DevToolsScheduleAdapter | undefined;

  constructor(options: { maxTraces?: number; maxLogs?: number } = {}) {
    this.#maxTraces = Math.max(10, options.maxTraces ?? 200);
    this.#maxLogs = Math.max(10, options.maxLogs ?? 200);
  }

  attachGraphProvider(fn: () => DependencyGraphSnapshot | undefined): void {
    this.#graphProvider = fn;
  }

  attachScheduler(adapter: DevToolsScheduleAdapter | undefined): void {
    this.#scheduler = adapter;
  }

  getGraph(): DependencyGraphSnapshot {
    return this.#graphProvider?.() ?? { modules: [], providers: [], edges: [] };
  }

  getScheduler(): DevToolsScheduleAdapter | undefined {
    return this.#scheduler;
  }

  recordTrace(input: Omit<DevToolsTraceEntry, "id" | "timestamp">): DevToolsTraceEntry {
    const entry: DevToolsTraceEntry = {
      id: this.#nextTraceId++,
      timestamp: new Date().toISOString(),
      method: input.method,
      path: input.path,
      status: input.status,
      durationMs: Number(input.durationMs.toFixed(2)),
      ...(input.requestId ? { requestId: input.requestId } : {}),
    };
    this.#traces.push(entry);
    if (this.#traces.length > this.#maxTraces) {
      this.#traces.splice(0, this.#traces.length - this.#maxTraces);
    }
    this.#emit({ kind: "trace", entry });
    return entry;
  }

  recordLog(
    level: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): DevToolsLogEntry {
    const entry: DevToolsLogEntry = {
      id: this.#nextLogId++,
      timestamp: new Date().toISOString(),
      level,
      message,
      ...(context ? { context } : {}),
    };
    this.#logs.push(entry);
    if (this.#logs.length > this.#maxLogs) {
      this.#logs.splice(0, this.#logs.length - this.#maxLogs);
    }
    this.#emit({ kind: "log", entry });
    return entry;
  }

  traces(): readonly DevToolsTraceEntry[] {
    return [...this.#traces].reverse();
  }

  logs(): readonly DevToolsLogEntry[] {
    return [...this.#logs].reverse();
  }

  latencyStats(): { count: number; p50Ms: number; p95Ms: number; errorCount: number } {
    if (this.#traces.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, errorCount: 0 };
    const durations = this.#traces.map((t) => t.durationMs).sort((a, b) => a - b);
    const p = (ratio: number) =>
      durations[Math.min(durations.length - 1, Math.floor(durations.length * ratio))] ?? 0;
    const errorCount = this.#traces.filter((t) => t.status >= 400).length;
    return { count: durations.length, p50Ms: p(0.5), p95Ms: p(0.95), errorCount };
  }

  subscribe(listener: (event: DevToolsLiveEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: DevToolsLiveEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
