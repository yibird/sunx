import type { EventBus } from "@sunxjs/core";

export function safeEmit(
  eventBus: EventBus,
  event: string,
  payload: Record<string, unknown>,
): void {
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(event, Object.freeze(payload));
  } catch {
    /* 事件旁路异常隔离 */
  }
}

export function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 日志旁路异常隔离 */
  }
}
