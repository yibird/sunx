import { httpStatusToRpcCode, isRpcStatusCode } from "../status.ts";
import { RpcClientError, type RpcErrorEnvelope, type RpcValidationIssue } from "../errors.ts";
import { isArray, isString } from "@sunxjs/core/internal";

/**
 * 合并客户端默认头与单次调用覆盖头。
 * 常见路径（无单次覆盖头）只构造 1 个 `Headers`，避免每次调用多分配 2 个中间对象。
 */
export function mergeHeaders(
  base: Bun.HeadersInit | undefined,
  override: Bun.HeadersInit | undefined,
): Headers {
  if (override === undefined) {
    return base === undefined ? new Headers() : new Headers(base);
  }
  const out = base === undefined ? new Headers() : new Headers(base);
  if (override instanceof Headers) {
    override.forEach((value, key) => out.set(key, value));
  } else {
    new Headers(override).forEach((value, key) => out.set(key, value));
  }
  return out;
}

export function parseErrorEnvelope(
  procedure: string,
  status: number,
  rawText: string,
): RpcClientError {
  try {
    const parsed = JSON.parse(rawText) as Partial<RpcErrorEnvelope>;
    const err = parsed?.error;
    if (err && typeof err === "object" && isString(err.message)) {
      const rpcCode = isRpcStatusCode(err.rpcCode) ? err.rpcCode : httpStatusToRpcCode(status);
      return new RpcClientError(procedure, rpcCode, err.message, {
        httpStatus: status,
        ...(isArray(err.issues) ? { issues: err.issues as RpcValidationIssue[] } : {}),
        ...(err.details !== undefined ? { details: err.details } : {}),
      });
    }
  } catch {
    // 非标准 JSON 响应，按 HTTP 状态码兜底
  }
  return new RpcClientError(
    procedure,
    httpStatusToRpcCode(status),
    rawText.trim() || `RPC request failed with HTTP ${status}.`,
    {
      httpStatus: status,
    },
  );
}
