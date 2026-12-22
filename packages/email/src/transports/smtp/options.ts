import { EmailConfigurationError } from "../../errors.ts";
import type { SmtpConnectionOptions, SmtpEmailTransportOptions } from "./contracts.ts";

export function normalizeAddressStrings(
  values: readonly unknown[] | undefined,
  fallback: readonly string[],
): readonly string[] {
  if (!Array.isArray(values) || values.length === 0) {
    return fallback;
  }
  const list: string[] = [];
  for (const item of values) {
    if (typeof item === "string" && item.length > 0) {
      list.push(item);
    } else if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as { address?: unknown }).address === "string"
    ) {
      list.push((item as { address: string }).address);
    }
  }
  return list.length > 0 ? Object.freeze(list) : fallback;
}

export function extractConnectionOptions(
  options: SmtpEmailTransportOptions,
): SmtpConnectionOptions | string {
  if (options.url !== undefined) {
    return options.url;
  }
  return {
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.secure === undefined ? {} : { secure: options.secure }),
    ...(options.auth === undefined ? {} : { auth: { ...options.auth } }),
    ...(options.pool === undefined ? {} : { pool: options.pool }),
    ...(options.tls === undefined ? {} : { tls: { ...options.tls } }),
    ...(options.connectionTimeout === undefined
      ? {}
      : { connectionTimeout: options.connectionTimeout }),
    ...(options.greetingTimeout === undefined ? {} : { greetingTimeout: options.greetingTimeout }),
    ...(options.socketTimeout === undefined ? {} : { socketTimeout: options.socketTimeout }),
  };
}

export function assertPositiveTimeout(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new EmailConfigurationError(`SmtpEmailTransport ${name} must be a positive integer.`);
  }
}
