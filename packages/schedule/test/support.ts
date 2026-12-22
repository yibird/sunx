import {
  createEventBus,
  createLogger,
  type EventBus,
  type Logger,
  type ModuleRegistry,
} from "@sunxjs/core";
import { normalizeScheduleModuleOptions } from "../src/options/module.ts";
import { type ScheduleModuleOptions } from "../src/options/types.ts";
import type { Clock, ClockTimer, EngineHandle, ScheduleEngine } from "../src/engine.ts";
import { Scheduler } from "../src/scheduler/index.ts";
import type { NormalizedScheduleDefinition } from "../src/types.ts";

interface TimerRecord {
  at: number;
  readonly callback: () => void;
  readonly interval?: number;
}

export interface TestTimer extends ClockTimer {
  readonly id: number;
}

export class ManualClock implements Clock {
  #now = 1_700_000_000_000;
  #mono = 0;
  #nextId = 1;
  readonly #timers = new Map<number, TimerRecord>();

  now(): number {
    return this.#now;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, milliseconds: number): ClockTimer {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + milliseconds, callback });
    return { id, unref() {} } as TestTimer;
  }

  clearTimeout(timer: ClockTimer): void {
    this.#timers.delete((timer as TestTimer).id);
  }

  setInterval(callback: () => void, milliseconds: number): ClockTimer {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + milliseconds, callback, interval: milliseconds });
    return { id, unref() {} } as TestTimer;
  }

  clearInterval(timer: ClockTimer): void {
    this.#timers.delete((timer as TestTimer).id);
  }

  get pendingTimers(): number {
    return this.#timers.size;
  }

  advance(milliseconds: number): void {
    const target = this.#now + milliseconds;
    for (;;) {
      let nextId: number | undefined;
      let next: TimerRecord | undefined;
      for (const [id, record] of this.#timers) {
        if (record.at > target) continue;
        if (next === undefined || record.at < next.at) {
          next = record;
          nextId = id;
        }
      }
      if (next === undefined || nextId === undefined) break;
      const elapsed = next.at - this.#now;
      this.#now = next.at;
      this.#mono += Math.max(0, elapsed);
      if (next.interval === undefined) this.#timers.delete(nextId);
      else next.at += next.interval;
      next.callback();
    }
    const remaining = target - this.#now;
    this.#now = target;
    this.#mono += Math.max(0, remaining);
  }
}

interface FakeArmState {
  readonly id: string;
  readonly definition: NormalizedScheduleDefinition;
  readonly onTick: (scheduledAt: number) => void;
  handle: EngineHandle;
  cancelled: boolean;
  next: number | undefined;
}

export interface FakeEngineOptions {
  readonly nextOffset?: number;
  readonly armError?: Error;
  readonly cancelError?: Error;
}

export class FakeEngine implements ScheduleEngine {
  readonly clock: Clock;
  readonly options: FakeEngineOptions;
  readonly arms: FakeArmState[] = [];
  armCount = 0;
  cancelCount = 0;
  readonly #active = new Map<string, FakeArmState>();

  constructor(clock: Clock, options: FakeEngineOptions = {}) {
    this.clock = clock;
    this.options = options;
  }

  arm(
    definition: NormalizedScheduleDefinition,
    onTick: (scheduledAt: number) => void,
  ): EngineHandle {
    if (this.options.armError) throw this.options.armError;
    const offset =
      this.options.nextOffset ??
      (definition.kind === "once"
        ? definition.delay
        : definition.kind === "interval"
          ? definition.milliseconds
          : 60_000);
    const state: FakeArmState = {
      id: definition.id,
      definition,
      onTick,
      cancelled: false,
      next: this.clock.now() + offset,
      handle: undefined!,
    };
    state.handle = {
      nextRunAt: () => (state.cancelled ? undefined : state.next),
      cancel: () => {
        if (state.cancelled) return;
        state.cancelled = true;
        state.next = undefined;
        this.cancelCount++;
        if (this.#active.get(state.id) === state) this.#active.delete(state.id);
        if (this.options.cancelError) throw this.options.cancelError;
      },
    };
    this.#active.set(state.id, state);
    this.arms.push(state);
    this.armCount++;
    return state.handle;
  }

  tick(id: string, scheduledAt = this.clock.now()): void {
    const state = this.#active.get(id);
    if (!state || state.cancelled) return;
    state.next = this.clock.now() + (this.options.nextOffset ?? 60_000);
    state.onTick(scheduledAt);
  }

  isArmed(id: string): boolean {
    const state = this.#active.get(id);
    return state !== undefined && !state.cancelled;
  }

  latest(id: string): FakeArmState | undefined {
    for (let index = this.arms.length - 1; index >= 0; index--) {
      const state = this.arms[index]!;
      if (state.id === id) return state;
    }
    return undefined;
  }
}

export const unusedModules: ModuleRegistry = {
  module() {
    throw new Error("Module registry is not available in this test.");
  },
  classProviders() {
    return Object.freeze([]);
  },
};

export interface CapturedLog {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly error?: unknown;
  readonly context?: Readonly<Record<string, unknown>>;
}

export function captureLogger(): { logger: Logger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const logger = createLogger({
    level: "debug",
    console: {
      debug(message, ...rest) {
        logs.push({
          level: "debug",
          message,
          context: rest[0] as Readonly<Record<string, unknown>> | undefined,
        });
      },
      info(message, ...rest) {
        logs.push({
          level: "info",
          message,
          context: rest[0] as Readonly<Record<string, unknown>> | undefined,
        });
      },
      warn(message, ...rest) {
        logs.push({
          level: "warn",
          message,
          context: rest[0] as Readonly<Record<string, unknown>> | undefined,
        });
      },
      error(message, ...rest) {
        logs.push({
          level: "error",
          message,
          error: (rest[0] as Record<string, unknown> | undefined)?.error,
          context: rest[0] as Readonly<Record<string, unknown>> | undefined,
        });
      },
    },
  });
  return { logger, logs };
}

export const silentLogger = createLogger({ level: "silent" });

export interface SchedulerHarness {
  readonly scheduler: Scheduler;
  readonly clock: ManualClock;
  readonly engine: FakeEngine;
  readonly events: EventBus;
  readonly logger: Logger;
}

export function makeScheduler(
  options: ScheduleModuleOptions = {},
  overrides: Partial<Omit<SchedulerHarness, "scheduler">> & {
    readonly engineOptions?: FakeEngineOptions;
  } = {},
): SchedulerHarness {
  const clock = overrides.clock ?? new ManualClock();
  const engine = overrides.engine ?? new FakeEngine(clock, overrides.engineOptions);
  const logger = overrides.logger ?? silentLogger;
  const events = overrides.events ?? createEventBus();
  const scheduler = new Scheduler(
    normalizeScheduleModuleOptions(options),
    unusedModules,
    logger,
    events,
    { clock, engine },
  );
  return { scheduler, clock, engine, events, logger };
}

export function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
