import {
  packageLogger,
  type Disposable,
  type EventBus,
  type Logger,
  type ModuleRegistry,
  type OnApplicationBootstrap,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type { CronExpression } from "../decorators.ts";
import {
  BunScheduleEngine,
  systemClock,
  type Clock,
  type EngineHandle,
  type ScheduleEngine,
} from "../engine.ts";
import {
  DuplicateScheduleError,
  ScheduleConfigurationError,
  ScheduleDefinitionError,
  ScheduleError,
  ScheduleFinishedError,
  ScheduleLimitError,
  ScheduleNotFoundError,
  ScheduleStoppedError,
} from "../errors.ts";
import { SCHEDULE_EVENTS } from "../events.ts";
import { abortReason, freezeStats, waitForRuns } from "../execution.ts";
import { assertAbortRunningOptions, normalizeStopOptions } from "../options/shutdown.ts";
import { normalizeScheduleDefinition } from "../options/definition.ts";
import type {
  NormalizedScheduleModuleOptions,
  PauseScheduleOptions,
  RemoveScheduleOptions,
  StopOptions,
} from "../options/types.ts";
import type {
  CronScheduleDefinition,
  IntervalScheduleDefinition,
  NormalizedScheduleDefinition,
  OnceScheduleDefinition,
  ScheduleDefinition,
  ScheduleRunResult,
  ScheduleSnapshot,
  ScheduleSource,
  ScheduleStats,
  ScheduleStatus,
  ScheduleTask,
  SchedulerState,
} from "../types.ts";
import { ScheduleExecution } from "./execution.ts";
import { discoverScheduleCandidates } from "./discovery.ts";
import {
  deferred,
  newStats,
  TELEMETRY_ATTACH,
  TELEMETRY_SOURCE,
  type ActiveRun,
  type EntryRuntime,
  type SchedulerInternals,
} from "./types.ts";
import { isFunc } from "@sunxjs/core/internal";

/**
 * 进程内任务调度器。
 * 声明式发现逻辑位于 `./discovery.ts`，锁与拦截器包装执行逻辑位于 `./runner.ts`。
 */
export class Scheduler
  implements
    OnApplicationBootstrap,
    OnApplicationReady,
    OnApplicationShutdown,
    OnModuleDestroy,
    Disposable,
    AsyncDisposable
{
  readonly #execution: ScheduleExecution;

  readonly #options: NormalizedScheduleModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #events: EventBus;
  readonly #clock: Clock;
  readonly #engine: ScheduleEngine;
  readonly #logger: Logger;
  readonly #entries = new Map<string, EntryRuntime>();
  /** 已进入终态且无在途执行的动态 Once 条目 ID（FIFO 淘汰索引）。 */
  readonly #completedDynamicOnce = new Set<string>();
  /** 调度器级活动执行集合（含已被 `remove()` 移出注册表的在途执行）。 */
  readonly #activeRuns = new Set<ActiveRun>();
  #telemetryUnsubscribers: Array<() => void> | undefined;
  #telemetrySources: Set<unknown> | undefined;
  #telemetryHooks: Set<unknown> | undefined;
  #state: SchedulerState = "idle";
  #prepared = false;
  #preparePromise: Promise<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  #disposed = false;

  constructor(
    options: NormalizedScheduleModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    events: EventBus,
    internals: SchedulerInternals = {},
  ) {
    this.#options = options;
    this.#modules = modules;
    this.#events = events;
    this.#clock = internals.clock ?? systemClock;
    this.#engine = internals.engine ?? new BunScheduleEngine(this.#clock, options.keepAlive);
    this.#logger = packageLogger(logger, "schedule");

    this.#execution = new ScheduleExecution({
      options: this.#options,
      events: this.#events,
      clock: this.#clock,
      logger: this.#logger,
      entries: this.#entries,
      completedDynamicOnce: this.#completedDynamicOnce,
      activeRuns: this.#activeRuns,

      isDisposed: () => this.#disposed,
      disarm: this.#disarm.bind(this),
    });
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包挂载事件订阅钩子，按 source 去重并在停机或释放后自动退订。 */
  [TELEMETRY_ATTACH](attach: (events: EventBus) => (() => void) | void): void {
    if (!isFunc(attach)) {
      throw new ScheduleConfigurationError("Schedule telemetry attach hook must be a function.");
    }
    if (this.#disposed || this.#state === "stopped") return;
    const source = (attach as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      this.#telemetrySources ??= new Set();
      if (this.#telemetrySources.has(source)) return;
      this.#telemetrySources.add(source);
    } else {
      this.#telemetryHooks ??= new Set();
      if (this.#telemetryHooks.has(attach)) return;
      this.#telemetryHooks.add(attach);
    }
    const unsubscribe = attach(this.#events);
    if (isFunc(unsubscribe)) {
      (this.#telemetryUnsubscribers ??= []).push(unsubscribe);
    }
  }

  get state(): SchedulerState {
    return this.#state;
  }

  add(definition: ScheduleDefinition, task: ScheduleTask): ScheduleSnapshot {
    this.#assertAccepting("register schedules");
    if (!isFunc(task)) {
      throw new ScheduleDefinitionError("A schedule task must be a function.");
    }
    const source: ScheduleSource = Object.freeze({ type: "dynamic" });
    const normalized = normalizeScheduleDefinition(
      definition,
      this.#options,
      source,
      undefined,
      this.#clock.now(),
    );
    if (this.#entries.has(normalized.id)) throw new DuplicateScheduleError(normalized.id);
    if (this.#entries.size >= this.#options.maxSchedules) {
      this.#evictCompletedDynamicOnce(1);
      if (this.#entries.size >= this.#options.maxSchedules) {
        throw new ScheduleLimitError(this.#options.maxSchedules);
      }
    }
    const entry = this.#createEntry(normalized, task);
    this.#entries.set(normalized.id, entry);
    try {
      if (this.#state === "running" && this.#shouldArm(entry)) this.#arm(entry);
    } catch (cause) {
      this.#entries.delete(normalized.id);
      entry.task = undefined;
      throw cause;
    }
    this.#execution.emit(SCHEDULE_EVENTS.ScheduleRegistered, {
      id: normalized.id,
      kind: normalized.kind,
      source: normalized.source,
    });
    return this.#snapshot(entry);
  }

  cron(
    id: string,
    expression: CronExpression | (string & {}),
    task: ScheduleTask,
    options?: Omit<CronScheduleDefinition, "kind" | "id" | "expression">,
  ): ScheduleSnapshot {
    return this.add({ ...options, kind: "cron", id, expression }, task);
  }

  interval(
    id: string,
    milliseconds: number,
    task: ScheduleTask,
    options?: Omit<IntervalScheduleDefinition, "kind" | "id" | "milliseconds">,
  ): ScheduleSnapshot {
    return this.add({ ...options, kind: "interval", id, milliseconds }, task);
  }

  once(
    id: string,
    delay: number,
    task: ScheduleTask,
    options?: Omit<OnceScheduleDefinition, "kind" | "id" | "delay">,
  ): ScheduleSnapshot {
    return this.add({ ...options, kind: "once", id, delay }, task);
  }

  remove(id: string, options?: RemoveScheduleOptions): boolean {
    const abortRunning = assertAbortRunningOptions(options);
    const entry = this.#entries.get(id);
    if (!entry) return false;
    this.#disarm(entry);
    entry.desiredArmed = false;
    if (abortRunning) this.#abortEntry(entry);
    this.#entries.delete(id);
    this.#completedDynamicOnce.delete(id);
    entry.task = undefined;
    this.#execution.emit(SCHEDULE_EVENTS.ScheduleRemoved, { id });
    return true;
  }

  get(id: string): ScheduleSnapshot | undefined {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#snapshot(entry);
  }

  list(): readonly ScheduleSnapshot[] {
    const snapshots = [...this.#entries.values()]
      .sort((left, right) =>
        left.definition.id < right.definition.id
          ? -1
          : left.definition.id > right.definition.id
            ? 1
            : 0,
      )
      .map((entry) => this.#snapshot(entry));
    return Object.freeze(snapshots);
  }

  async trigger(id: string): Promise<ScheduleRunResult> {
    this.#assertAccepting("trigger schedules");
    const entry = this.#entries.get(id);
    if (!entry) throw new ScheduleNotFoundError(id);
    if (
      entry.onceTerminal !== undefined ||
      (entry.definition.kind === "once" && entry.onceStarted) ||
      entry.task === undefined
    ) {
      throw new ScheduleFinishedError(id);
    }
    return this.#execution.invoke(entry, "manual", this.#clock.now(), true);
  }

  pause(id: string, options?: PauseScheduleOptions): boolean {
    if (this.#unavailable()) return false;
    const abortRunning = assertAbortRunningOptions(options);
    const entry = this.#entries.get(id);
    if (
      !entry ||
      entry.onceTerminal !== undefined ||
      (entry.definition.kind === "once" && entry.onceStarted)
    ) {
      return false;
    }
    const changed = entry.desiredArmed;
    entry.desiredArmed = false;
    this.#disarm(entry);
    if (abortRunning) this.#abortEntry(entry);
    if (changed) this.#execution.emit(SCHEDULE_EVENTS.SchedulePaused, { id });
    return true;
  }

  resume(id: string): boolean {
    if (this.#unavailable()) return false;
    const entry = this.#entries.get(id);
    if (
      !entry ||
      entry.onceTerminal !== undefined ||
      (entry.definition.kind === "once" && entry.onceStarted)
    ) {
      return false;
    }
    if (entry.desiredArmed) return true;
    entry.desiredArmed = true;
    try {
      if (this.#state === "running" && this.#shouldArm(entry)) this.#arm(entry);
    } catch (cause) {
      entry.desiredArmed = false;
      throw cause;
    }
    this.#execution.emit(SCHEDULE_EVENTS.ScheduleResumed, { id });
    return true;
  }

  async start(): Promise<void> {
    if (this.#unavailable()) throw new ScheduleStoppedError();
    if (this.#isRunning()) return;
    await this.#prepare();
    if (this.#unavailable()) throw new ScheduleStoppedError();
    if (this.#isRunning()) return;

    this.#state = "running";
    const armed: EntryRuntime[] = [];
    try {
      for (const entry of this.#entries.values()) {
        if (!this.#shouldArm(entry)) continue;
        this.#arm(entry);
        armed.push(entry);
      }
    } catch (cause) {
      for (const entry of armed) this.#disarm(entry);
      this.#state = "idle";
      throw cause;
    }
    this.#execution.emit(SCHEDULE_EVENTS.SchedulerStarted, {});
  }

  stop(options?: StopOptions): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    if (this.#state === "stopped") return Promise.resolve();
    const normalized = normalizeStopOptions(options, this.#options);
    this.#state = "stopping";
    this.#execution.emit(SCHEDULE_EVENTS.SchedulerStopping, {});
    const operation = this.#doStop(normalized.timeout, normalized.abortRunning);
    this.#stopPromise = operation.then(
      () => {
        this.#stopPromise = undefined;
      },
      (cause) => {
        this.#stopPromise = undefined;
        throw cause;
      },
    );
    return this.#stopPromise;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.#unavailable()) throw new ScheduleStoppedError();
    await this.#prepare();
  }

  async onApplicationReady(): Promise<void> {
    if (this.#unavailable()) throw new ScheduleStoppedError();
    if (!this.#options.autoStart) return;
    await this.start();
  }

  onApplicationShutdown(): Promise<void> {
    return this.stop();
  }

  onModuleDestroy(): Promise<void> {
    return this.dispose();
  }

  async close(options?: StopOptions): Promise<void> {
    const stopping = this.stop(options);
    try {
      await stopping;
    } finally {
      await this.dispose();
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#state = "stopped";
    for (const entry of this.#entries.values()) {
      this.#disarm(entry);
      entry.task = undefined;
    }
    this.#entries.clear();
    this.#completedDynamicOnce.clear();
    for (const run of this.#activeRuns) {
      this.#execution.clearTimeoutTimer(run);
      this.#abortRun(run);
    }
    this.#activeRuns.clear();
    this.#clearTelemetry();
  }

  #clearTelemetry(): void {
    const unsubs = this.#telemetryUnsubscribers;
    this.#telemetryUnsubscribers = undefined;
    if (this.#telemetrySources !== undefined) {
      this.#telemetrySources.clear();
      this.#telemetrySources = undefined;
    }
    if (this.#telemetryHooks !== undefined) {
      this.#telemetryHooks.clear();
      this.#telemetryHooks = undefined;
    }
    if (unsubs !== undefined) {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // 遥测退订失败不得阻断调度器关闭或释放流程。
        }
      }
    }
  }

  #unavailable(): boolean {
    return this.#disposed || this.#state === "stopping" || this.#state === "stopped";
  }

  #isRunning(): boolean {
    return this.#state === "running";
  }

  #assertAccepting(action: string): void {
    if (this.#unavailable()) {
      throw new ScheduleStoppedError(
        `Cannot ${action} while the scheduler is stopping or stopped.`,
      );
    }
  }

  #prepare(): Promise<void> {
    if (this.#prepared) return Promise.resolve();
    if (this.#preparePromise) return this.#preparePromise;
    this.#preparePromise = this.#doPrepare().then(
      () => {
        this.#prepared = true;
        this.#preparePromise = undefined;
      },
      (cause) => {
        this.#preparePromise = undefined;
        throw cause;
      },
    );
    return this.#preparePromise;
  }

  async #doPrepare(): Promise<void> {
    const candidates = await discoverScheduleCandidates(
      this.#options,
      this.#modules,
      this.#clock,
      (id) => this.#entries.has(id),
    );
    if (candidates.length === 0) return;
    if (this.#unavailable()) throw new ScheduleStoppedError();
    for (const candidate of candidates) {
      if (this.#entries.has(candidate.definition.id)) {
        throw new DuplicateScheduleError(candidate.definition.id);
      }
    }
    const overflow = this.#entries.size + candidates.length - this.#options.maxSchedules;
    if (overflow > 0) {
      this.#evictCompletedDynamicOnce(overflow);
      if (this.#entries.size + candidates.length > this.#options.maxSchedules) {
        throw new ScheduleLimitError(this.#options.maxSchedules);
      }
    }
    for (const candidate of candidates) {
      const entry = this.#createEntry(candidate.definition, candidate.task);
      this.#entries.set(candidate.definition.id, entry);
      this.#execution.emit(SCHEDULE_EVENTS.ScheduleRegistered, {
        id: candidate.definition.id,
        kind: candidate.definition.kind,
        source: candidate.definition.source,
      });
    }
  }

  #createEntry(definition: NormalizedScheduleDefinition, task: ScheduleTask): EntryRuntime {
    return {
      definition,
      task,
      stats: newStats(),
      desiredArmed: definition.enabled,
      armed: false,
      generation: 0,
      handle: undefined,
      onceStarted: false,
      onceTerminal: undefined,
      activeRuns: new Map(),
      lastSkipWarnAt: Number.NEGATIVE_INFINITY,
      suppressedSkipWarns: 0,
    };
  }

  #shouldArm(entry: EntryRuntime): boolean {
    return (
      this.#state === "running" &&
      entry.desiredArmed &&
      entry.onceTerminal === undefined &&
      !(entry.definition.kind === "once" && entry.onceStarted)
    );
  }

  #arm(entry: EntryRuntime): void {
    if (!this.#shouldArm(entry)) return;
    this.#disarm(entry);
    const generation = entry.generation;
    let handle: EngineHandle;
    try {
      handle = this.#engine.arm(entry.definition, (scheduledAt) => {
        this.#onTick(entry, generation, scheduledAt);
      });
    } catch (cause) {
      if (cause instanceof ScheduleError) throw cause;
      throw new ScheduleDefinitionError(`Unable to arm schedule "${entry.definition.id}".`, {
        cause,
      });
    }
    entry.handle = handle;
    entry.armed = true;
  }

  #disarm(entry: EntryRuntime): void {
    entry.generation++;
    const handle = entry.handle;
    entry.handle = undefined;
    entry.armed = false;
    if (!handle) return;
    try {
      handle.cancel();
    } catch (cause) {
      this.#execution.logError(
        "schedule.cancelFailed",
        `Schedule "${entry.definition.id}" failed to cancel its trigger.`,
        cause,
        { schedule: entry.definition.id },
      );
    }
  }

  #onTick(entry: EntryRuntime, generation: number, scheduledAt: number): void {
    if (
      this.#state !== "running" ||
      entry.generation !== generation ||
      !entry.armed ||
      entry.onceTerminal !== undefined
    ) {
      return;
    }
    if (entry.definition.kind === "once") {
      const handle = entry.handle;
      entry.handle = undefined;
      entry.armed = false;
      entry.generation++;
      if (handle) {
        try {
          handle.cancel();
        } catch (cause) {
          this.#execution.logError(
            "schedule.onceReleaseFailed",
            `Schedule "${entry.definition.id}" failed to release its once trigger.`,
            cause,
            { schedule: entry.definition.id },
          );
        }
      }
    }
    try {
      this.#execution.invoke(entry, "scheduled", scheduledAt, false);
    } catch (cause) {
      this.#execution.logError(
        "schedule.invokeFailed",
        `Schedule "${entry.definition.id}" could not start its scheduled run.`,
        cause,
        { schedule: entry.definition.id },
      );
    }
  }

  #evictCompletedDynamicOnce(needed: number): void {
    let evicted = 0;
    for (const id of this.#completedDynamicOnce) {
      this.#completedDynamicOnce.delete(id);
      this.#entries.delete(id);
      this.#execution.emit(SCHEDULE_EVENTS.ScheduleRemoved, { id });
      if (++evicted >= needed) break;
    }
  }

  #physicalPromise(run: ActiveRun): Promise<void> {
    if (run.physical === undefined) {
      const gate = deferred<void>();
      run.physical = gate.promise;
      run.resolvePhysical = gate.resolve;
    }
    return run.physical;
  }

  #abortRun(run: ActiveRun): void {
    if (run.controller.signal.aborted) return;
    run.controller.abort(abortReason());
  }

  #abortEntry(entry: EntryRuntime): void {
    for (const run of entry.activeRuns.values()) this.#abortRun(run);
  }

  async #doStop(timeout: number, abortRunning: boolean): Promise<void> {
    const entries = [...this.#entries.values()];
    for (const entry of entries) this.#disarm(entry);
    const activeRuns = [...this.#activeRuns];
    if (abortRunning) {
      for (const run of activeRuns) this.#abortRun(run);
    }

    const waits = activeRuns.map((run) => this.#physicalPromise(run));
    try {
      await waitForRuns(this.#clock, waits, timeout);
      const unfinishedSet = new Set<string>();
      for (const run of activeRuns) {
        if (!run.physicalSettled) unfinishedSet.add(run.scheduleId);
      }
      const unfinished = [...unfinishedSet];
      if (unfinished.length > 0) {
        this.#execution.logWarn(
          "scheduler.stopTimeout",
          `Scheduler stopping with ${unfinished.length} schedule(s) still running after ${timeout}ms.`,
          { schedules: unfinished, timeout },
        );
      }
      this.#state = "stopped";
      this.#execution.emit(SCHEDULE_EVENTS.SchedulerStopped, {
        unfinished: Object.freeze(unfinished),
      });
    } finally {
      for (const entry of entries) entry.task = undefined;
      this.#clearTelemetry();
      this.#state = "stopped";
    }
  }

  #statusOf(entry: EntryRuntime): ScheduleStatus {
    if (entry.onceTerminal !== undefined) return entry.onceTerminal;
    if (this.#state === "stopping" || this.#state === "stopped") return "stopped";
    if (this.#state === "idle" || (entry.definition.kind === "once" && entry.onceStarted)) {
      return "registered";
    }
    return entry.desiredArmed ? "scheduled" : "paused";
  }

  #snapshot(entry: EntryRuntime): ScheduleSnapshot {
    const nextRunAt = entry.armed ? entry.handle?.nextRunAt() : undefined;
    const stats: ScheduleStats = freezeStats({
      ...entry.stats,
      activeRuns: entry.activeRuns.size,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
    });
    return Object.freeze({ definition: entry.definition, status: this.#statusOf(entry), stats });
  }
}

Object.defineProperty(Scheduler.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "schedule",
  enumerable: false,
});
