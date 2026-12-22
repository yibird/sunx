// @sunxjs/transform-ignore
import type { Logger } from "@sunxjs/core";
import type { HttpContext, HttpMethod } from "./types.ts";
import type { HttpValidationIssue } from "./validation/index.ts";

export const HttpStatus = Object.freeze({
  CONTINUE: 100,
  SWITCHING_PROTOCOLS: 101,
  PROCESSING: 102,
  EARLY_HINTS: 103,
  OK: 200,
  CREATED: 201,
  ACCEPTED: 202,
  NON_AUTHORITATIVE_INFORMATION: 203,
  NO_CONTENT: 204,
  RESET_CONTENT: 205,
  PARTIAL_CONTENT: 206,
  MULTI_STATUS: 207,
  ALREADY_REPORTED: 208,
  IM_USED: 226,
  MULTIPLE_CHOICES: 300,
  MOVED_PERMANENTLY: 301,
  FOUND: 302,
  SEE_OTHER: 303,
  NOT_MODIFIED: 304,
  USE_PROXY: 305,
  TEMPORARY_REDIRECT: 307,
  PERMANENT_REDIRECT: 308,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  NOT_ACCEPTABLE: 406,
  PROXY_AUTHENTICATION_REQUIRED: 407,
  REQUEST_TIMEOUT: 408,
  CONFLICT: 409,
  GONE: 410,
  LENGTH_REQUIRED: 411,
  PRECONDITION_FAILED: 412,
  CONTENT_TOO_LARGE: 413,
  PAYLOAD_TOO_LARGE: 413,
  URI_TOO_LONG: 414,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RANGE_NOT_SATISFIABLE: 416,
  EXPECTATION_FAILED: 417,
  IM_A_TEAPOT: 418,
  MISDIRECTED_REQUEST: 421,
  UNPROCESSABLE_CONTENT: 422,
  UNPROCESSABLE_ENTITY: 422,
  LOCKED: 423,
  FAILED_DEPENDENCY: 424,
  TOO_EARLY: 425,
  UPGRADE_REQUIRED: 426,
  PRECONDITION_REQUIRED: 428,
  TOO_MANY_REQUESTS: 429,
  REQUEST_HEADER_FIELDS_TOO_LARGE: 431,
  UNAVAILABLE_FOR_LEGAL_REASONS: 451,
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
  HTTP_VERSION_NOT_SUPPORTED: 505,
  VARIANT_ALSO_NEGOTIATES: 506,
  INSUFFICIENT_STORAGE: 507,
  LOOP_DETECTED: 508,
  NOT_EXTENDED: 510,
  NETWORK_AUTHENTICATION_REQUIRED: 511,
} as const);
export type HttpStatusCode = (typeof HttpStatus)[keyof typeof HttpStatus];
export type HttpStatusName = keyof typeof HttpStatus;

export const HttpStatusText = Object.freeze({
  100: "Continue",
  101: "Switching Protocols",
  102: "Processing",
  103: "Early Hints",
  200: "OK",
  201: "Created",
  202: "Accepted",
  203: "Non-Authoritative Information",
  204: "No Content",
  205: "Reset Content",
  206: "Partial Content",
  207: "Multi-Status",
  208: "Already Reported",
  226: "IM Used",
  300: "Multiple Choices",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  305: "Use Proxy",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Content Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a Teapot",
  421: "Misdirected Request",
  422: "Unprocessable Content",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  510: "Not Extended",
  511: "Network Authentication Required",
} as const) satisfies Readonly<Record<HttpStatusCode, string>>;
export type HttpStatusTextMap = Readonly<Record<HttpStatusCode, string>>;
export type HttpStatusReason = (typeof HttpStatusText)[keyof typeof HttpStatusText];

export const defaultStatusFor = (method: HttpMethod): number =>
  method === "POST" ? HttpStatus.CREATED : HttpStatus.OK;

export interface HttpErrorOptions {
  readonly cause?: unknown;
  readonly details?: unknown;
  readonly headers?: Bun.HeadersInit;
  readonly expose?: boolean;
  readonly code?: string;
}

const statusTextFor = (status: number): string =>
  (HttpStatusText as Readonly<Record<number, string>>)[status] ??
  (status >= 500 ? "Server Error" : "Request Error");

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
}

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
    readonly timeoutMs: number,
  ) {
    super(`HTTP ${phase} exceeded ${timeoutMs}ms; remaining connections were force-closed.`);
    this.name = "HttpShutdownTimeoutError";
  }
}

export interface ErrorFilterOptions {
  readonly logger?: Logger;
  readonly includeCode?: boolean;
}
const JSON_CT = "application/json; charset=utf-8";
const JSON_ERR_HEADERS = { "content-type": JSON_CT } as const;
const UNHANDLED_500_BODY = '{"statusCode":500,"message":"Internal Server Error"}';
function errorJson(payload: unknown, status: number, headers?: Bun.HeadersInit): Response {
  const body = JSON.stringify(payload);
  if (headers === undefined) {
    return new Response(body, { status, headers: JSON_ERR_HEADERS });
  }
  const merged = new Headers(headers);
  if (!merged.has("content-type")) merged.set("content-type", JSON_CT);
  return new Response(body, { status, headers: merged });
}

export class ErrorFilter {
  readonly #logger: Logger | undefined;
  readonly #includeCode: boolean;
  constructor(
    loggerOrOptions?: Logger | ErrorFilterOptions,
    options?: Omit<ErrorFilterOptions, "logger">,
  ) {
    const isLogger =
      typeof loggerOrOptions === "object" &&
      loggerOrOptions !== null &&
      typeof (loggerOrOptions as Logger).error === "function";
    this.#logger = isLogger
      ? (loggerOrOptions as Logger)
      : (loggerOrOptions as ErrorFilterOptions | undefined)?.logger;
    this.#includeCode = isLogger
      ? options?.includeCode === true
      : ((loggerOrOptions as ErrorFilterOptions | undefined)?.includeCode ??
          options?.includeCode) === true;
  }
  handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    if (error instanceof Response) return error;
    if (error instanceof HttpError) {
      if (!error.expose && this.#logger !== undefined) {
        this.#logger.error("Hidden HTTP request error", error, {
          event: "http.error.hidden",
          status: error.status,
          ...(error.code !== undefined ? { code: error.code } : {}),
          method: ctx.method,
          path: ctx.path,
          controller: ctx.route.controller,
          handler: ctx.route.handler,
        });
      }
      const status = error.status;
      const message = error.expose ? error.message : statusTextFor(status);
      const code = this.#includeCode ? error.code : undefined;
      const details = error.details;
      const payload =
        code !== undefined
          ? details !== undefined
            ? { statusCode: status, message, code, details }
            : { statusCode: status, message, code }
          : details !== undefined
            ? { statusCode: status, message, details }
            : { statusCode: status, message };
      return errorJson(payload, status, error.headers);
    }
    if (this.#logger !== undefined) {
      this.#logger.error("Unhandled HTTP request error", error, {
        event: "http.error.unhandled",
        method: ctx.method,
        path: ctx.path,
        controller: ctx.route.controller,
        handler: ctx.route.handler,
      });
    }
    return new Response(UNHANDLED_500_BODY, { status: 500, headers: JSON_ERR_HEADERS });
  }
}

export type ErrorFilterClass = abstract new (...args: never[]) => ErrorFilter;
export const isErrorFilterClass = (h: unknown): h is ErrorFilterClass =>
  typeof h === "function" && (h === ErrorFilter || h.prototype instanceof ErrorFilter);
