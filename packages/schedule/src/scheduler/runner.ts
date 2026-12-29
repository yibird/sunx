import { isThenableObject } from "@sunxjs/core/internal";
import type {
  ScheduleExecutionWrapContext,
  ScheduleExecutionWrapper,
  ScheduleLock,
  ScheduleLockLease,
  ScheduleTask,
  ScheduleTaskContext,
} from "../types.ts";
import type { ActiveRun, EntryRuntime } from "./types.ts";

export interface ScheduleRunnerHost {
  isDisposed(): boolean;
  settle(entry: EntryRuntime, run: ActiveRun, failed: boolean, error: unknown): void;
  settleSkipped(entry: EntryRuntime, run: ActiveRun, reason: "wrapper" | "lock"): void;
  logError(
    event: string,
    message: string,
    error?: unknown,
    context?: Readonly<Record<string, unknown>>,
  ): void;
  logDebug(event: string, message: string, context?: Readonly<Record<string, unknown>>): void;
}

async function releaseLock(
  host: ScheduleRunnerHost,
  entry: EntryRuntime,
  run: ActiveRun,
  lease: ScheduleLockLease,
): Promise<void> {
  try {
    await lease.release();
  } catch (cause) {
    host.logError(
      "schedule.lockReleaseFailed",
      `Schedule "${entry.definition.id}" failed to release its distributed lock.`,
      cause,
      { schedule: entry.definition.id, runId: run.runId },
    );
  }
}

/**
 * 在可选 `wrapExecution` 钩子环绕下执行单次任务：
 * - `next()` 幂等且仅触发一次真实任务；
 * - 钩子正常返回且未调用 `next()` 时视为有意跳过本次执行；
 * - 钩子在调用 `next()` 前抛错/拒绝时回退直接执行任务；调用后抛错不覆盖真实结果。
 */
export function executeWithWrapper(
  host: ScheduleRunnerHost,
  entry: EntryRuntime,
  run: ActiveRun,
  task: ScheduleTask,
  context: ScheduleTaskContext,
  wrapExecution: ScheduleExecutionWrapper,
  onSkipped?: () => void | Promise<void>,
): void {
  let invoked = false;
  let abandoned = false;
  let taskSettled = false;
  let taskFailed = false;
  let taskError: unknown;
  let taskPromise: Promise<void> | undefined;

  const invokeTask = (): Promise<void> => {
    if (taskPromise !== undefined) return taskPromise;
    if (abandoned) {
      taskPromise = Promise.resolve();
      return taskPromise;
    }
    invoked = true;
    let output: unknown;
    try {
      output = task(context);
    } catch (cause) {
      taskSettled = true;
      taskFailed = true;
      taskError = cause;
      taskPromise = Promise.reject(cause);
      void taskPromise.catch(() => {});
      return taskPromise;
    }
    taskPromise = Promise.resolve(output).then(
      () => {
        taskSettled = true;
      },
      (cause) => {
        taskSettled = true;
        taskFailed = true;
        taskError = cause;
        throw cause;
      },
    );
    void taskPromise.catch(() => {});
    return taskPromise;
  };

  const settleFromTask = (): void => {
    if (taskSettled) {
      host.settle(entry, run, taskFailed, taskError);
      return;
    }
    if (!invoked && (run.timedOut || host.isDisposed())) {
      abandoned = true;
      if (onSkipped) {
        void Promise.resolve()
          .then(() => onSkipped())
          .catch(() => undefined)
          .then(() => {
            host.settle(entry, run, true, undefined);
          });
        return;
      }
      host.settle(entry, run, true, undefined);
      return;
    }
    void invokeTask().then(
      () => host.settle(entry, run, false, undefined),
      (cause) => host.settle(entry, run, true, cause),
    );
  };

  const wrapContext: ScheduleExecutionWrapContext = Object.freeze({
    scheduleId: entry.definition.id,
    name: entry.definition.id,
    runId: run.runId,
    attempt: 1,
  });

  let wrapped: unknown;
  try {
    wrapped = wrapExecution(wrapContext, invokeTask);
  } catch (cause) {
    host.logError(
      "schedule.wrapExecutionFailed",
      `Schedule "${entry.definition.id}" wrapExecution hook threw.`,
      cause,
      { schedule: entry.definition.id, runId: run.runId },
    );
    settleFromTask();
    return;
  }

  void Promise.resolve(wrapped).then(
    () => {
      if (!invoked) {
        abandoned = true;
        host.logDebug(
          "schedule.wrapExecutionSkippedNext",
          `Schedule "${entry.definition.id}" wrapExecution hook completed without calling next(); skipping run.`,
          { schedule: entry.definition.id, runId: run.runId },
        );
        if (onSkipped) {
          void Promise.resolve()
            .then(() => onSkipped())
            .catch(() => undefined)
            .then(() => {
              host.settleSkipped(entry, run, "wrapper");
            });
          return;
        }
        host.settleSkipped(entry, run, "wrapper");
        return;
      }
      settleFromTask();
    },
    (cause) => {
      if (!invoked || !taskFailed || cause !== taskError) {
        host.logError(
          "schedule.wrapExecutionFailed",
          `Schedule "${entry.definition.id}" wrapExecution hook failed.`,
          cause,
          { schedule: entry.definition.id, runId: run.runId },
        );
      }
      settleFromTask();
    },
  );
}

/** 在分布式锁保护下执行单次调度任务；未抢到锁时按 `"lock"` 原因跳过。 */
export function executeWithLock(
  host: ScheduleRunnerHost,
  entry: EntryRuntime,
  run: ActiveRun,
  task: ScheduleTask,
  context: ScheduleTaskContext,
  lock: ScheduleLock,
  wrapExecution: ScheduleExecutionWrapper | undefined,
): void {
  let acquirePromise: Promise<ScheduleLockLease | null | undefined>;
  try {
    acquirePromise = Promise.resolve(lock.acquire(entry.definition.id, context));
  } catch (cause) {
    host.settle(entry, run, true, cause);
    return;
  }

  void acquirePromise.then(
    (lease) => {
      if (lease === null || lease === undefined) {
        host.settleSkipped(entry, run, "lock");
        return;
      }
      let releasePromise: Promise<void> | undefined;
      const releaseOnce = (): Promise<void> => {
        if (releasePromise === undefined) {
          releasePromise = releaseLock(host, entry, run, lease);
        }
        return releasePromise;
      };
      if (run.timedOut || host.isDisposed()) {
        void releaseOnce().then(() => {
          host.settle(entry, run, true, undefined);
        });
        return;
      }
      const guardedTask: ScheduleTask = async (taskContext) => {
        try {
          await task(taskContext);
        } finally {
          await releaseOnce();
        }
      };
      if (wrapExecution !== undefined) {
        executeWithWrapper(host, entry, run, guardedTask, context, wrapExecution, releaseOnce);
        return;
      }
      let output: unknown;
      let asyncOutput: boolean;
      try {
        output = guardedTask(context);
        asyncOutput = isThenableObject(output);
      } catch (cause) {
        host.settle(entry, run, true, cause);
        return;
      }
      if (asyncOutput) {
        void Promise.resolve(output).then(
          () => host.settle(entry, run, false, undefined),
          (cause) => host.settle(entry, run, true, cause),
        );
      } else {
        host.settle(entry, run, false, undefined);
      }
    },
    (cause) => {
      host.settle(entry, run, true, cause);
    },
  );
}
