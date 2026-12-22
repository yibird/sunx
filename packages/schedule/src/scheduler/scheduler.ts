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
import { isThenableObject } from "@sunxjs/core/internal";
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
  ScheduleTimeoutError,
} from "../errors.ts";
import { SCHEDULE_EVENTS } from "../events.ts";
import {
  abortReason,
  freezeRunResult,
  freezeStats,
  scheduleErrorInfo,
  waitForRuns,
} from "../execution.ts";
import {
  assertAbortRunningOptions,
  normalizeScheduleDefinition,
  normalizeStopOptions,
  type NormalizedScheduleModuleOptions,
  type PauseScheduleOptions,
  type RemoveScheduleOptions,
  type StopOptions,
} from "../options.ts";
import type {
  CronScheduleDefinition,
  IntervalScheduleDefinition,
  NormalizedScheduleDefinition,
  OnceScheduleDefinition,
  ScheduleDefinition,
  ScheduleErrorInfo,
  ScheduleFailureContext,
  ScheduleRunResult,
  ScheduleSnapshot,
  ScheduleSource,
  ScheduleStats,
  ScheduleStatus,
  ScheduleTask,
  ScheduleTaskContext,
  ScheduleTrigger,
  SchedulerState,
} from "../types.ts";
import { discoverScheduleCandidates } from "./discovery.ts";
import { executeWithLock, executeWithWrapper, type ScheduleRunnerHost } from "./runner.ts";
import {
  deferred,
  newStats,
  SKIP_WARN_THROTTLE_MS,
  TELEMETRY_ATTACH,
  TELEMETRY_SOURCE,
  type ActiveRun,
  type EntryRuntime,
  type SchedulerInternals,
} from "./types.ts";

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
  readonly #runnerHost: ScheduleRunnerHost;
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
    this.#runnerHost = {
      isDisposed: () => this.#disposed,
      settle: (entry, run, failed, error) => this.#settle(entry, run, failed, error),
      settleSkipped: (entry, run, reason) => this.#settleSkipped(entry, run, reason),
      logError: (event, message, error, context) => this.#logError(event, message, error, context),
      logDebug: (event, message, context) => this.#logDebug(event, message, context),
    };
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包挂载事件订阅钩子，按 source 去重并在停机后自动退订。 */
  [TELEMETRY_ATTACH](attach: (events: EventBus) => (() => void) | void): void {
    if (typeof attach !== "function") {
      throw new ScheduleConfigurationError("Schedule telemetry attach hook must be a function.");
    }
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
    if (typeof unsubscribe === "function") {
      (this.#telemetryUnsubscribers ??= []).push(unsubscribe);
    }
  }

  get state(): SchedulerState {
    return this.#state;
  }

  add(definition: ScheduleDefinition, task: ScheduleTask): ScheduleSnapshot {
    this.#assertAccepting("register schedules");
    if (typeof task !== "function") {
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
    this.#emit(SCHEDULE_EVENTS.ScheduleRegistered, {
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
    this.#emit(SCHEDULE_EVENTS.ScheduleRemoved, { id });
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
    return this.#invoke(entry, "manual", this.#clock.now(), true);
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
    if (changed) this.#emit(SCHEDULE_EVENTS.SchedulePaused, { id });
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
    this.#emit(SCHEDULE_EVENTS.ScheduleResumed, { id });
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
    this.#emit(SCHEDULE_EVENTS.SchedulerStarted, {});
  }

  stop(options?: StopOptions): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    if (this.#state === "stopped") return Promise.resolve();
    const normalized = normalizeStopOptions(options, this.#options);
    this.#state = "stopping";
    this.#emit(SCHEDULE_EVENTS.SchedulerStopping, {});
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
      this.#clearTimeoutTimer(run);
      this.#abortRun(run);
    }
    this.#activeRuns.clear();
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
      this.#emit(SCHEDULE_EVENTS.ScheduleRegistered, {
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
      this.#logError(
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
          this.#logError(
            "schedule.onceReleaseFailed",
            `Schedule "${entry.definition.id}" failed to release its once trigger.`,
            cause,
            { schedule: entry.definition.id },
          );
        }
      }
    }
    try {
      this.#invoke(entry, "scheduled", scheduledAt, false);
    } catch (cause) {
      this.#logError(
        "schedule.invokeFailed",
        `Schedule "${entry.definition.id}" could not start its scheduled run.`,
        cause,
        { schedule: entry.definition.id },
      );
    }
  }

  #invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: true,
  ): Promise<ScheduleRunResult>;
  #invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: false,
  ): undefined;
  #invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: boolean,
  ): Promise<ScheduleRunResult> | undefined {
    const definition = entry.definition;
    const active = entry.activeRuns.size;
    if (active >= definition.maxConcurrent) {
      const reason = definition.overlap === "skip" ? "overlap" : "max-concurrency";
      const runId = crypto.randomUUID();
      entry.stats.skipped++;
      let oldest: number | undefined;
      for (const activeRun of entry.activeRuns.values()) {
        if (oldest === undefined || activeRun.startedAt < oldest) oldest = activeRun.startedAt;
      }
      const now = this.#clock.now();
      if (now - entry.lastSkipWarnAt >= SKIP_WARN_THROTTLE_MS) {
        const suppressed = entry.suppressedSkipWarns;
        entry.lastSkipWarnAt = now;
        entry.suppressedSkipWarns = 0;
        this.#logWarn(
          "schedule.skipped",
          `Schedule "${definition.id}" skipped: ${reason === "overlap" ? "previous run is still active" : "max concurrency reached"}.`,
          {
            schedule: definition.id,
            reason,
            activeRuns: active,
            ...(oldest === undefined ? {} : { oldestRunAgeMs: now - oldest }),
            ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
          },
        );
      } else {
        entry.suppressedSkipWarns++;
        this.#logDebug(
          "schedule.skipped",
          `Schedule "${definition.id}" skipped (throttled): ${reason === "overlap" ? "previous run is still active" : "max concurrency reached"}.`,
          {
            schedule: definition.id,
            reason,
            activeRuns: active,
            ...(oldest === undefined ? {} : { oldestRunAgeMs: now - oldest }),
          },
        );
      }
      this.#emit(SCHEDULE_EVENTS.ScheduleSkipped, { id: definition.id, runId, reason });
      if (!awaitResult) return undefined;
      return Promise.resolve(
        freezeRunResult({
          id: definition.id,
          runId,
          trigger,
          status: "skipped",
          scheduledAt,
          skipReason: reason,
        }),
      );
    }

    const task = entry.task!;
    const runId = crypto.randomUUID();
    const startedAt = this.#clock.now();
    const startedMono = this.#clock.monotonicNow();
    const controller = new AbortController();
    const result = awaitResult ? deferred<ScheduleRunResult>() : undefined;
    const run: ActiveRun = {
      scheduleId: definition.id,
      runId,
      trigger,
      scheduledAt,
      startedAt,
      startedMono,
      controller,
      resolveResult: result?.resolve,
      timedOut: false,
      logicalFinished: false,
      physicalSettled: false,
    };

    if (definition.timeout !== undefined) {
      const timer = this.#clock.setTimeout(() => {
        this.#handleTimeout(entry, run);
      }, definition.timeout);
      if (!this.#options.keepAlive) {
        try {
          timer.unref?.();
        } catch (cause) {
          try {
            this.#clock.clearTimeout(timer);
          } catch {
            // 清理定时器失败时不掩盖原始 unref 异常
          }
          throw cause;
        }
      }
      run.timeoutTimer = timer;
    }

    if (definition.kind === "once") {
      entry.onceStarted = true;
      entry.desiredArmed = false;
      if (trigger === "manual") this.#disarm(entry);
    }

    entry.activeRuns.set(runId, run);
    this.#activeRuns.add(run);
    entry.stats.runs++;
    entry.stats.lastStartedAt = startedAt;

    const context: ScheduleTaskContext = Object.freeze({
      id: definition.id,
      runId,
      kind: definition.kind,
      source: definition.source,
      scheduledAt,
      startedAt,
      signal: controller.signal,
    });
    this.#emit(SCHEDULE_EVENTS.ScheduleStarted, {
      id: definition.id,
      runId,
      kind: definition.kind,
      scheduledAt,
      startedAt,
    });

    const wrapExecution = this.#options.wrapExecution;
    const lock = definition.lock;
    if (lock !== undefined) {
      executeWithLock(this.#runnerHost, entry, run, task, context, lock, wrapExecution);
      return result?.promise;
    }
    if (wrapExecution !== undefined) {
      executeWithWrapper(this.#runnerHost, entry, run, task, context, wrapExecution);
      return result?.promise;
    }

    let output: unknown;
    let asyncOutput: boolean;
    try {
      output = task(context);
      asyncOutput = isThenableObject(output);
    } catch (cause) {
      this.#settle(entry, run, true, cause);
      return result?.promise;
    }

    if (asyncOutput) {
      void Promise.resolve(output).then(
        () => this.#settle(entry, run, false, undefined),
        (cause) => this.#settle(entry, run, true, cause),
      );
    } else {
      this.#settle(entry, run, false, undefined);
    }

    return result?.promise;
  }

  #settleSkipped(entry: EntryRuntime, run: ActiveRun, reason: "wrapper" | "lock"): void {
    if (run.physicalSettled) return;
    run.physicalSettled = true;
    this.#clearTimeoutTimer(run);
    entry.activeRuns.delete(run.runId);
    this.#activeRuns.delete(run);
    run.resolvePhysical?.();

    if (run.timedOut) {
      if (entry.onceTerminal !== undefined) this.#releaseTaskIfIdle(entry);
      return;
    }

    entry.stats.runs = Math.max(0, entry.stats.runs - 1);
    entry.stats.skipped++;
    this.#emit(SCHEDULE_EVENTS.ScheduleSkipped, {
      id: entry.definition.id,
      runId: run.runId,
      reason,
    });
    if (!run.logicalFinished) {
      run.logicalFinished = true;
      run.resolveResult?.(
        freezeRunResult({
          id: entry.definition.id,
          runId: run.runId,
          trigger: run.trigger,
          status: "skipped",
          scheduledAt: run.scheduledAt,
          skipReason: reason,
        }),
      );
    }
    this.#releaseTaskIfIdle(entry);
  }

  #handleTimeout(entry: EntryRuntime, run: ActiveRun): void {
    if (run.physicalSettled || run.timedOut || this.#disposed) return;
    run.timedOut = true;
    run.timeoutTimer = undefined;
    const timeout = entry.definition.timeout!;
    const error = new ScheduleTimeoutError(entry.definition.id, timeout);
    const { finishedAt, durationMs } = this.#readFinishTiming(entry, run);
    const info = scheduleErrorInfo(error, finishedAt);

    entry.stats.timedOut++;
    entry.stats.lastFinishedAt = finishedAt;
    entry.stats.lastDurationMs = durationMs;
    entry.stats.lastError = info;

    run.controller.abort(error);

    this.#logError(
      "schedule.timedOut",
      `Schedule "${entry.definition.id}" timed out after ${timeout}ms; underlying work may still be running.`,
      error,
      { schedule: entry.definition.id, runId: run.runId },
    );
    this.#emit(SCHEDULE_EVENTS.ScheduleTimedOut, {
      id: entry.definition.id,
      runId: run.runId,
      timeout,
    });
    this.#reportFailure(entry, run, error, true, durationMs);
    if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "failed");

    if (!run.logicalFinished) {
      run.logicalFinished = true;
      run.resolveResult?.(
        freezeRunResult({
          id: entry.definition.id,
          runId: run.runId,
          trigger: run.trigger,
          status: "timed-out",
          scheduledAt: run.scheduledAt,
          startedAt: run.startedAt,
          finishedAt,
          durationMs,
          error: info,
        }),
      );
    }
  }

  #settle(entry: EntryRuntime, run: ActiveRun, failed: boolean, error: unknown): void {
    if (run.physicalSettled) return;
    run.physicalSettled = true;
    this.#clearTimeoutTimer(run);
    entry.activeRuns.delete(run.runId);
    this.#activeRuns.delete(run);
    run.resolvePhysical?.();

    if (run.timedOut) {
      this.#logDebug(
        "schedule.afterTimeoutSettled",
        `Schedule "${entry.definition.id}" underlying run settled after its timeout.`,
        { schedule: entry.definition.id, runId: run.runId },
      );
      if (entry.onceTerminal !== undefined) this.#releaseTaskIfIdle(entry);
      return;
    }

    const { finishedAt, durationMs } = this.#readFinishTiming(entry, run);
    entry.stats.lastFinishedAt = finishedAt;
    entry.stats.lastDurationMs = durationMs;

    let info: ScheduleErrorInfo | undefined;
    if (failed) {
      entry.stats.failed++;
      info = scheduleErrorInfo(error, finishedAt);
      entry.stats.lastError = info;
      this.#logError("schedule.runFailed", `Schedule "${entry.definition.id}" failed.`, error, {
        schedule: entry.definition.id,
        runId: run.runId,
        durationMs,
      });
      this.#emit(SCHEDULE_EVENTS.ScheduleFailed, {
        id: entry.definition.id,
        runId: run.runId,
        durationMs,
        error: info,
      });
      this.#reportFailure(entry, run, error, false, durationMs);
      if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "failed");
    } else {
      entry.stats.succeeded++;
      entry.stats.lastError = undefined;
      this.#emit(SCHEDULE_EVENTS.ScheduleSucceeded, {
        id: entry.definition.id,
        runId: run.runId,
        durationMs,
      });
      if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "completed");
    }

    if (!run.logicalFinished) {
      run.logicalFinished = true;
      if (run.resolveResult !== undefined) {
        const result: ScheduleRunResult = failed
          ? {
              id: entry.definition.id,
              runId: run.runId,
              trigger: run.trigger,
              status: "failed",
              scheduledAt: run.scheduledAt,
              startedAt: run.startedAt,
              finishedAt,
              durationMs,
              error: info!,
            }
          : {
              id: entry.definition.id,
              runId: run.runId,
              trigger: run.trigger,
              status: "succeeded",
              scheduledAt: run.scheduledAt,
              startedAt: run.startedAt,
              finishedAt,
              durationMs,
            };
        run.resolveResult(freezeRunResult(result));
      }
    }
    this.#releaseTaskIfIdle(entry);
  }

  #readFinishTiming(
    entry: EntryRuntime,
    run: ActiveRun,
  ): { readonly finishedAt: number; readonly durationMs: number } {
    let finishedAt: number;
    try {
      finishedAt = this.#clock.now();
    } catch (cause) {
      finishedAt = run.startedAt;
      this.#logError(
        "schedule.finalizeFailed",
        `Schedule "${entry.definition.id}" run finalization failed.`,
        cause,
        { schedule: entry.definition.id, runId: run.runId },
      );
    }
    let durationMs: number;
    try {
      durationMs = Math.max(0, this.#clock.monotonicNow() - run.startedMono);
    } catch (cause) {
      durationMs = Math.max(0, finishedAt - run.startedAt);
      this.#logError(
        "schedule.finalizeFailed",
        `Schedule "${entry.definition.id}" run finalization failed.`,
        cause,
        { schedule: entry.definition.id, runId: run.runId },
      );
    }
    return { finishedAt, durationMs };
  }

  #clearTimeoutTimer(run: ActiveRun): void {
    const timer = run.timeoutTimer;
    if (timer === undefined) return;
    run.timeoutTimer = undefined;
    try {
      this.#clock.clearTimeout(timer);
    } catch (cause) {
      this.#logError(
        "schedule.timeoutClearFailed",
        `Schedule "${run.scheduleId}" failed to clear its timeout timer.`,
        cause,
        { schedule: run.scheduleId, runId: run.runId },
      );
    }
  }

  #markOnceTerminal(entry: EntryRuntime, status: "completed" | "failed"): void {
    if (entry.definition.kind !== "once" || entry.onceTerminal !== undefined) return;
    entry.onceTerminal = status;
    entry.desiredArmed = false;
    this.#disarm(entry);
  }

  #releaseTaskIfIdle(entry: EntryRuntime): void {
    if (entry.onceTerminal === undefined || entry.activeRuns.size > 0) return;
    entry.task = undefined;
    const definition = entry.definition;
    if (definition.kind !== "once" || this.#entries.get(definition.id) !== entry) return;
    if (definition.autoRemove) {
      this.#entries.delete(definition.id);
      this.#emit(SCHEDULE_EVENTS.ScheduleRemoved, { id: definition.id });
      return;
    }
    if (definition.source.type === "dynamic") {
      this.#completedDynamicOnce.add(definition.id);
    }
  }

  #evictCompletedDynamicOnce(needed: number): void {
    let evicted = 0;
    for (const id of this.#completedDynamicOnce) {
      this.#completedDynamicOnce.delete(id);
      this.#entries.delete(id);
      this.#emit(SCHEDULE_EVENTS.ScheduleRemoved, { id });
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
        this.#logWarn(
          "scheduler.stopTimeout",
          `Scheduler stopping with ${unfinished.length} schedule(s) still running after ${timeout}ms.`,
          { schedules: unfinished, timeout },
        );
      }
      this.#state = "stopped";
      this.#emit(SCHEDULE_EVENTS.SchedulerStopped, { unfinished: Object.freeze(unfinished) });
    } finally {
      for (const entry of entries) entry.task = undefined;
      if (this.#telemetryUnsubscribers !== undefined) {
        const unsubs = this.#telemetryUnsubscribers;
        this.#telemetryUnsubscribers = undefined;
        for (const unsub of unsubs) {
          try {
            unsub();
          } catch {
            // 遥测退订失败不得阻断调度器关闭流程。
          }
        }
      }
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

  #reportFailure(
    entry: EntryRuntime,
    run: ActiveRun,
    error: unknown,
    timedOut: boolean,
    durationMs: number,
  ): void {
    const hook = this.#options.onError;
    if (!hook) return;
    const context: ScheduleFailureContext = Object.freeze({
      id: entry.definition.id,
      runId: run.runId,
      kind: entry.definition.kind,
      source: entry.definition.source,
      startedAt: run.startedAt,
      durationMs,
      timedOut,
      error,
    });
    try {
      const result = hook(context);
      if (isThenableObject(result)) {
        void Promise.resolve(result).catch((cause) => {
          this.#logError("schedule.onErrorRejected", "Schedule onError hook rejected.", cause);
        });
      }
    } catch (cause) {
      this.#logError("schedule.onErrorThrew", "Schedule onError hook threw.", cause);
    }
  }

  #emit(event: string, payload: Readonly<Record<string, unknown>>): void {
    try {
      this.#events.emit(event, Object.freeze(payload));
    } catch (cause) {
      this.#logError(
        "schedule.eventListenerFailed",
        `Schedule event "${event}" listener failed.`,
        cause,
        { eventName: event },
      );
    }
  }

  #logError(
    event: string,
    message: string,
    error?: unknown,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    try {
      this.#logger.error(message, error, { event, ...context });
    } catch {
      // 日志属于旁路能力
    }
  }

  #logWarn(event: string, message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.#logger.warn(message, { event, ...context });
    } catch {
      // 忽略日志输出异常
    }
  }

  #logDebug(event: string, message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.#logger.debug(message, { event, ...context });
    } catch {
      // 忽略日志输出异常
    }
  }
}

Object.defineProperty(Scheduler.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "schedule",
  enumerable: false,
});
