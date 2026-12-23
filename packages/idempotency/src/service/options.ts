import { isNonNegativeInteger, isPositiveInteger, isRecord } from "@sunxjs/core/internal";
import type {
  IdempotencyConflictStrategy,
  IdempotencyFailureMode,
  IdempotencyMode,
  IdempotencyStore,
} from "../contracts.ts";
import { IdempotencyConfigurationError } from "../errors.ts";
import type { RedisIdempotencyClient } from "../stores/redis/index.ts";

export const DEFAULT_TTL_MS = 86_400_000;
export const DEFAULT_LOCK_TTL_MS = 30_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_INTERVAL_MS = 50;
export const DEFAULT_MAX_KEY_LENGTH = 256;
export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

export function isRedisClient(value: unknown): value is RedisIdempotencyClient {
  return isRecord(value) && (typeof value.send === "function" || typeof value.call === "function");
}

export function assertPositiveInt(value: unknown, label: string): number {
  if (!isPositiveInteger(value)) {
    throw new IdempotencyConfigurationError(`${label} must be a positive integer.`);
  }
  return value;
}

export function assertNonNegativeInt(value: unknown, label: string): number {
  if (!isNonNegativeInteger(value)) {
    throw new IdempotencyConfigurationError(`${label} must be a non-negative integer.`);
  }
  return value;
}

export function assertMode(value: unknown): IdempotencyMode {
  if (value !== "replay" && value !== "lock-only") {
    throw new IdempotencyConfigurationError('mode must be "replay" or "lock-only".');
  }
  return value;
}

export function assertConflictStrategy(value: unknown): IdempotencyConflictStrategy {
  if (value !== "reject" && value !== "wait") {
    throw new IdempotencyConfigurationError('onConflict must be "reject" or "wait".');
  }
  return value;
}

export function assertFailureMode(value: unknown): IdempotencyFailureMode {
  if (value !== "fail-closed" && value !== "fail-open") {
    throw new IdempotencyConfigurationError('failureMode must be "fail-closed" or "fail-open".');
  }
  return value;
}

export function resolveDefaultRenewInterval(lockTtl: number, explicit: number | undefined): number {
  if (explicit !== undefined) {
    return assertNonNegativeInt(explicit, "renewInterval");
  }
  return lockTtl >= 3_000 ? Math.floor(lockTtl / 3) : 0;
}

export function isIdempotencyStore(value: unknown): value is IdempotencyStore {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.acquire === "function" &&
    typeof value.complete === "function" &&
    typeof value.release === "function" &&
    typeof value.extend === "function" &&
    typeof value.get === "function" &&
    typeof value.delete === "function"
  );
}

/** 急切校验 `IdempotencyServiceOptions`，供 `IdempotencyModule.forRoot()` 与构造函数复用。 */
export function validateIdempotencyServiceOptions(options: unknown): void {
  if (options === undefined) return;
  if (!isRecord(options)) {
    throw new IdempotencyConfigurationError("IdempotencyService options must be an object.");
  }
  if (options.store !== undefined && options.redis !== undefined) {
    throw new IdempotencyConfigurationError(
      'Cannot specify both "store" and "redis" in IdempotencyService options.',
    );
  }
  if (options.store !== undefined && !isIdempotencyStore(options.store)) {
    throw new IdempotencyConfigurationError(
      "IdempotencyService store must implement IdempotencyStore.",
    );
  }
  if (options.redis !== undefined && !isRecord(options.redis)) {
    throw new IdempotencyConfigurationError(
      "IdempotencyService redis must be a Redis client or RedisIdempotencyStoreOptions.",
    );
  }
  if (options.ownsStore !== undefined && typeof options.ownsStore !== "boolean") {
    throw new IdempotencyConfigurationError("ownsStore must be a boolean.");
  }
  if (options.ttl !== undefined) assertPositiveInt(options.ttl, "ttl");
  if (options.lockTtl !== undefined) assertPositiveInt(options.lockTtl, "lockTtl");
  if (options.renewInterval !== undefined) {
    assertNonNegativeInt(options.renewInterval, "renewInterval");
  }
  if (options.mode !== undefined) assertMode(options.mode);
  if (options.onConflict !== undefined) assertConflictStrategy(options.onConflict);
  if (options.waitTimeout !== undefined) assertPositiveInt(options.waitTimeout, "waitTimeout");
  if (options.pollInterval !== undefined) {
    assertPositiveInt(options.pollInterval, "pollInterval");
  }
  if (options.failureMode !== undefined) assertFailureMode(options.failureMode);
  if (options.maxKeyLength !== undefined) assertPositiveInt(options.maxKeyLength, "maxKeyLength");
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();

    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function waitForSignalOrTimeout(
  waiter: Promise<void>,
  timeout: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finishResolve = (): void => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      if (done) return;
      done = true;
      cleanup();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(finishResolve, timeout);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    waiter.then(finishResolve, finishResolve);
  });
}

export function safeReason(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

export function elapsed(startedAt: number): number {
  return Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
}
