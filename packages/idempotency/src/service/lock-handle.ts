import type {
  CompleteInput,
  IdempotencyClock,
  IdempotencyObservation,
  IdempotencyStore,
} from "../contracts.ts";
import { IdempotencyStoreError } from "../errors.ts";
import { IDEMPOTENCY_EVENTS } from "../events.ts";
import { assertPositiveInt, elapsedMs, safeReason } from "./options.ts";
import type { IdempotencyLockHandle } from "./types.ts";

export interface LockHandleDeps {
  readonly store: IdempotencyStore;
  readonly clock: IdempotencyClock;
  readonly defaultTtlMs: number;
  readonly activeTimers: Set<ReturnType<typeof setTimeout>>;
  readonly isClosed: () => boolean;
  readonly notifyWaiters: (key: string) => void;
  readonly emit: (event: string, payload: Readonly<Record<string, unknown>>) => void;
  readonly observe: (observation: IdempotencyObservation) => void;
  readonly logDebug: (message: string, context: Record<string, unknown>) => void;
  readonly logWarn: (message: string, context: Record<string, unknown>) => void;
  readonly logError: (message: string, error: unknown, context: Record<string, unknown>) => void;
}

/** 创建带自动续租心跳、栅栏令牌提交（fail-closed）与安全释放的活跃锁句柄。 */
export function createIdempotencyLockHandle<T = unknown>(
  deps: LockHandleDeps,
  key: string,
  lockToken: string,
  createdAt: number,
  fingerprint: string | undefined,
  lockTtlMs: number,
  renewIntervalMs: number,
  startedAt: number,
): IdempotencyLockHandle<T> {
  const {
    store,
    clock,
    defaultTtlMs,
    activeTimers,
    isClosed,
    notifyWaiters,
    emit,
    observe,
    logDebug,
    logWarn,
    logError,
  } = deps;

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stopHeartbeat = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      activeTimers.delete(timer);
      timer = undefined;
    }
  };

  const scheduleRenewal = (): void => {
    if (renewIntervalMs <= 0 || settled || isClosed()) return;
    timer = setTimeout(() => {
      if (timer !== undefined) {
        activeTimers.delete(timer);
        timer = undefined;
      }
      if (settled || isClosed()) return;
      const extStart = performance.now();
      void store.extend(key, lockToken, lockTtlMs).then(
        (ok) => {
          observe({
            operation: "extend",
            store: store.name,
            key,
            durationMs: elapsedMs(extStart),
          });
          if (ok) {
            scheduleRenewal();
          } else {
            stopHeartbeat();
          }
        },
        (cause) => {
          logWarn("Idempotency lock heartbeat extend failed", {
            event: IDEMPOTENCY_EVENTS.StoreFailed,
            key,
            store: store.name,
            operation: "extend",
            reason: safeReason(cause),
          });
          scheduleRenewal();
        },
      );
    }, renewIntervalMs);
    timer.unref?.();
    activeTimers.add(timer);
  };

  if (renewIntervalMs > 0) {
    scheduleRenewal();
  }

  return {
    key,
    lockToken,
    createdAt,
    ...(fingerprint === undefined ? {} : { fingerprint }),
    stopHeartbeat,
    complete: async <V = unknown>(value: V | undefined, ttlMs?: number): Promise<boolean> => {
      if (settled) return false;
      settled = true;
      stopHeartbeat();
      if (isClosed()) {
        notifyWaiters(key);
        return false;
      }

      const effectiveTtlMs = ttlMs === undefined ? defaultTtlMs : assertPositiveInt(ttlMs, "ttlMs");
      const input: CompleteInput<V> = {
        key,
        lockToken,
        ttlMs: effectiveTtlMs,
        createdAt,
        ...(fingerprint === undefined ? {} : { fingerprint }),
        ...(value === undefined ? {} : { value }),
      };
      try {
        const ok = await store.complete(input);
        const durationMs = elapsedMs(startedAt);
        if (ok) {
          logDebug("Idempotency record completed", {
            event: IDEMPOTENCY_EVENTS.RecordCompleted,
            key,
            store: store.name,
            ttlMs: effectiveTtlMs,
            durationMs,
          });
          emit(IDEMPOTENCY_EVENTS.RecordCompleted, {
            key,
            store: store.name,
            ttlMs: effectiveTtlMs,
            durationMs,
            timestamp: clock.now(),
          });
          observe({
            operation: "complete",
            store: store.name,
            key,
            durationMs,
            replayed: false,
          });
        } else {
          logWarn("Idempotency complete skipped because lock ownership was lost", {
            event: IDEMPOTENCY_EVENTS.RecordReleased,
            key,
            store: store.name,
            reason: "lock-lost",
            durationMs,
          });
        }
        return ok;
      } catch (cause) {
        const wrapped =
          cause instanceof IdempotencyStoreError
            ? cause
            : new IdempotencyStoreError(
                store.name,
                "complete",
                `Idempotency store "${store.name}" failed during "complete".`,
                { cause },
              );
        logError("Idempotency store complete failed", cause, {
          event: IDEMPOTENCY_EVENTS.StoreFailed,
          key,
          store: store.name,
          operation: "complete",
        });
        emit(IDEMPOTENCY_EVENTS.StoreFailed, {
          key,
          store: store.name,
          operation: "complete",
          // 提交失败一律 fail-closed：处理器已执行，静默返回 false 会让调用方拿到「假成功」。
          failureMode: "fail-closed",
          reason: safeReason(cause),
          timestamp: clock.now(),
        });
        observe({
          operation: "store-error",
          store: store.name,
          key,
          durationMs: elapsedMs(startedAt),
          error: wrapped,
        });
        // 向上抛出，让上层把「记录未持久化」转成明确的失败响应（HTTP 场景为 503）。
        throw wrapped;
      } finally {
        notifyWaiters(key);
      }
    },
    release: async (reason = "released"): Promise<boolean> => {
      if (settled) return false;
      settled = true;
      stopHeartbeat();
      if (isClosed()) {
        notifyWaiters(key);
        return false;
      }

      try {
        const ok = await store.release(key, lockToken);
        const durationMs = elapsedMs(startedAt);
        if (ok) {
          logDebug("Idempotency lock released", {
            event: IDEMPOTENCY_EVENTS.RecordReleased,
            key,
            store: store.name,
            reason,
            durationMs,
          });
          emit(IDEMPOTENCY_EVENTS.RecordReleased, {
            key,
            store: store.name,
            reason,
            timestamp: clock.now(),
          });
          observe({
            operation: "release",
            store: store.name,
            key,
            durationMs,
            replayed: false,
          });
        }
        return ok;
      } catch (cause) {
        logError("Idempotency store release failed", cause, {
          event: IDEMPOTENCY_EVENTS.StoreFailed,
          key,
          store: store.name,
          operation: "release",
        });
        observe({
          operation: "store-error",
          store: store.name,
          key,
          durationMs: elapsedMs(startedAt),
          error: cause,
        });
        return false;
      } finally {
        notifyWaiters(key);
      }
    },
  };
}
