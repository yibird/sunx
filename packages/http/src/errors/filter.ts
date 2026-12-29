// @sunxjs/transform-ignore
import type { Logger } from "@sunxjs/core";
import type { HttpContext } from "../types.ts";
import { HttpError } from "./http-error.ts";
import { fallback500, jsonErrorResponse } from "./response.ts";
import { statusTextFor } from "./status.ts";
import { isFunc, isObject } from "@sunxjs/core/internal";

export interface ErrorFilterOptions {
  readonly logger?: Logger;
  readonly includeCode?: boolean;
}

export class ErrorFilter {
  readonly #logger: Logger | undefined;
  readonly #includeCode: boolean;
  constructor(
    loggerOrOptions: Logger | ErrorFilterOptions | undefined = undefined,
    options: Omit<ErrorFilterOptions, "logger"> | undefined = undefined,
  ) {
    const isLogger = isObject(loggerOrOptions) && isFunc((loggerOrOptions as Logger).error);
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
      const code = error.expose && this.#includeCode ? error.code : undefined;
      const details = error.expose ? error.details : undefined;
      const payload =
        code !== undefined
          ? details !== undefined
            ? { statusCode: status, message, code, details }
            : { statusCode: status, message, code }
          : details !== undefined
            ? { statusCode: status, message, details }
            : { statusCode: status, message };
      return jsonErrorResponse(status, JSON.stringify(payload), error.headers);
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
    return fallback500();
  }
}

export type ErrorFilterClass = abstract new (...args: never[]) => ErrorFilter;
export const isErrorFilterClass = (h: unknown): h is ErrorFilterClass =>
  isFunc(h) && (h === ErrorFilter || h.prototype instanceof ErrorFilter);
