import { isThenableObject } from "@sunxjs/core/internal";
import type { EventBus, Logger } from "@sunxjs/core";
import type { Clock } from "../engine.ts";
import { ScheduleTimeoutError } from "../errors.ts";
import { SCHEDULE_EVENTS } from "../events.ts";
import { freezeRunResult, scheduleErrorInfo } from "../execution.ts";
import type { NormalizedScheduleModuleOptions } from "../options/types.ts";
import type {
  ScheduleErrorInfo,
  ScheduleFailureContext,
  ScheduleRunResult,
  ScheduleTaskContext,
  ScheduleTrigger,
} from "../types.ts";
import { executeWithLock, executeWithWrapper, type ScheduleRunnerHost } from "./runner.ts";
import { deferred, SKIP_WARN_THROTTLE_MS, type ActiveRun, type EntryRuntime } from "./types.ts";

interface ScheduleExecutionHost {
  readonly options: NormalizedScheduleModuleOptions;
  readonly events: EventBus;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly entries: Map<string, EntryRuntime>;
  readonly completedDynamicOnce: Set<string>;
  readonly activeRuns: Set<ActiveRun>;

  readonly isDisposed: () => boolean;
  readonly disarm: (entry: EntryRuntime) => void;
}

/** 管理单次调度的并发准入、超时和最终结算，超时后仍追踪底层任务。 */
export class ScheduleExecution implements ScheduleRunnerHost {
  constructor(private readonly host: ScheduleExecutionHost) {}

  isDisposed(): boolean {
    return this.host.isDisposed();
  }

  invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: true,
  ): Promise<ScheduleRunResult>;
  invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: false,
  ): undefined;
  invoke(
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
      const now = this.host.clock.now();
      if (now - entry.lastSkipWarnAt >= SKIP_WARN_THROTTLE_MS) {
        const suppressed = entry.suppressedSkipWarns;
        entry.lastSkipWarnAt = now;
        entry.suppressedSkipWarns = 0;
        this.logWarn(
          "schedule.skipped",
          `Schedule "${definition.id}" skipped: ${reason === "overlap" ? "previous run is still active" : "max concurrency reached"}.`,
          {
            schedule: definition.id,
            reason,
            activeRuns: active,
            ...(oldest === undefined ? {} : { oldestRunAge: now - oldest }),
            ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
          },
        );
      } else {
        entry.suppressedSkipWarns++;
        this.logDebug(
          "schedule.skipped",
          `Schedule "${definition.id}" skipped (throttled): ${reason === "overlap" ? "previous run is still active" : "max concurrency reached"}.`,
          {
            schedule: definition.id,
            reason,
            activeRuns: active,
            ...(oldest === undefined ? {} : { oldestRunAge: now - oldest }),
          },
        );
      }
      this.emit(SCHEDULE_EVENTS.ScheduleSkipped, { id: definition.id, runId, reason });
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
    const startedAt = this.host.clock.now();
    const startedMono = this.host.clock.monotonicNow();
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
      const timer = this.host.clock.setTimeout(() => {
        this.#handleTimeout(entry, run);
      }, definition.timeout);
      if (!this.host.options.keepAlive) {
        try {
          timer.unref?.();
        } catch (cause) {
          try {
            this.host.clock.clearTimeout(timer);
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
      if (trigger === "manual") this.host.disarm(entry);
    }

    entry.activeRuns.set(runId, run);
    this.host.activeRuns.add(run);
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
    this.emit(SCHEDULE_EVENTS.ScheduleStarted, {
      id: definition.id,
      runId,
      kind: definition.kind,
      scheduledAt,
      startedAt,
    });

    const wrapExecution = this.host.options.wrapExecution;
    const lock = definition.lock;
    if (lock !== undefined) {
      executeWithLock(this, entry, run, task, context, lock, wrapExecution);
      return result?.promise;
    }
    if (wrapExecution !== undefined) {
      executeWithWrapper(this, entry, run, task, context, wrapExecution);
      return result?.promise;
    }

    let output: unknown;
    let asyncOutput: boolean;
    try {
      output = task(context);
      asyncOutput = isThenableObject(output);
    } catch (cause) {
      this.settle(entry, run, true, cause);
      return result?.promise;
    }

    if (asyncOutput) {
      void Promise.resolve(output).then(
        () => this.settle(entry, run, false, undefined),
        (cause) => this.settle(entry, run, true, cause),
      );
    } else {
      this.settle(entry, run, false, undefined);
    }

    return result?.promise;
  }

  settleSkipped(entry: EntryRuntime, run: ActiveRun, reason: "wrapper" | "lock"): void {
    if (run.physicalSettled) return;
    run.physicalSettled = true;
    this.clearTimeoutTimer(run);
    entry.activeRuns.delete(run.runId);
    this.host.activeRuns.delete(run);
    run.resolvePhysical?.();

    if (run.timedOut) {
      if (entry.onceTerminal !== undefined) this.#releaseTaskIfIdle(entry);
      return;
    }

    entry.stats.runs = Math.max(0, entry.stats.runs - 1);
    entry.stats.skipped++;
    if (
      entry.definition.kind === "once" &&
      entry.onceTerminal === undefined &&
      entry.activeRuns.size === 0
    ) {
      // 一次性任务因锁被占用或包装钩子跳过而从未实际执行时，复位 onceStarted，允许后续正常触发。
      entry.onceStarted = false;
    }
    this.emit(SCHEDULE_EVENTS.ScheduleSkipped, {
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
    if (run.physicalSettled || run.timedOut || this.host.isDisposed()) return;
    run.timedOut = true;
    run.timeoutTimer = undefined;
    const timeout = entry.definition.timeout!;
    const error = new ScheduleTimeoutError(entry.definition.id, timeout);
    const { finishedAt, duration } = this.#readFinishTiming(entry, run);
    const info = scheduleErrorInfo(error, finishedAt);

    entry.stats.timedOut++;
    entry.stats.lastFinishedAt = finishedAt;
    entry.stats.lastDuration = duration;
    entry.stats.lastError = info;

    run.controller.abort(error);

    this.logError(
      "schedule.timedOut",
      `Schedule "${entry.definition.id}" timed out after ${timeout}ms; underlying work may still be running.`,
      error,
      { schedule: entry.definition.id, runId: run.runId },
    );
    this.emit(SCHEDULE_EVENTS.ScheduleTimedOut, {
      id: entry.definition.id,
      runId: run.runId,
      timeout,
    });
    this.#reportFailure(entry, run, error, true, duration);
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
          duration,
          error: info,
        }),
      );
    }
  }

  settle(entry: EntryRuntime, run: ActiveRun, failed: boolean, error: unknown): void {
    if (run.physicalSettled) return;
    run.physicalSettled = true;
    this.clearTimeoutTimer(run);
    entry.activeRuns.delete(run.runId);
    this.host.activeRuns.delete(run);
    run.resolvePhysical?.();

    if (run.timedOut) {
      this.logDebug(
        "schedule.afterTimeoutSettled",
        `Schedule "${entry.definition.id}" underlying run settled after its timeout.`,
        { schedule: entry.definition.id, runId: run.runId },
      );
      if (entry.onceTerminal !== undefined) this.#releaseTaskIfIdle(entry);
      return;
    }

    const { finishedAt, duration } = this.#readFinishTiming(entry, run);
    entry.stats.lastFinishedAt = finishedAt;
    entry.stats.lastDuration = duration;

    let info: ScheduleErrorInfo | undefined;
    if (failed) {
      entry.stats.failed++;
      info = scheduleErrorInfo(error, finishedAt);
      entry.stats.lastError = info;
      this.logError("schedule.runFailed", `Schedule "${entry.definition.id}" failed.`, error, {
        schedule: entry.definition.id,
        runId: run.runId,
        duration,
      });
      this.emit(SCHEDULE_EVENTS.ScheduleFailed, {
        id: entry.definition.id,
        runId: run.runId,
        duration,
        error: info,
      });
      this.#reportFailure(entry, run, error, false, duration);
      if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "failed");
    } else {
      entry.stats.succeeded++;
      entry.stats.lastError = undefined;
      this.emit(SCHEDULE_EVENTS.ScheduleSucceeded, {
        id: entry.definition.id,
        runId: run.runId,
        duration,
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
              duration,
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
              duration,
            };
        run.resolveResult(freezeRunResult(result));
      }
    }
    this.#releaseTaskIfIdle(entry);
  }

  #readFinishTiming(
    entry: EntryRuntime,
    run: ActiveRun,
  ): { readonly finishedAt: number; readonly duration: number } {
    let finishedAt: number;
    try {
      finishedAt = this.host.clock.now();
    } catch (cause) {
      finishedAt = run.startedAt;
      this.logError(
        "schedule.finalizeFailed",
        `Schedule "${entry.definition.id}" run finalization failed.`,
        cause,
        { schedule: entry.definition.id, runId: run.runId },
      );
    }
    let duration: number;
    try {
      duration = Math.max(0, this.host.clock.monotonicNow() - run.startedMono);
    } catch (cause) {
      duration = Math.max(0, finishedAt - run.startedAt);
      this.logError(
        "schedule.finalizeFailed",
        `Schedule "${entry.definition.id}" run finalization failed.`,
        cause,
        { schedule: entry.definition.id, runId: run.runId },
      );
    }
    return { finishedAt, duration };
  }

  clearTimeoutTimer(run: ActiveRun): void {
    const timer = run.timeoutTimer;
    if (timer === undefined) return;
    run.timeoutTimer = undefined;
    try {
      this.host.clock.clearTimeout(timer);
    } catch (cause) {
      this.logError(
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
    this.host.disarm(entry);
  }

  #releaseTaskIfIdle(entry: EntryRuntime): void {
    if (entry.onceTerminal === undefined || entry.activeRuns.size > 0) return;
    entry.task = undefined;
    const definition = entry.definition;
    if (definition.kind !== "once" || this.host.entries.get(definition.id) !== entry) return;
    if (definition.autoRemove) {
      this.host.entries.delete(definition.id);
      this.emit(SCHEDULE_EVENTS.ScheduleRemoved, { id: definition.id });
      return;
    }
    if (definition.source.type === "dynamic") {
      this.host.completedDynamicOnce.add(definition.id);
    }
  }

  #reportFailure(
    entry: EntryRuntime,
    run: ActiveRun,
    error: unknown,
    timedOut: boolean,
    duration: number,
  ): void {
    const hook = this.host.options.onError;
    if (!hook) return;
    const context: ScheduleFailureContext = Object.freeze({
      id: entry.definition.id,
      runId: run.runId,
      kind: entry.definition.kind,
      source: entry.definition.source,
      startedAt: run.startedAt,
      duration,
      timedOut,
      error,
    });
    try {
      const result = hook(context);
      if (isThenableObject(result)) {
        void Promise.resolve(result).catch((cause) => {
          this.logError("schedule.onErrorRejected", "Schedule onError hook rejected.", cause);
        });
      }
    } catch (cause) {
      this.logError("schedule.onErrorThrew", "Schedule onError hook threw.", cause);
    }
  }

  emit(event: string, payload: Readonly<Record<string, unknown>>): void {
    try {
      this.host.events.emit(event, Object.freeze(payload));
    } catch (cause) {
      this.logError(
        "schedule.eventListenerFailed",
        `Schedule event "${event}" listener failed.`,
        cause,
        { eventName: event },
      );
    }
  }

  logError(
    event: string,
    message: string,
    error?: unknown,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    try {
      this.host.logger.error(message, error, { event, ...context });
    } catch {
      // 日志属于旁路能力
    }
  }

  logWarn(event: string, message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.host.logger.warn(message, { event, ...context });
    } catch {
      // 忽略日志输出异常
    }
  }

  logDebug(event: string, message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.host.logger.debug(message, { event, ...context });
    } catch {
      // 忽略日志输出异常
    }
  }
}
