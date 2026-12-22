import { isNonNegativeInteger, isPositiveInteger } from "@sunxjs/core/internal";
import type { EmailClock, EmailObserver, EmailRetryOptions, EmailTransport } from "../contracts.ts";
import { EmailConfigurationError } from "../errors.ts";
import {
  DEFAULT_RETRY_MAX_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  type NormalizedRetryConfig,
} from "./config.ts";

export function assertPositiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!isPositiveInteger(resolved)) {
    throw new EmailConfigurationError(`${name} must be a positive integer.`);
  }
  return resolved;
}

function assertNonNegativeInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!isNonNegativeInteger(resolved)) {
    throw new EmailConfigurationError(`${name} must be a non-negative integer.`);
  }
  return resolved;
}

export function assertTransport(transport: EmailTransport): void {
  if (typeof transport !== "object" || transport === null) {
    throw new EmailConfigurationError(
      "Email transport must be an object implementing EmailTransport.",
    );
  }
  if (typeof transport.name !== "string" || transport.name.trim().length === 0) {
    throw new EmailConfigurationError("Email transport must expose a non-empty string name.");
  }
  if (typeof transport.send !== "function") {
    throw new EmailConfigurationError(`Email transport "${transport.name}" must implement send().`);
  }
  if (transport.sendBatch !== undefined && typeof transport.sendBatch !== "function") {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" sendBatch must be a function.`,
    );
  }
  if (transport.verify !== undefined && typeof transport.verify !== "function") {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" verify must be a function.`,
    );
  }
  if (transport.close !== undefined && typeof transport.close !== "function") {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" close must be a function.`,
    );
  }
}

export function assertClock(clock: EmailClock): void {
  if (
    typeof clock !== "object" ||
    clock === null ||
    typeof clock.now !== "function" ||
    typeof clock.monotonicNow !== "function" ||
    typeof clock.sleep !== "function"
  ) {
    throw new EmailConfigurationError(
      "Email clock must implement now(), monotonicNow(), and sleep().",
    );
  }
}

export function normalizeRetryConfig(retry: EmailRetryOptions | undefined): NormalizedRetryConfig {
  if (retry === undefined) {
    return Object.freeze({
      maxAttempts: DEFAULT_RETRY_MAX_ATTEMPTS,
      delayMs: DEFAULT_RETRY_DELAY_MS,
      maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
      jitter: true,
    });
  }
  if (typeof retry !== "object" || retry === null || Array.isArray(retry)) {
    throw new EmailConfigurationError("Mailer retry options must be an object.");
  }

  const maxAttempts = assertPositiveInteger(
    retry.maxAttempts,
    DEFAULT_RETRY_MAX_ATTEMPTS,
    "retry.maxAttempts",
  );
  const delayMs = assertNonNegativeInteger(retry.delayMs, DEFAULT_RETRY_DELAY_MS, "retry.delayMs");
  const defaultMaxDelay = Math.max(DEFAULT_RETRY_MAX_DELAY_MS, delayMs);
  const maxDelayMs = assertNonNegativeInteger(
    retry.maxDelayMs,
    defaultMaxDelay,
    "retry.maxDelayMs",
  );
  if (maxDelayMs < delayMs) {
    throw new EmailConfigurationError(
      "retry.maxDelayMs must be greater than or equal to retry.delayMs.",
    );
  }
  const jitter = retry.jitter ?? true;
  if (typeof jitter !== "boolean") {
    throw new EmailConfigurationError("retry.jitter must be a boolean.");
  }

  return Object.freeze({
    maxAttempts,
    delayMs,
    maxDelayMs,
    jitter,
  });
}

export function assertObserver(observer: EmailObserver, label: string): void {
  if (typeof observer !== "object" || observer === null || Array.isArray(observer)) {
    throw new EmailConfigurationError(`Mailer ${label} must be an object.`);
  }
  if (observer.onOperation !== undefined && typeof observer.onOperation !== "function") {
    throw new EmailConfigurationError(`Mailer ${label}.onOperation must be a function.`);
  }
}
