import type { EventBus } from "@sunxjs/core";

export function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 日志旁路异常隔离 */
  }
}

export function safeEmit(eventBus: EventBus | undefined, event: string, payload: unknown): void {
  if (!eventBus) return;
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(
      event,
      Object.freeze(payload as Record<string, unknown>),
    );
  } catch {
    /* 事件旁路异常隔离 */
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
