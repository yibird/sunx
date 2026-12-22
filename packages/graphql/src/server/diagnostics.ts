import type { EventBus } from "@sunxjs/core";

export function safeEmit(
  eventBus: EventBus | undefined,
  event: string,
  payload: Record<string, unknown>,
): void {
  if (!eventBus) return;
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(event, Object.freeze(payload));
  } catch {
    /* 隔离事件监听异常 */
  }
}

export function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 隔离日志异常 */
  }
}
