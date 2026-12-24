import type { QueueBackoffOptions } from "./contracts.ts";
import { QueueConfigurationError, QueueError } from "./errors.ts";
import { isArray, isBoolean, isNumber } from "@sunxjs/core/internal";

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
  if (typeof backoff !== "object" || backoff === null || isArray(backoff)) {
    throw new ErrorType(`${label} must be an object.`);
  }
  if (backoff.type !== "fixed" && backoff.type !== "exponential") {
    throw new ErrorType(`${label}.type must be "fixed" or "exponential".`);
  }
  if (
    !isNumber(backoff.delay) ||
    !Number.isSafeInteger(backoff.delay) ||
    backoff.delay < 0 ||
    backoff.delay > MAX_BACKOFF_DELAY_MS
  ) {
    throw new ErrorType(`${label}.delay must be an integer between 0 and ${MAX_BACKOFF_DELAY_MS}.`);
  }
  if (backoff.maxDelay !== undefined) {
    if (
      !isNumber(backoff.maxDelay) ||
      !Number.isSafeInteger(backoff.maxDelay) ||
      backoff.maxDelay < 0 ||
      backoff.maxDelay > MAX_BACKOFF_DELAY_MS
    ) {
      throw new ErrorType(
        `${label}.maxDelay must be an integer between 0 and ${MAX_BACKOFF_DELAY_MS}.`,
      );
    }
  }
  if (backoff.jitter !== undefined && !isBoolean(backoff.jitter)) {
    throw new ErrorType(`${label}.jitter must be a boolean.`);
  }

  return Object.freeze({
    type: backoff.type,
    delay: backoff.delay,
    ...(backoff.maxDelay === undefined ? {} : { maxDelay: backoff.maxDelay }),
    ...(backoff.jitter === undefined ? {} : { jitter: backoff.jitter }),
  });
}

/**
 * 根据失败后的尝试序号（1-based）计算下一次重试的等待毫秒数。
 *
 * - `fixed`: `delay`
 * - `exponential`: `min(delay * 2^(attempt - 1), maxDelay)`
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
    delay = normalized.delay;
  } else {
    // 防止极大重试次数导致 2^n 溢出为 Infinity
    const exponent = Math.min(safeAttempt - 1, 53);
    const scaled = normalized.delay * 2 ** exponent;
    delay = Number.isFinite(scaled) ? scaled : MAX_BACKOFF_DELAY_MS;
  }

  if (normalized.maxDelay !== undefined) {
    delay = Math.min(delay, normalized.maxDelay);
  }

  delay = Math.min(delay, MAX_BACKOFF_DELAY_MS);

  if (normalized.jitter && delay > 0) {
    const rawRandom = random();
    const factor = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0;
    delay = Math.min(MAX_BACKOFF_DELAY_MS, Math.round(delay * (1 + factor * 0.25)));
  }

  return Math.max(0, Math.round(delay));
}
