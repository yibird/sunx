import { isNonArrayObject, isRecord } from "@sunxjs/core/internal";
import { MAX_BACKOFF_DELAY_MS, normalizeBackoffOptions } from "../backoff.ts";
import type { EnqueueOptions, ListDeadLettersOptions, QueueBackoffOptions } from "../contracts.ts";
import { QueueDefinitionError } from "../errors.ts";
import {
  EMPTY_HEADERS,
  EMPTY_PROCESSOR_OPTIONS,
  DEFAULT_NORMALIZED_ENQUEUE_OPTIONS,
} from "./defaults.ts";
import type { ProcessorOptions } from "./types.ts";
import { type ErrorClass, assertInteger, assertJobId } from "./validation.ts";

/** 校验并复制字符串 Headers。 */
export function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  label = "headers",
): Readonly<Record<string, string>> {
  if (headers === undefined) return EMPTY_HEADERS;
  if (!isRecord(headers)) {
    throw new QueueDefinitionError(
      `${label} must be a plain object mapping string keys to string values.`,
    );
  }
  const entries = Object.entries(headers);
  if (entries.length === 0) return EMPTY_HEADERS;
  const copy: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (typeof value !== "string") {
      throw new QueueDefinitionError(`${label}["${key}"] must be a string.`);
    }
    copy[key] = value;
  }
  return Object.freeze(copy);
}

/** 校验处理器/Worker 可选参数（`@Processor`、`registerWorker` 共用）。 */
export function normalizeProcessorOptions(
  options: ProcessorOptions | undefined,
  label: string,
  ErrorType: ErrorClass = QueueDefinitionError,
): ProcessorOptions {
  if (options === undefined) return EMPTY_PROCESSOR_OPTIONS;
  if (!isNonArrayObject(options)) {
    throw new ErrorType(`${label}: options must be an object.`);
  }
  const concurrency =
    options.concurrency === undefined
      ? undefined
      : assertInteger(
          options.concurrency,
          1,
          Number.MAX_SAFE_INTEGER,
          `${label}: concurrency`,
          ErrorType,
        );
  const timeout =
    options.timeout === undefined
      ? undefined
      : assertInteger(options.timeout, 1, MAX_BACKOFF_DELAY_MS, `${label}: timeout`, ErrorType);
  const maxAttempts =
    options.maxAttempts === undefined
      ? undefined
      : assertInteger(
          options.maxAttempts,
          1,
          Number.MAX_SAFE_INTEGER,
          `${label}: maxAttempts`,
          ErrorType,
        );
  const backoff =
    options.backoff === undefined
      ? undefined
      : normalizeBackoffOptions(options.backoff, `${label}: backoff`, ErrorType);

  return Object.freeze({
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(backoff === undefined ? {} : { backoff }),
  });
}

/** 校验并归一化单次入队选项。 */
export function normalizeEnqueueOptions(options: EnqueueOptions | undefined): {
  readonly jobId?: string;
  readonly delayMs: number;
  readonly priority?: number;
  readonly maxAttempts?: number;
  readonly backoff?: QueueBackoffOptions;
  readonly timeout?: number;
  readonly deduplicationTtlMs?: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
} {
  if (options === undefined) {
    return DEFAULT_NORMALIZED_ENQUEUE_OPTIONS;
  }
  if (!isNonArrayObject(options)) {
    throw new QueueDefinitionError("Enqueue options must be an object.");
  }
  const jobId =
    options.jobId === undefined ? undefined : assertJobId(options.jobId, "options.jobId");
  const delayMs =
    options.delayMs === undefined
      ? 0
      : assertInteger(
          options.delayMs,
          0,
          MAX_BACKOFF_DELAY_MS,
          "options.delayMs",
          QueueDefinitionError,
        );
  const priority =
    options.priority === undefined
      ? undefined
      : assertInteger(
          options.priority,
          0,
          Number.MAX_SAFE_INTEGER,
          "options.priority",
          QueueDefinitionError,
        );
  const maxAttempts =
    options.maxAttempts === undefined
      ? undefined
      : assertInteger(
          options.maxAttempts,
          1,
          Number.MAX_SAFE_INTEGER,
          "options.maxAttempts",
          QueueDefinitionError,
        );
  const backoff =
    options.backoff === undefined
      ? undefined
      : normalizeBackoffOptions(options.backoff, "options.backoff", QueueDefinitionError);
  const timeout =
    options.timeout === undefined
      ? undefined
      : assertInteger(
          options.timeout,
          1,
          MAX_BACKOFF_DELAY_MS,
          "options.timeout",
          QueueDefinitionError,
        );
  const deduplicationTtlMs =
    options.deduplicationTtlMs === undefined
      ? undefined
      : assertInteger(
          options.deduplicationTtlMs,
          1,
          MAX_BACKOFF_DELAY_MS,
          "options.deduplicationTtlMs",
          QueueDefinitionError,
        );
  const headers = normalizeHeaders(options.headers, "options.headers");
  if (options.driverOptions !== undefined && !isRecord(options.driverOptions)) {
    throw new QueueDefinitionError("options.driverOptions must be a plain object.");
  }

  return Object.freeze({
    ...(jobId === undefined ? {} : { jobId }),
    delayMs,
    ...(priority === undefined ? {} : { priority }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(backoff === undefined ? {} : { backoff }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(deduplicationTtlMs === undefined ? {} : { deduplicationTtlMs }),
    headers,
    ...(options.driverOptions === undefined
      ? {}
      : { driverOptions: Object.freeze({ ...options.driverOptions }) }),
  });
}

/** 校验并归一化死信分页查询参数。 */
export function normalizeListDeadLettersOptions(options: ListDeadLettersOptions | undefined): {
  readonly limit: number;
  readonly offset: number;
} {
  if (options === undefined) return { limit: 100, offset: 0 };
  if (!isRecord(options)) {
    throw new QueueDefinitionError("listDeadLetters options must be an object.");
  }
  const limit =
    options.limit === undefined
      ? 100
      : assertInteger(options.limit, 1, 10_000, "options.limit", QueueDefinitionError);
  const offset =
    options.offset === undefined
      ? 0
      : assertInteger(
          options.offset,
          0,
          Number.MAX_SAFE_INTEGER,
          "options.offset",
          QueueDefinitionError,
        );
  return { limit, offset };
}
