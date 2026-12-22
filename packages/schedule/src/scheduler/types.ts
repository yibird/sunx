import type { Clock, EngineHandle, ScheduleEngine } from "../engine.ts";
import type {
  NormalizedScheduleDefinition,
  ScheduleErrorInfo,
  ScheduleRunResult,
  ScheduleSource,
  ScheduleTask,
} from "../types.ts";

/** 条目内部可变统计状态，对外通过 `freezeStats` 生成冻结快照。 */
export interface MutableStats {
  runs: number;
  succeeded: number;
  failed: number;
  skipped: number;
  timedOut: number;
  lastStartedAt?: number;
  lastFinishedAt?: number;
  lastDurationMs?: number;
  lastError?: ScheduleErrorInfo;
}

/**
 * 单次运行态执行记录。
 * 区分“逻辑完成（result，超时即落定）”与“物理落定（physical，底层 Promise 真正结束才释放槽位）”。
 */
export interface ActiveRun {
  readonly scheduleId: string;
  readonly runId: string;
  readonly trigger: "scheduled" | "manual";
  readonly scheduledAt: number;
  readonly startedAt: number;
  readonly startedMono: number;
  readonly controller: AbortController;
  resolveResult?: (result: ScheduleRunResult) => void;
  physical?: Promise<void>;
  resolvePhysical?: () => void;
  timeoutTimer?: ReturnType<Clock["setTimeout"]>;
  timedOut: boolean;
  logicalFinished: boolean;
  physicalSettled: boolean;
}

/** 单条已注册调度的内部运行态数据结构。 */
export interface EntryRuntime {
  readonly definition: NormalizedScheduleDefinition;
  task: ScheduleTask | undefined;
  readonly stats: MutableStats;
  desiredArmed: boolean;
  armed: boolean;
  /** 代次计数，用于在暂停、移除或重装后丢弃旧句柄可能残余的延迟回调。 */
  generation: number;
  handle: EngineHandle | undefined;
  onceStarted: boolean;
  onceTerminal: "completed" | "failed" | undefined;
  readonly activeRuns: Map<string, ActiveRun>;
  lastSkipWarnAt: number;
  suppressedSkipWarns: number;
}

/** 重复重叠跳过 WARN 日志节流窗口（毫秒）。 */
export const SKIP_WARN_THROTTLE_MS = 60_000;

/** 内部依赖注入扩展点，供单元测试替换虚拟时钟与触发引擎。 */
export interface SchedulerInternals {
  readonly clock?: Clock;
  readonly engine?: ScheduleEngine;
}

export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

export function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function newStats(): MutableStats {
  return { runs: 0, succeeded: 0, failed: 0, skipped: 0, timedOut: 0 };
}

export function sourceFromMetadata(
  module: string,
  provider: string,
  method: string,
): ScheduleSource {
  return Object.freeze({ type: "decorator", module, provider, method });
}
