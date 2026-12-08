import type { QueueBackoffOptions } from "./contracts.ts";
import { QueueConfigurationError, QueueError } from "./errors.ts";

/** 支持的定时器最大毫秒数（与 32-bit 定时器上限对齐）。 */
export const MAX_BACKOFF_DELAY_MS = 2_147_483_647;

type QueueErrorConstructor = new (message: string, options?: ErrorOptions) => QueueError;

/**
 * 校验并冻结退避配置对象。
 * 可复用于模块默认配置、装饰器参数与单次入队选项校验。
 */
export function normalizeBackoffOptions(
  backoff: QueueBackoffOptions,
  label = "backoff",
  ErrorType: QueueErrorConstructor = QueueConfigurationError,
): QueueBackoffOptions {
  if (typeof backoff !== "object" || backoff === null || Array.isArray(backoff)) {
    throw new ErrorType(`${label} must be an object.`);
  }
  if (backoff.type !== "fixed" && backoff.type !== "exponential") {
    throw new ErrorType(`${label}.type must be "fixed" or "exponential".`);
  }
  if (
    typeof backoff.delayMs !== "number" ||
    !Number.isSafeInteger(backoff.delayMs) ||
    backoff.delayMs < 0 ||
    backoff.delayMs > MAX_BACKOFF_DELAY_MS
  ) {
    throw new ErrorType(
      `${label}.delayMs must be an integer between 0 and ${MAX_BACKOFF_DELAY_MS}.`,
    );
  }
  if (backoff.maxDelayMs !== undefined) {
    if (
      typeof backoff.maxDelayMs !== "number" ||
      !Number.isSafeInteger(backoff.maxDelayMs) ||
      backoff.maxDelayMs < 0 ||
      backoff.maxDelayMs > MAX_BACKOFF_DELAY_MS
    ) {
      throw new ErrorType(
        `${label}.maxDelayMs must be an integer between 0 and ${MAX_BACKOFF_DELAY_MS}.`,
      );
    }
  }
  if (backoff.jitter !== undefined && typeof backoff.jitter !== "boolean") {
    throw new ErrorType(`${label}.jitter must be a boolean.`);
  }

  return Object.freeze({
    type: backoff.type,
    delayMs: backoff.delayMs,
    ...(backoff.maxDelayMs === undefined ? {} : { maxDelayMs: backoff.maxDelayMs }),
    ...(backoff.jitter === undefined ? {} : { jitter: backoff.jitter }),
  });
}

/**
 * 根据失败后的尝试序号（1-based）计算下一次重试的等待毫秒数。
 *
 * - `fixed`: `delayMs`
 * - `exponential`: `min(delayMs * 2^(attempt - 1), maxDelayMs)`
 * - `jitter === true`: 在截断后的基础延迟上叠加 `[0, 0.25]` 比例的随机抖动，避免惊群重试
 */
export function calculateBackoffDelay(
  attempt: number,
  backoff: QueueBackoffOptions,
  random: () => number = Math.random,
): number {
  const normalized = normalizeBackoffOptions(backoff);
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;

  let delay: number;
  if (normalized.type === "fixed") {
    delay = normalized.delayMs;
  } else {
    // 防止极大重试次数导致 2^n 溢出为 Infinity
    const exponent = Math.min(safeAttempt - 1, 53);
    const scaled = normalized.delayMs * 2 ** exponent;
    delay = Number.isFinite(scaled) ? scaled : MAX_BACKOFF_DELAY_MS;
  }

  if (normalized.maxDelayMs !== undefined) {
    delay = Math.min(delay, normalized.maxDelayMs);
  }

  delay = Math.min(delay, MAX_BACKOFF_DELAY_MS);

  if (normalized.jitter && delay > 0) {
    const rawRandom = random();
    const factor = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0;
    delay = Math.min(MAX_BACKOFF_DELAY_MS, Math.round(delay * (1 + factor * 0.25)));
  }

  return Math.max(0, Math.round(delay));
}
