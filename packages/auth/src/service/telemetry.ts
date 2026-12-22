import type { EventBus, Logger } from "@sunxjs/core";
import type {
  AuthObservation,
  AuthObservationOutcome,
  AuthObserver,
  AuthOperationKind,
} from "../contracts.ts";
import type { AuthUnauthenticatedReason } from "../errors.ts";

export class AuthTelemetry {
  constructor(
    private readonly realm: string,
    private readonly logger: Logger,
    private readonly eventBus: EventBus | undefined,
    private readonly observers: AuthObserver[],
  ) {}

  emit(event: string, payload: Record<string, unknown>): void {
    if (!this.eventBus) return;
    try {
      this.eventBus.emit(event, Object.freeze(payload));
    } catch {
      // 事件总线监听异常隔离
    }
  }

  observe(
    operation: AuthOperationKind,
    outcome: AuthObservationOutcome,
    startedAt: number,
    reason?: AuthUnauthenticatedReason | string,
    error?: unknown,
  ): void {
    if (this.observers.length === 0) return;
    const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
    const observation: AuthObservation = Object.freeze({
      operation,
      outcome,
      realm: this.realm,
      durationMs,
      ...(reason === undefined ? {} : { reason }),
      ...(error === undefined ? {} : { error }),
    });
    for (const observer of this.observers) {
      try {
        const result = observer.onOperation?.(observation);
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 旁路观测异常隔离
      }
    }
  }

  warn(message: string, context: Record<string, unknown>): void {
    try {
      this.logger.warn(message, context);
    } catch {
      // 日志异常隔离
    }
  }

  error(message: string, error: unknown, context: Record<string, unknown>): void {
    try {
      this.logger.error(message, error, context);
    } catch {
      // 日志异常隔离
    }
  }
}
