import { HttpStatus, HttpStatusText } from "./status.ts";
import type { HttpValidationIssue } from "../validation/schema.ts";

/**
 * 稳定错误码；发布后不重命名、不复用。`SXH5xxx` 归 @sunx/http。
 * `HttpError` 允许业务传入自己的 `code`，框架错误始终使用这里列出的值。
 */
export const HTTP_ERROR_CODES = Object.freeze({
  Http: "SXH5000",
  Validation: "SXH5001",
  Definition: "SXH5002",
  ShutdownTimeout: "SXH5003",
} as const);

/** `@sunx/http` 内置错误码联合类型。 */
export type HttpErrorCode = (typeof HTTP_ERROR_CODES)[keyof typeof HTTP_ERROR_CODES];

/** 构造 `HttpError` 时的可选配置项。 */
export interface HttpErrorOptions {
  /** 底层异常原因，透传给 `Error.cause`。 */
  readonly cause?: unknown;
  /** 随错误响应一并返回的结构化附加字段。 */
  readonly details?: unknown;
  /** 附加到错误响应的自定义响应头。 */
  readonly headers?: Bun.HeadersInit;
  /** 为 false 时服务端日志保留原始信息，但响应只返回通用消息。 */
  readonly expose?: boolean;
  /** 机器可读错误码；默认 `SXH5000`，业务可传入自己的稳定代码。 */
  readonly code?: string;
}

/**
 * 面向 HTTP 响应的可预期错误，携带 400–599 整数状态码、附加详情与响应头。
 * 由默认 `ErrorFilter` 自动映射为 `{ statusCode, message, details? }` JSON 响应。
 */
export class HttpError extends Error {
  readonly status: number;
  readonly details: unknown;
  readonly headers: Bun.HeadersInit | undefined;
  readonly expose: boolean;
  readonly code: string;

  constructor(status: number, message?: string, options: HttpErrorOptions = {}) {
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError("HttpError status must be an integer between 400 and 599.");
    }
    super(message ?? defaultStatusText(status), { cause: options.cause });
    this.name = "HttpError";
    this.status = status;
    this.details = options.details;
    this.headers = options.headers;
    this.expose = options.expose ?? true;
    this.code = options.code ?? HTTP_ERROR_CODES.Http;
  }
}

/** 400 Bad Request 快捷错误。 */
export class BadRequestError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.BAD_REQUEST, message, options);
    this.name = "BadRequestError";
  }
}

/** 401 Unauthorized 快捷错误。 */
export class UnauthorizedError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.UNAUTHORIZED, message, options);
    this.name = "UnauthorizedError";
  }
}

/** 403 Forbidden 快捷错误。 */
export class ForbiddenError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.FORBIDDEN, message, options);
    this.name = "ForbiddenError";
  }
}

/** 404 Not Found 快捷错误。 */
export class NotFoundError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.NOT_FOUND, message, options);
    this.name = "NotFoundError";
  }
}

/** 409 Conflict 快捷错误。 */
export class ConflictError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.CONFLICT, message, options);
    this.name = "ConflictError";
  }
}

/** 422 Unprocessable Content 快捷错误。 */
export class UnprocessableEntityError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.UNPROCESSABLE_ENTITY, message, options);
    this.name = "UnprocessableEntityError";
  }
}

/** 429 Too Many Requests 快捷错误。 */
export class TooManyRequestsError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.TOO_MANY_REQUESTS, message, options);
    this.name = "TooManyRequestsError";
  }
}

/** 500 Internal Server Error 快捷错误；默认 `expose: false` 避免向客户端泄露内部细节。 */
export class InternalServerError extends HttpError {
  constructor(message?: string, options: HttpErrorOptions = {}) {
    super(HttpStatus.INTERNAL_SERVER_ERROR, message, {
      ...options,
      expose: options.expose ?? false,
    });
    this.name = "InternalServerError";
  }
}

/** 503 Service Unavailable 快捷错误。 */
export class ServiceUnavailableError extends HttpError {
  constructor(message?: string, options?: HttpErrorOptions) {
    super(HttpStatus.SERVICE_UNAVAILABLE, message, options);
    this.name = "ServiceUnavailableError";
  }
}

/** 请求输入校验失败错误（固定 400），携带归一化后的 `{ source, path?, message }` 问题列表。 */
export class HttpValidationError extends HttpError {
  readonly issues: readonly HttpValidationIssue[];

  constructor(issues: readonly HttpValidationIssue[]) {
    super(HttpStatus.BAD_REQUEST, "Request validation failed", {
      code: HTTP_ERROR_CODES.Validation,
      details: { issues },
    });
    this.name = "HttpValidationError";
    this.issues = issues;
  }
}

/** 启动期或装饰器定义期的配置与元数据错误（如重复路由、无效端口、缺失装饰器等）。 */
export class HttpDefinitionError extends Error {
  readonly code: HttpErrorCode = HTTP_ERROR_CODES.Definition;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HttpDefinitionError";
  }
}

/** 优雅关闭等待在途请求或长连接超时时抛出的错误。 */
export class HttpShutdownTimeoutError extends Error {
  readonly code: HttpErrorCode = HTTP_ERROR_CODES.ShutdownTimeout;

  constructor(
    readonly phase: string,
    readonly timeoutMs: number,
  ) {
    super(`HTTP ${phase} exceeded ${timeoutMs}ms; remaining connections were force-closed.`);
    this.name = "HttpShutdownTimeoutError";
  }
}

function defaultStatusText(status: number): string {
  return (
    (HttpStatusText as Readonly<Record<number, string>>)[status] ??
    (status >= 500 ? "Server Error" : "Request Error")
  );
}
