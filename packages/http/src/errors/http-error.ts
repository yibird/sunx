// @sunxjs/transform-ignore
import type { HttpValidationIssue } from "../validation/index.ts";
import { statusTextFor } from "./status.ts";

export interface HttpErrorOptions {
  readonly cause?: unknown;
  readonly details?: unknown;
  readonly headers?: Bun.HeadersInit;
  readonly expose?: boolean;
  readonly code?: string;
}

/** 跨包零硬依赖识别 `HttpError`（及其子类）的稳定符号标记，供 `@sunxjs/observability` 等桥接包使用。 */
const HTTP_ERROR_BRAND = Symbol.for("sunx:http:error");

export class HttpError extends Error {
  readonly status: number;
  readonly details: unknown;
  readonly headers: Bun.HeadersInit | undefined;
  readonly expose: boolean;
  readonly code: string | undefined;
  constructor(status: number, message?: string, options: HttpErrorOptions = {}) {
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError("HttpError status must be an integer between 400 and 599.");
    }
    super(message ?? statusTextFor(status), { cause: options.cause });
    this.name = "HttpError";
    this.status = status;
    this.details = options.details;
    this.headers = options.headers;
    this.expose = options.expose ?? true;
    this.code = options.code;
  }

  /** A writable copy suitable for ResponseInit; does not mutate the supplied headers. */
  toHeaders(): Headers {
    return new Headers(this.headers);
  }
}

Object.defineProperty(HttpError.prototype, HTTP_ERROR_BRAND, {
  value: true,
  enumerable: false,
});

function withUnexposedDefault(options?: HttpErrorOptions): HttpErrorOptions {
  return options === undefined
    ? { expose: false }
    : options.expose === undefined
      ? { ...options, expose: false }
      : options;
}

export class BadRequestError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(400, message, options);
    this.name = "BadRequestError";
  }
}
export class UnauthorizedError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(401, message, options);
    this.name = "UnauthorizedError";
  }
}
export class ForbiddenError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(403, message, options);
    this.name = "ForbiddenError";
  }
}
export class NotFoundError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(404, message, options);
    this.name = "NotFoundError";
  }
}
export class ConflictError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(409, message, options);
    this.name = "ConflictError";
  }
}
export class UnprocessableEntityError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(422, message, options);
    this.name = "UnprocessableEntityError";
  }
}
export class TooManyRequestsError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(429, message, options);
    this.name = "TooManyRequestsError";
  }
}
export class InternalServerError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(500, message, withUnexposedDefault(options));
    this.name = "InternalServerError";
  }
}
export class ServiceUnavailableError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(503, message, options);
    this.name = "ServiceUnavailableError";
  }
}

export class HttpValidationError extends HttpError {
  readonly issues: readonly HttpValidationIssue[];
  constructor(issues: readonly HttpValidationIssue[]) {
    super(400, "Request validation failed", {
      details: { issues },
    });
    this.name = "HttpValidationError";
    this.issues = issues;
  }
}
export class HttpDefinitionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HttpDefinitionError";
  }
}
export class HttpShutdownTimeoutError extends Error {
  constructor(
    readonly phase: string,
    readonly timeout: number,
  ) {
    super(`HTTP ${phase} exceeded ${timeout}ms; remaining connections were force-closed.`);
    this.name = "HttpShutdownTimeoutError";
  }
}
