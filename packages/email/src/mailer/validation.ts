import {
  isArray,
  isBoolean,
  isFunc,
  isNonNegativeInteger,
  isPositiveInteger,
  isString,
} from "@sunxjs/core/internal";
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
  if (!isString(transport.name) || transport.name.trim().length === 0) {
    throw new EmailConfigurationError("Email transport must expose a non-empty string name.");
  }
  if (!isFunc(transport.send)) {
    throw new EmailConfigurationError(`Email transport "${transport.name}" must implement send().`);
  }
  if (transport.sendBatch !== undefined && !isFunc(transport.sendBatch)) {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" sendBatch must be a function.`,
    );
  }
  if (transport.verify !== undefined && !isFunc(transport.verify)) {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" verify must be a function.`,
    );
  }
  if (transport.close !== undefined && !isFunc(transport.close)) {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" close must be a function.`,
    );
  }
}

export function assertClock(clock: EmailClock): void {
  if (
    typeof clock !== "object" ||
    clock === null ||
    !isFunc(clock.now) ||
    !isFunc(clock.monotonicNow) ||
    !isFunc(clock.sleep)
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
      delay: DEFAULT_RETRY_DELAY_MS,
      maxDelay: DEFAULT_RETRY_MAX_DELAY_MS,
      jitter: true,
    });
  }
  if (typeof retry !== "object" || retry === null || isArray(retry)) {
    throw new EmailConfigurationError("Mailer retry options must be an object.");
  }

  const maxAttempts = assertPositiveInteger(
    retry.maxAttempts,
    DEFAULT_RETRY_MAX_ATTEMPTS,
    "retry.maxAttempts",
  );
  const delay = assertNonNegativeInteger(retry.delay, DEFAULT_RETRY_DELAY_MS, "retry.delay");
  const defaultMaxDelay = Math.max(DEFAULT_RETRY_MAX_DELAY_MS, delay);
  const maxDelay = assertNonNegativeInteger(retry.maxDelay, defaultMaxDelay, "retry.maxDelay");
  if (maxDelay < delay) {
    throw new EmailConfigurationError(
      "retry.maxDelay must be greater than or equal to retry.delay.",
    );
  }
  const jitter = retry.jitter ?? true;
  if (!isBoolean(jitter)) {
    throw new EmailConfigurationError("retry.jitter must be a boolean.");
  }

  return Object.freeze({
    maxAttempts,
    delay,
    maxDelay,
    jitter,
  });
}

export function assertObserver(observer: EmailObserver, label: string): void {
  if (typeof observer !== "object" || observer === null || isArray(observer)) {
    throw new EmailConfigurationError(`Mailer ${label} must be an object.`);
  }
  if (observer.onOperation !== undefined && !isFunc(observer.onOperation)) {
    throw new EmailConfigurationError(`Mailer ${label}.onOperation must be a function.`);
  }
}
