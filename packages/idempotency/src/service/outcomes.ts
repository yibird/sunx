import type { EventBus, Logger } from "@sunxjs/core";
import type {
  IdempotencyClock,
  IdempotencyConflictStrategy,
  IdempotencyFailureMode,
  IdempotencyMode,
  IdempotencyObservation,
  IdempotencyObserver,
  IdempotencyRecord,
  IdempotencyStore,
} from "../contracts.ts";
import {
  IdempotencyConflictError,
  IdempotencyPayloadMismatchError,
  IdempotencyStoreError,
} from "../errors.ts";
import { IDEMPOTENCY_EVENTS } from "../events.ts";
import { elapsedMs, safeReason } from "./options.ts";
import type { IdempotencyBeginResult } from "./types.ts";

interface IdempotencyOutcomesHost {
  readonly store: IdempotencyStore;
  readonly logger: Logger | undefined;
  readonly eventBus: EventBus | undefined;
  readonly observers: IdempotencyObserver[];
  readonly clock: IdempotencyClock;
}

export class IdempotencyOutcomes {
  constructor(private readonly host: IdempotencyOutcomesHost) {}

  assertFingerprintMatch(
    key: string,
    record: IdempotencyRecord<unknown>,
    incomingFingerprint: string | undefined,
    startedAt: number,
  ): void {
    // 指纹校验必须 fail-closed：只要已存记录带指纹，本次请求就必须携带完全一致的指纹；
    // 「一方有指纹、另一方没有」同样视为不匹配，否则攻击者或缺陷客户端可用同一 Key 换 Body 重放。
    if (incomingFingerprint !== record.fingerprint) {
      const durationMs = elapsedMs(startedAt);
      this.logWarn("Idempotency request fingerprint mismatch", {
        event: IDEMPOTENCY_EVENTS.RecordMismatch,
        key,
        store: this.host.store.name,
        durationMs,
      });
      this.emit(IDEMPOTENCY_EVENTS.RecordMismatch, {
        key,
        store: this.host.store.name,
        timestamp: this.host.clock.now(),
      });
      this.observe({
        operation: "mismatch",
        store: this.host.store.name,
        key,
        durationMs,
        replayed: false,
      });
      throw new IdempotencyPayloadMismatchError(key);
    }
  }

  handleCompletedHit<T>(
    key: string,
    record: IdempotencyRecord<T>,
    mode: IdempotencyMode,
    waited: boolean,
    startedAt: number,
  ): IdempotencyBeginResult<T> {
    if (mode === "lock-only") {
      this.recordConflict(key, "completed", "reject", startedAt);
      throw new IdempotencyConflictError(key, "completed");
    }
    const durationMs = elapsedMs(startedAt);
    this.logDebug("Idempotency record replayed", {
      event: IDEMPOTENCY_EVENTS.RecordReplayed,
      key,
      store: this.host.store.name,
      waited,
      durationMs,
    });
    this.emit(IDEMPOTENCY_EVENTS.RecordReplayed, {
      key,
      store: this.host.store.name,
      waited,
      durationMs,
      timestamp: this.host.clock.now(),
    });
    this.observe({
      operation: "replay",
      store: this.host.store.name,
      key,
      durationMs,
      replayed: true,
    });
    return { status: "replayed", record, waited };
  }

  recordConflict(
    key: string,
    reason: "in-flight" | "completed",
    strategy: IdempotencyConflictStrategy,
    startedAt: number,
  ): void {
    const durationMs = elapsedMs(startedAt);
    this.logDebug("Idempotency conflict detected", {
      event: IDEMPOTENCY_EVENTS.RecordConflict,
      key,
      store: this.host.store.name,
      reason,
      strategy,
      durationMs,
    });
    this.emit(IDEMPOTENCY_EVENTS.RecordConflict, {
      key,
      store: this.host.store.name,
      reason,
      strategy,
      timestamp: this.host.clock.now(),
    });
    this.observe({
      operation: "conflict",
      store: this.host.store.name,
      key,
      durationMs,
      replayed: false,
    });
  }

  handleStoreFailure(
    key: string,
    operation: string,
    failureMode: IdempotencyFailureMode,
    error: unknown,
    startedAt: number,
  ): IdempotencyBeginResult<never> {
    const durationMs = elapsedMs(startedAt);
    const wrapped =
      error instanceof IdempotencyStoreError
        ? error
        : new IdempotencyStoreError(
            this.host.store.name,
            operation,
            `Idempotency store "${this.host.store.name}" failed during "${operation}".`,
            { cause: error },
          );

    this.logWarn("Idempotency store operation failed", {
      event: IDEMPOTENCY_EVENTS.StoreFailed,
      key,
      store: this.host.store.name,
      operation,
      failureMode,
      reason: safeReason(error),
      durationMs,
    });
    this.emit(IDEMPOTENCY_EVENTS.StoreFailed, {
      key,
      store: this.host.store.name,
      operation,
      failureMode,
      reason: safeReason(error),
      timestamp: this.host.clock.now(),
    });
    this.observe({
      operation: "store-error",
      store: this.host.store.name,
      key,
      durationMs,
      error: wrapped,
    });

    if (failureMode === "fail-open") {
      return { status: "bypassed", reason: "store-error", error: wrapped };
    }
    throw wrapped;
  }

  emit(event: string, payload: Readonly<Record<string, unknown>>): void {
    if (this.host.eventBus === undefined) return;
    try {
      const frozen = Object.freeze({ ...payload });
      this.host.eventBus.emit(event, frozen);
    } catch {
      // 事件发布属于旁路通知，绝不影响主流程
    }
  }

  observe(observation: IdempotencyObservation): void {
    if (this.host.observers.length === 0) return;
    const frozen = Object.freeze(observation);
    for (const observer of this.host.observers) {
      try {
        const result = observer.onOperation(frozen);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 观测钩子异常完全隔离
      }
    }
  }

  logDebug(message: string, context: Record<string, unknown>): void {
    try {
      this.host.logger?.debug(message, context);
    } catch {
      // 日志异常完全隔离
    }
  }

  logWarn(message: string, context: Record<string, unknown>): void {
    try {
      this.host.logger?.warn(message, context);
    } catch {
      // 日志异常完全隔离
    }
  }

  logError(message: string, error: unknown, context: Record<string, unknown>): void {
    try {
      this.host.logger?.error(message, error, context);
    } catch {
      // 日志异常完全隔离
    }
  }
}
