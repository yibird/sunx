/**
 * 标准跨协议 RPC 状态码，与 Connect / gRPC 规范保持 1:1 对齐。
 * 无论使用 TypeScript RPC 还是 `@sunxjs/rpc/connect`，错误语义完全一致。
 * 调用方应基于 `rpcCode` 或 `instanceof` 分支判断，不要解析人类可读消息。
 */
export const RPC_CODES = Object.freeze({
  Canceled: "canceled",
  Unknown: "unknown",
  InvalidArgument: "invalid_argument",
  DeadlineExceeded: "deadline_exceeded",
  NotFound: "not_found",
  AlreadyExists: "already_exists",
  PermissionDenied: "permission_denied",
  ResourceExhausted: "resource_exhausted",
  FailedPrecondition: "failed_precondition",
  Aborted: "aborted",
  OutOfRange: "out_of_range",
  Unimplemented: "unimplemented",
  Internal: "internal",
  Unavailable: "unavailable",
  DataLoss: "data_loss",
  Unauthenticated: "unauthenticated",
} as const);

export type RpcStatusCode = (typeof RPC_CODES)[keyof typeof RPC_CODES];

const RPC_CODE_TO_HTTP: Readonly<Record<RpcStatusCode, number>> = Object.freeze({
  canceled: 408,
  unknown: 500,
  invalid_argument: 400,
  deadline_exceeded: 504,
  not_found: 404,
  already_exists: 409,
  permission_denied: 403,
  resource_exhausted: 429,
  failed_precondition: 412,
  aborted: 409,
  out_of_range: 400,
  unimplemented: 501,
  internal: 500,
  unavailable: 503,
  data_loss: 500,
  unauthenticated: 401,
});

const RPC_CODE_TO_GRPC: Readonly<Record<RpcStatusCode, number>> = Object.freeze({
  canceled: 1,
  unknown: 2,
  invalid_argument: 3,
  deadline_exceeded: 4,
  not_found: 5,
  already_exists: 6,
  permission_denied: 7,
  resource_exhausted: 8,
  failed_precondition: 9,
  aborted: 10,
  out_of_range: 11,
  unimplemented: 12,
  internal: 13,
  unavailable: 14,
  data_loss: 15,
  unauthenticated: 16,
});

const GRPC_TO_RPC_CODE: Readonly<Record<number, RpcStatusCode>> = Object.freeze({
  1: "canceled",
  2: "unknown",
  3: "invalid_argument",
  4: "deadline_exceeded",
  5: "not_found",
  6: "already_exists",
  7: "permission_denied",
  8: "resource_exhausted",
  9: "failed_precondition",
  10: "aborted",
  11: "out_of_range",
  12: "unimplemented",
  13: "internal",
  14: "unavailable",
  15: "data_loss",
  16: "unauthenticated",
});

const VALID_RPC_CODES = new Set<string>(Object.values(RPC_CODES));

export function isRpcStatusCode(value: unknown): value is RpcStatusCode {
  return typeof value === "string" && VALID_RPC_CODES.has(value);
}

/** 将标准 RPC 状态码映射为对应的 HTTP 状态码。 */
export function rpcCodeToHttpStatus(rpcCode: RpcStatusCode): number {
  return RPC_CODE_TO_HTTP[rpcCode] ?? 500;
}

/** 将 HTTP 状态码映射为最贴近的标准 RPC 状态码（遵循 Connect 规范）。 */
export function httpStatusToRpcCode(status: number): RpcStatusCode {
  switch (status) {
    case 400:
      return RPC_CODES.InvalidArgument;
    case 401:
      return RPC_CODES.Unauthenticated;
    case 403:
      return RPC_CODES.PermissionDenied;
    case 404:
      return RPC_CODES.NotFound;
    case 408:
      return RPC_CODES.DeadlineExceeded;
    case 409:
      return RPC_CODES.AlreadyExists;
    case 412:
      return RPC_CODES.FailedPrecondition;
    case 413:
      return RPC_CODES.ResourceExhausted;
    case 415:
      return RPC_CODES.Unimplemented;
    case 422:
      return RPC_CODES.InvalidArgument;
    case 429:
      return RPC_CODES.ResourceExhausted;
    case 499:
      return RPC_CODES.Canceled;
    case 501:
      return RPC_CODES.Unimplemented;
    case 502:
    case 503:
      return RPC_CODES.Unavailable;
    case 504:
      return RPC_CODES.DeadlineExceeded;
    default:
      return status >= 400 && status < 500 ? RPC_CODES.InvalidArgument : RPC_CODES.Internal;
  }
}

/** 将标准 RPC 状态码映射为 gRPC 数字状态码（1–16）。 */
export function rpcCodeToGrpcCode(rpcCode: RpcStatusCode): number {
  return RPC_CODE_TO_GRPC[rpcCode] ?? 2;
}

/** 将 gRPC 数字状态码（1–16）还原为标准 RPC 状态码。 */
export function grpcCodeToRpcCode(grpcCode: number): RpcStatusCode {
  return GRPC_TO_RPC_CODE[grpcCode] ?? RPC_CODES.Unknown;
}

/** 结构化参数校验错误条目。 */
export interface RpcValidationIssue {
  readonly message: string;
  readonly path?: readonly (string | number)[];
}

export interface RpcErrorOptions extends ErrorOptions {
  readonly httpStatus?: number;
  readonly details?: unknown;
  readonly issues?: readonly RpcValidationIssue[];
}

/**
 * 所有 `@sunxjs/rpc` 错误的基类；携带标准跨协议 `rpcCode` 与对应 `httpStatus`。
 */
export class RpcError extends Error {
  readonly rpcCode: RpcStatusCode;
  readonly httpStatus: number;
  readonly details?: unknown;
  readonly issues?: readonly RpcValidationIssue[];

  constructor(rpcCode: RpcStatusCode, message: string, options: RpcErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.rpcCode = rpcCode;
    this.httpStatus = options.httpStatus ?? rpcCodeToHttpStatus(rpcCode);
    if (options.details !== undefined) this.details = options.details;
    if (options.issues !== undefined) this.issues = Object.freeze([...options.issues]);
  }
}

/** 路由定义、服务端或客户端配置非法时抛出。 */
export class RpcConfigurationError extends RpcError {
  constructor(message: string, options: ErrorOptions = {}) {
    super(RPC_CODES.InvalidArgument, message, {
      ...options,
      httpStatus: 500,
    });
  }
}

/** 请求的过程名不存在时抛出。 */
export class RpcProcedureNotFoundError extends RpcError {
  readonly procedure: string;

  constructor(procedure: string, options: ErrorOptions = {}) {
    super(RPC_CODES.Unimplemented, `RPC procedure "${procedure}" not found.`, {
      ...options,
      httpStatus: 404,
    });
    this.procedure = procedure;
  }
}

/** HTTP 方法与过程类型不匹配时抛出（如对 mutation 发起 GET）。 */
export class RpcMethodNotAllowedError extends RpcError {
  readonly method: string;
  readonly allowed: readonly string[];

  constructor(method: string, allowed: readonly string[], options: ErrorOptions = {}) {
    super(
      RPC_CODES.InvalidArgument,
      `HTTP method "${method}" is not allowed; expected ${allowed.join(" or ")}.`,
      {
        ...options,
        httpStatus: 405,
      },
    );
    this.method = method;
    this.allowed = Object.freeze([...allowed]);
  }
}

/** 输入或输出 Schema 校验失败时抛出。 */
export class RpcValidationError extends RpcError {
  readonly direction: "input" | "output";

  constructor(
    direction: "input" | "output",
    issues: readonly RpcValidationIssue[],
    message?: string,
    options: ErrorOptions = {},
  ) {
    super(
      direction === "input" ? RPC_CODES.InvalidArgument : RPC_CODES.Internal,
      message ??
        (direction === "input" ? "RPC input validation failed." : "RPC output validation failed."),
      {
        ...options,
        httpStatus: direction === "input" ? 400 : 500,
        issues,
      },
    );
    this.direction = direction;
  }
}

/** Codec 编解码失败时抛出。 */
export class RpcCodecError extends RpcError {
  constructor(message: string, options: RpcErrorOptions = {}) {
    super(
      options.httpStatus && options.httpStatus >= 500
        ? RPC_CODES.Internal
        : RPC_CODES.InvalidArgument,
      message,
      {
        ...options,
        httpStatus: options.httpStatus ?? 400,
      },
    );
  }
}

/** 请求体超过 `maxBodyBytes` 上限时抛出。 */
export class RpcPayloadTooLargeError extends RpcError {
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(maxBytes: number, actualBytes: number) {
    super(
      RPC_CODES.ResourceExhausted,
      `RPC payload exceeds maximum allowed size (${actualBytes} > ${maxBytes} bytes).`,
      {
        httpStatus: 413,
      },
    );
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

/** 服务端或客户端调用超时时抛出。 */
export class RpcTimeoutError extends RpcError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string, options: ErrorOptions = {}) {
    super(RPC_CODES.DeadlineExceeded, message ?? `RPC call timed out after ${timeoutMs}ms.`, {
      ...options,
      httpStatus: 504,
    });
    this.timeoutMs = timeoutMs;
  }
}

/** 收到不支持的协议请求（例如原生 HTTP/2 trailers `application/grpc`）时抛出。 */
export class RpcUnsupportedProtocolError extends RpcError {
  readonly contentType: string;

  constructor(contentType: string, message?: string) {
    super(RPC_CODES.Unimplemented, message ?? `Unsupported RPC Content-Type "${contentType}".`, {
      httpStatus: 415,
    });
    this.contentType = contentType;
  }
}

/** 服务端已关闭或正在排空停机时抛出。 */
export class RpcClosedError extends RpcError {
  constructor(message = "RPC server is closed or draining.") {
    super(RPC_CODES.Unavailable, message, {
      httpStatus: 503,
    });
  }
}

/** RPC 客户端侧还原的服务端错误或传输错误。 */
export class RpcClientError extends RpcError {
  readonly procedure: string;

  constructor(
    procedure: string,
    rpcCode: RpcStatusCode,
    message: string,
    options: RpcErrorOptions = {},
  ) {
    super(rpcCode, message, options);
    this.procedure = procedure;
  }
}

/** 将任意服务端异常安全归一化为 `RpcError`（默认不向外泄露未识别的内部错误栈或敏感消息）。 */
export function normalizeRpcError(
  error: unknown,
  options: { readonly exposeInternalMessage?: boolean } = {},
): RpcError {
  if (error instanceof RpcError) return error;

  // 鸭子类型识别 `@sunxjs/http` 的 `HttpError` 或类似错误（避免硬依赖 `@sunxjs/http`）
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    const httpLike = error as { status: number; message: string; details?: unknown };
    const status = httpLike.status;
    const rpcCode = httpStatusToRpcCode(status);
    const expose = status < 500 || options.exposeInternalMessage === true;
    return new RpcError(rpcCode, expose ? httpLike.message : "Internal RPC error.", {
      httpStatus: status,
      details: expose ? httpLike.details : undefined,
      cause: error,
    });
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    const isTimeout = error.name === "TimeoutError";
    return new RpcError(
      isTimeout ? RPC_CODES.DeadlineExceeded : RPC_CODES.Canceled,
      isTimeout ? "RPC call timed out." : "RPC call was canceled.",
      {
        httpStatus: isTimeout ? 504 : 408,
        cause: error,
      },
    );
  }

  const message =
    options.exposeInternalMessage === true && error instanceof Error && error.message.length > 0
      ? error.message
      : "Internal RPC error.";
  return new RpcError(RPC_CODES.Internal, message, {
    httpStatus: 500,
    cause: error,
  });
}

/** 序列化给客户端的标准 JSON 错误信封。 */
export interface RpcErrorEnvelope {
  readonly error: {
    readonly rpcCode: RpcStatusCode;
    readonly message: string;
    readonly issues?: readonly RpcValidationIssue[];
    readonly details?: unknown;
  };
}

export function serializeRpcErrorEnvelope(error: RpcError): RpcErrorEnvelope {
  return {
    error: {
      rpcCode: error.rpcCode,
      message: error.message,
      ...(error.issues !== undefined ? { issues: error.issues } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
}
