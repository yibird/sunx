import type { ScopeContext } from "@sunxjs/core";
import type { RpcStatusCode } from "./errors.ts";
import type { RpcProtocolKind } from "./events.ts";

/** TypeScript RPC 过程类型：只读查询、写变更或服务端流式推送。 */
export type RpcProcedureKind = "query" | "mutation" | "stream";

/** 过程级自定义元数据字典（可用于鉴权角色、限流档位、文档标注等）。 */
export type RpcProcedureMeta = Readonly<Record<string, unknown>>;

/** 类型安全的 RPC 请求上下文状态键（隔离 Symbol，避免字段名冲突）。 */
export type RpcStateKey<T = unknown> = symbol & { readonly __rpcState?: T };

export function createRpcStateKey<T = unknown>(description = "sunx.rpc.state"): RpcStateKey<T> {
  return Symbol(description) as RpcStateKey<T>;
}

/** 每次 RPC 调用注入到拦截器与过程处理器的不可变上下文视图。 */
export interface RpcCallContext {
  /** 展平后的完整过程路径（如 `"users.getById"` 或 `"acme.user.v1.UserService/GetUser"`）。 */
  readonly procedure: string;
  /** 过程类型。 */
  readonly kind: RpcProcedureKind;
  /** 本次调用所使用的协议。 */
  readonly protocol: RpcProtocolKind;
  /** 底层 Web 标准 Request（内存直连调用 `server.call()` 时可能为合成 Request）。 */
  readonly request: Request;
  /** 入站请求头。 */
  readonly headers: Headers;
  /** 响应头容器；拦截器与处理器写入的头会自动合并到最终 HTTP Response。 */
  readonly responseHeaders: Headers;
  /** 合并了客户端断连、调用超时与服务端优雅停机的协作取消信号。 */
  readonly signal: AbortSignal;
  /** 当前请求级 `@sunxjs/core` 作用域（懒创建；Unary 结束自动释放，Stream 在流结束后释放）。 */
  readonly scope: ScopeContext;
  /** 当前过程声明的只读元数据。 */
  readonly meta: RpcProcedureMeta;
  /** 读取类型化状态键。 */
  get<T>(key: RpcStateKey<T>): T | undefined;
  /** 写入类型化状态键（供拦截器向处理器传递认证主体、租户信息等）。 */
  set<T>(key: RpcStateKey<T>, value: T): void;
  /** 当挂载在 `@sunxjs/http` 中间件链上时透传的原始 `HttpContext`（可选）。 */
  readonly httpContext?: unknown;
}

/**
 * RPC 洋葱拦截器：同时覆盖 Unary (`query`/`mutation`) 与 `stream` 过程。
 * - 可在调用 `next()` 前完成鉴权、读取头信息、写入 `ctx.set(...)`；
 * - 也可在 `next()` 后记录耗时、附加响应头或转换特定异常。
 */
export type RpcInterceptor = <T = unknown>(
  ctx: RpcCallContext,
  next: () => Promise<T>,
) => Promise<T>;

export type RpcObservationOutcome = "success" | "error";

/** 低基数 RPC 调用观测快照（冻结对象，不包含业务请求体/参数值）。 */
export interface RpcObservation {
  readonly procedure: string;
  readonly kind: RpcProcedureKind;
  readonly protocol: RpcProtocolKind;
  readonly outcome: RpcObservationOutcome;
  readonly durationMs: number;
  readonly chunks?: number;
  readonly rpcCode?: RpcStatusCode;
  readonly error?: unknown;
}

/** 可插拔 RPC 旁路观测器（如 `@sunxjs/observability/rpc`）；抛错自动隔离，绝不影响业务。 */
export interface RpcObserver {
  onCall?(observation: RpcObservation): void | Promise<void>;
}

/** 内部工具：带字节上限的流式请求体读取，防止恶意超大负载触发 OOM。 */
export async function readLimitedBytes(
  request: Request,
  maxBytes: number,
  onTooLarge: (maxBytes: number, actualBytes: number) => Error,
): Promise<Uint8Array> {
  const declaredLen = request.headers.get("content-length");
  const hasEncoding =
    request.headers.has("transfer-encoding") || request.headers.has("content-encoding");
  if (declaredLen !== null && !hasEncoding) {
    const trimmed = declaredLen.trim();
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw onTooLarge(maxBytes, parsed);
    }
    if (Number.isInteger(parsed) && parsed >= 0 && /^\d+$/.test(trimmed) && request.body) {
      const bytes = await request.bytes();
      if (bytes.byteLength > maxBytes) {
        throw onTooLarge(maxBytes, bytes.byteLength);
      }
      return bytes;
    }
  }
  const body = request.body;
  if (!body) return new Uint8Array(0);

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw onTooLarge(maxBytes, total);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
