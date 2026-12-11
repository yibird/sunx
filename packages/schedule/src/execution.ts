import type { Clock } from "./engine.ts";
import type { ScheduleErrorInfo, ScheduleRunResult, ScheduleStats } from "./types.ts";

/** 等在途任务结束或达到关闭时限；已结束的等待不会继续持有定时器。 */
export async function waitForRuns(
  clock: Clock,
  promises: readonly Promise<void>[],
  timeout: number,
): Promise<void> {
  if (!promises.length) return;
  const deadline = Promise.withResolvers<void>();
  const timer = clock.setTimeout(deadline.resolve, timeout);
  timer.unref?.();
  try {
    await Promise.race([Promise.allSettled(promises), deadline.promise]);
  } finally {
    clock.clearTimeout(timer);
  }
}

/** 安全地将任意抛出值转为字符串，防止无原型对象或抛错的 `toString()` 破坏结算流程。 */
function safeErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "[unprintable error]";
  }
}

/** 将任意未知异常规范化为冻结的结构化错误摘要。 */
export function scheduleErrorInfo(error: unknown, occurredAt: number): ScheduleErrorInfo {
  if (error instanceof Error) {
    return Object.freeze({
      name: error.name || "Error",
      message: error.message,
      occurredAt,
    });
  }
  return Object.freeze({
    name: "Error",
    message: safeErrorMessage(error),
    occurredAt,
  });
}

/** 冻结单次执行结果对象，防止外部修改快照状态。 */
export function freezeRunResult(result: ScheduleRunResult): ScheduleRunResult {
  return Object.freeze(result);
}

/** 冻结调度统计快照对象。 */
export function freezeStats(stats: ScheduleStats): ScheduleStats {
  return Object.freeze(stats);
}

/** 判断值是否为类 Promise（thenable），用于检测异步 `onError` 回调。 */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** 构造用于暂停、移除与关闭场景的标准取消原因。 */
export function abortReason(): DOMException {
  return new DOMException("Schedule execution aborted.", "AbortError");
}
