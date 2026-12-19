import type { GraphQLError, GraphQLFormattedError } from "graphql";

/**
 * `@sunxjs/graphql` 领域异常基类。
 * 遵循 `design/conventions.md`：`name` 固定为类名（`new.target.name`）。
 */
export class GraphQLModuleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Schema 构建、装饰器配置或模块选项非法时抛出。 */
export class GraphQLSchemaError extends GraphQLModuleError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 模块选项非法或缺失依赖时抛出。 */
export class GraphQLConfigurationError extends GraphQLModuleError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** HTTP / WebSocket 请求级 GraphQL 协议错误。 */
export class GraphQLProtocolError extends GraphQLModuleError {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
    this.code = code;
  }
}

const HTTP_STATUS_CODES: Readonly<Record<number, string>> = Object.freeze({
  400: "BAD_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  422: "UNPROCESSABLE_ENTITY",
  429: "TOO_MANY_REQUESTS",
  500: "INTERNAL_SERVER_ERROR",
  503: "SERVICE_UNAVAILABLE",
  504: "GATEWAY_TIMEOUT",
});

function classNameToUpperSnake(name: string): string {
  const stripped = name.replace(/(Exception|Error)$/, "");
  if (!stripped) return "";
  return stripped
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toUpperCase();
}

/**
 * 将 HTTP 异常（或具备 `status` 字段的错误）映射为稳定 GraphQL `extensions.code`。
 */
export function errorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "INTERNAL_SERVER_ERROR";
  const rec = error as {
    readonly code?: unknown;
    readonly status?: unknown;
    readonly extensions?: { readonly code?: unknown };
    readonly constructor?: { readonly name?: string };
  };
  if (typeof rec.extensions?.code === "string" && rec.extensions.code.length > 0) {
    return rec.extensions.code;
  }
  if (typeof rec.code === "string" && rec.code.length > 0) {
    return rec.code;
  }
  if (typeof rec.status === "number") {
    const known = HTTP_STATUS_CODES[rec.status];
    if (known) return known;
    const ctorName = rec.constructor?.name;
    if (ctorName && ctorName !== "Error" && ctorName !== "HttpError") {
      const derived = classNameToUpperSnake(ctorName);
      if (derived) return derived;
    }
    return `HTTP_${rec.status}`;
  }
  return "INTERNAL_SERVER_ERROR";
}

function isHttpErrorLike(
  error: unknown,
): error is Error & { readonly status: number; readonly details?: unknown } {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599;
}

export type GraphQLErrorMapper = (error: unknown) => Error | undefined | void;
export type GraphQLFormatErrorFn = (
  formattedError: GraphQLFormattedError,
  error: GraphQLError,
) => GraphQLFormattedError;

export interface FormatErrorOptions {
  readonly maskErrors: boolean;
  readonly errorMapper?: GraphQLErrorMapper;
  readonly onUnhandledError?: (error: unknown) => void;
  readonly formatError?: GraphQLFormatErrorFn;
}

const INVALID_VARIABLE_VALUE_RE = /(Variable "\$[^"]+" got invalid value )[\s\S]*?(; .*)/;

function sanitizeInvalidVariableMessage(message: string): string {
  if (!INVALID_VARIABLE_VALUE_RE.test(message)) return message;
  return message.replace(INVALID_VARIABLE_VALUE_RE, "$1<redacted>$2");
}

function stripOriginalErrorIfNeeded(
  formatted: GraphQLFormattedError,
  gqlError: GraphQLError,
  options: FormatErrorOptions,
): GraphQLFormattedError {
  const original = gqlError.originalError;

  // graphql-js 自身抛出的语法/校验/变量错误
  if (!original) {
    const message = sanitizeInvalidVariableMessage(formatted.message);
    return message === formatted.message ? formatted : { ...formatted, message };
  }

  // 先跑应用级错误映射
  let mapped: unknown = original;
  if (options.errorMapper) {
    try {
      const next = options.errorMapper(original);
      if (next instanceof Error) mapped = next;
    } catch {
      /* 映射函数异常不得掩盖主流程 */
    }
  }

  // 已携带 extensions.code 的 GraphQLError 或自定义错误直接透传
  const mappedExtensions = (mapped as { extensions?: Record<string, unknown> })?.extensions;
  if (mappedExtensions && typeof mappedExtensions.code === "string") {
    return {
      ...formatted,
      message: (mapped as Error).message || formatted.message,
      extensions: {
        ...formatted.extensions,
        ...mappedExtensions,
      },
    };
  }

  // HttpError / 带 status 的领域异常
  if (isHttpErrorLike(mapped)) {
    const body = mapped.details;
    const extra =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    return {
      ...formatted,
      message: mapped.message,
      extensions: {
        ...formatted.extensions,
        ...extra,
        code: errorCode(mapped),
        status: mapped.status,
      },
    };
  }

  // 意外错误：上报 onUnhandledError，生产模式掩码为 Internal server error
  if (options.onUnhandledError) {
    try {
      options.onUnhandledError(original);
    } catch {
      /* 隔离未处理错误回调异常 */
    }
  }

  if (options.maskErrors) {
    return {
      message: "Internal server error",
      ...(formatted.locations ? { locations: formatted.locations } : {}),
      ...(formatted.path ? { path: formatted.path } : {}),
      extensions: { code: "INTERNAL_SERVER_ERROR" },
    };
  }

  return {
    ...formatted,
    extensions: {
      ...formatted.extensions,
      code: "INTERNAL_SERVER_ERROR",
    },
  };
}

/**
 * 统一格式化 `GraphQLError`：映射 -> 脱敏/掩码 -> 用户 `formatError`。
 */
export function formatGraphQLError(
  gqlError: GraphQLError,
  options: FormatErrorOptions,
): GraphQLFormattedError {
  const base: GraphQLFormattedError =
    typeof gqlError.toJSON === "function"
      ? gqlError.toJSON()
      : {
          message: gqlError.message,
          ...(gqlError.locations ? { locations: gqlError.locations } : {}),
          ...(gqlError.path ? { path: gqlError.path } : {}),
          ...(gqlError.extensions ? { extensions: gqlError.extensions } : {}),
        };
  const processed = stripOriginalErrorIfNeeded(base, gqlError, options);
  if (options.formatError) {
    return options.formatError(processed, gqlError);
  }
  return processed;
}
