import { HttpError } from "@sunxjs/http";
import {
  IdempotencyConflictError,
  IdempotencyKeyError,
  IdempotencyKeyMissingError,
  IdempotencyPayloadMismatchError,
  IdempotencyResponseTooLargeError,
  IdempotencyStoreError,
} from "../errors.ts";

/** 将幂等领域错误映射为语义准确的 `@sunxjs/http` `HttpError`。 */
export function mapIdempotencyErrorToHttp(error: unknown, retryAfterSeconds: number): never {
  if (error instanceof IdempotencyKeyMissingError) {
    throw new HttpError(400, error.message, {
      cause: error,
    });
  }
  if (error instanceof IdempotencyKeyError) {
    throw new HttpError(400, error.message, {
      cause: error,
    });
  }
  if (error instanceof IdempotencyPayloadMismatchError) {
    throw new HttpError(422, error.message, {
      cause: error,
    });
  }
  if (error instanceof IdempotencyConflictError) {
    const headers =
      error.reason === "in-flight" && retryAfterSeconds > 0
        ? { "retry-after": String(retryAfterSeconds) }
        : undefined;
    throw new HttpError(409, error.message, {
      cause: error,
      ...(headers === undefined ? {} : { headers }),
    });
  }
  if (error instanceof IdempotencyStoreError) {
    throw new HttpError(503, "Idempotency service temporarily unavailable.", {
      cause: error,
    });
  }
  if (error instanceof IdempotencyResponseTooLargeError) {
    throw new HttpError(500, "Idempotent response exceeded maximum cacheable size.", {
      cause: error,
      expose: false,
    });
  }
  throw error;
}
