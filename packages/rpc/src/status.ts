/**
 * 标准跨协议 RPC 状态码，与 Connect / gRPC 规范保持 1:1 对齐。
 * 无论使用 TypeScript RPC 还是 `@sunxjs/rpc/connect`，错误语义完全一致。
 * 调用方应基于 `rpcCode` 或 `instanceof` 分支判断，不要解析人类可读消息。
 */
import { isString } from "@sunxjs/core/internal";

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
  return isString(value) && VALID_RPC_CODES.has(value);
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
