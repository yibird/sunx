import type { Logger } from "@sunx/core";
import type { HttpContext } from "../types.ts";
import { HTTP_ERROR_CODES, HttpError } from "./errors.ts";
import { HttpStatusText } from "./status.ts";

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
const DEFAULT_JSON_HEADERS = Object.freeze({ "content-type": JSON_CONTENT_TYPE });

/** `ErrorFilter` 构造配置项。 */
export interface ErrorFilterOptions {
  /** 可选服务端日志记录器，用于记录未捕获错误与 `expose: false` 错误。 */
  readonly logger?: Logger;
  /** 是否在 JSON 错误响应体中包含 `code` 字段；默认 `false` 以保持兼容。 */
  readonly includeCode?: boolean;
}

function isLoggerLike(value: unknown): value is Logger {
  return (
    typeof value === "object" && value !== null && typeof (value as Logger).error === "function"
  );
}

/**
 * HTTP 错误过滤器。用户继承并重写 `handleError(error, ctx)`，拿到原始错误对象和请求上下文。
 * 默认实现就是框架的标准映射；未处理的错误可以调用 `super.handleError(error, ctx)` 回退。
 *
 * ```ts
 * @Injectable(LOGGER)
 * class AppErrorFilter extends ErrorFilter {
 *   constructor(private readonly logger: Logger) { super(logger); }
 *
 *   handleError(error: unknown, ctx: HttpContext) {
 *     if (error instanceof DomainError) return ctx.json({ ... }, { status: 422 });
 *     return super.handleError(error, ctx);
 *   }
 * }
 *
 * defineModule({ providers: [AppErrorFilter] });
 * HttpModule.forRoot({ onError: AppErrorFilter });
 * ```
 */
export class ErrorFilter {
  readonly #logger: Logger | undefined;
  readonly #includeCode: boolean;

  constructor(
    loggerOrOptions?: Logger | ErrorFilterOptions,
    options?: Omit<ErrorFilterOptions, "logger">,
  ) {
    if (isLoggerLike(loggerOrOptions)) {
      this.#logger = loggerOrOptions;
      this.#includeCode = options?.includeCode === true;
    } else if (loggerOrOptions !== undefined && typeof loggerOrOptions === "object") {
      this.#logger = loggerOrOptions.logger;
      this.#includeCode = loggerOrOptions.includeCode === true;
    } else {
      this.#logger = undefined;
      this.#includeCode = options?.includeCode === true;
    }
  }

  /** 将路由或中间件抛出的异常映射为最终 HTTP 响应。 */
  handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    if (error instanceof Response) return error;
    if (error instanceof HttpError) {
      if (!error.expose) {
        // `expose: false` 时向客户端隐藏内部详情，但在服务端日志中保留原始错误信息。
        this.#logger?.error("Hidden HTTP request error", error, {
          event: "http.error.hidden",
          status: error.status,
          code: error.code,
          method: ctx.method,
          path: ctx.path,
          controller: ctx.route.controller,
          handler: ctx.route.handler,
        });
      }
      const message = error.expose ? error.message : defaultStatusText(error.status);
      const payload: Record<string, unknown> = { statusCode: error.status, message };
      if (this.#includeCode) payload.code = error.code;
      if (error.details !== undefined) payload.details = error.details;
      return jsonResponse(payload, error.status, error.headers);
    }
    this.#logger?.error("Unhandled HTTP request error", error, {
      event: "http.error.unhandled",
      method: ctx.method,
      path: ctx.path,
      controller: ctx.route.controller,
      handler: ctx.route.handler,
    });
    const payload = this.#includeCode
      ? { statusCode: 500, message: "Internal Server Error", code: HTTP_ERROR_CODES.Http }
      : { statusCode: 500, message: "Internal Server Error" };
    return jsonResponse(payload, 500);
  }
}

/** 不带实例的错误过滤器类；必须作为 class Provider 存在于应用图中。 */
export type ErrorFilterClass = abstract new (...args: never[]) => ErrorFilter;

/** 严格校验目标是否为 `ErrorFilter` 本身或其子类，避免运行时混入不兼容类型。 */
export function isErrorFilterClass(handler: unknown): handler is ErrorFilterClass {
  return (
    typeof handler === "function" &&
    (handler === ErrorFilter || handler.prototype instanceof ErrorFilter)
  );
}

function defaultStatusText(status: number): string {
  return (
    (HttpStatusText as Readonly<Record<number, string>>)[status] ??
    (status >= 500 ? "Server Error" : "Request Error")
  );
}

function jsonResponse(payload: unknown, status: number, headers?: Bun.HeadersInit): Response {
  if (headers === undefined) {
    return new Response(JSON.stringify(payload), { status, headers: DEFAULT_JSON_HEADERS });
  }
  const merged = new Headers(headers);
  if (!merged.has("content-type")) merged.set("content-type", JSON_CONTENT_TYPE);
  return new Response(JSON.stringify(payload), { status, headers: merged });
}
