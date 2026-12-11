import { defaultJsonRpcCodec, type RpcCodec } from "./codec.ts";
import {
  httpStatusToRpcCode,
  isRpcStatusCode,
  RPC_CODES,
  RPC_ERROR_CODES,
  RpcClientError,
  RpcConfigurationError,
  type RpcErrorCode,
  type RpcErrorEnvelope,
  type RpcValidationIssue,
} from "./errors.ts";
import type { RpcProcedureDefinition, RpcRouter, RpcRouterRecord } from "./procedure.ts";

/** 单次 RPC 客户端调用公共可选参数。 */
export interface RpcBaseCallOptions {
  /** 本次调用附加请求头（覆盖客户端默认头）。 */
  readonly headers?: Bun.HeadersInit;
  /** 外部协作取消信号。 */
  readonly signal?: AbortSignal;
  /** 本次调用超时时间（毫秒，覆盖客户端默认 `timeoutMs`）。 */
  readonly timeoutMs?: number;
}

/** `query` 与 `stream` 过程调用选项（额外支持覆盖 GET/POST 方法）。 */
export interface RpcQueryCallOptions extends RpcBaseCallOptions {
  /** 针对 `query` / `stream` 覆盖 HTTP 方法（`"GET"` 或 `"POST"`）。 */
  readonly method?: "GET" | "POST";
}

/** `mutation` 过程调用选项（始终使用 POST，不含 `method` 字段）。 */
export type RpcMutationCallOptions = RpcBaseCallOptions;

/** `stream` 过程调用选项。 */
export type RpcStreamCallOptions = RpcQueryCallOptions;

/** 单次 RPC 客户端调用可选参数（向后兼容别名，等价于 `RpcQueryCallOptions`）。 */
export type RpcCallOptions = RpcQueryCallOptions;

/** `createRpcClient()` 客户端配置项。 */
export interface RpcClientOptions {
  /** 服务端 RPC 根地址（例如 `"http://localhost:3000/rpc"`）。 */
  readonly baseUrl: string;
  /** 静态或动态请求头（如按次注入 Bearer Token / `traceparent`）。 */
  readonly headers?: Bun.HeadersInit | (() => Bun.HeadersInit | Promise<Bun.HeadersInit>);
  /** 负载编解码器，默认 `JsonRpcCodec`（须与服务端保持一致）。 */
  readonly codec?: RpcCodec;
  /** 默认单次调用超时时间（毫秒）；`0` 或省略表示不超时。 */
  readonly timeoutMs?: number;
  /** `query` 过程默认使用的 HTTP 方法，默认 `"GET"`（超长参数自动切换 `"POST"`）。 */
  readonly queryMethod?: "GET" | "POST";
  /** `GET` 查询允许的最大编码长度，超出后自动降级为 `POST`，默认 `2048`。 */
  readonly maxGetUrlLength?: number;
  /** 自定义 Fetch 实现（默认 `globalThis.fetch`；测试中可直传 `server.fetch` 或包装 `app.inject`）。 */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** 请求发送前钩子（可用于链路追踪头注入、日志或重试包装）。 */
  readonly onRequest?: (request: Request, procedure: string) => void | Promise<void>;
  /** 收到响应后钩子。 */
  readonly onResponse?: (response: Response, procedure: string) => void | Promise<void>;
}

/** 根据过程输入类型生成优雅的可选/必填调用签名。 */
type RpcCallArgs<TInput, TOpts> = [TInput] extends [void]
  ? [input?: undefined, options?: TOpts]
  : undefined extends TInput
    ? [input?: TInput, options?: TOpts]
    : [input: TInput, options?: TOpts];

/** 递归将服务端 `RpcRouter` 映射为端到端类型安全的客户端代理树。 */
export type RpcClient<TRouter extends RpcRouter<any>> =
  TRouter extends RpcRouter<infer TRoutes> ? RpcClientBranch<TRoutes> : never;

type RpcClientBranch<TRoutes extends RpcRouterRecord> = {
  readonly [K in keyof TRoutes]: TRoutes[K] extends RpcRouter<infer TSub>
    ? RpcClientBranch<TSub>
    : TRoutes[K] extends RpcProcedureDefinition<"query", infer TIn, infer TOut>
      ? { readonly query: (...args: RpcCallArgs<TIn, RpcQueryCallOptions>) => Promise<TOut> }
      : TRoutes[K] extends RpcProcedureDefinition<"mutation", infer TIn, infer TOut>
        ? {
            readonly mutation: (...args: RpcCallArgs<TIn, RpcMutationCallOptions>) => Promise<TOut>;
          }
        : TRoutes[K] extends RpcProcedureDefinition<"stream", infer TIn, infer TChunk>
          ? {
              readonly stream: (
                ...args: RpcCallArgs<TIn, RpcStreamCallOptions>
              ) => AsyncIterable<TChunk>;
            }
          : never;
};

const textDecoder = new TextDecoder();

/**
 * 合并客户端默认头与单次调用覆盖头。
 * 常见路径（无单次覆盖头）只构造 1 个 `Headers`，避免每次调用多分配 2 个中间对象。
 */
function mergeHeaders(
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

function parseErrorEnvelope(procedure: string, status: number, rawText: string): RpcClientError {
  try {
    const parsed = JSON.parse(rawText) as Partial<RpcErrorEnvelope>;
    const err = parsed?.error;
    if (err && typeof err === "object" && typeof err.message === "string") {
      const rpcCode = isRpcStatusCode(err.rpcCode) ? err.rpcCode : httpStatusToRpcCode(status);
      const code: RpcErrorCode =
        typeof err.code === "string" && err.code.startsWith("SXP")
          ? (err.code as RpcErrorCode)
          : RPC_ERROR_CODES.Rpc;
      return new RpcClientError(procedure, rpcCode, err.message, {
        code,
        httpStatus: status,
        ...(Array.isArray(err.issues) ? { issues: err.issues as RpcValidationIssue[] } : {}),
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
      code: RPC_ERROR_CODES.ClientTransport,
      httpStatus: status,
    },
  );
}

/**
 * 创建端到端类型安全 RPC 客户端：
 * 仅需 `import type { AppRouter }`，零代码生成、零运行时服务端代码泄漏。
 */
export function createRpcClient<TRouter extends RpcRouter<any>>(
  options: RpcClientOptions,
): RpcClient<TRouter> {
  if (!options || typeof options.baseUrl !== "string" || options.baseUrl.trim().length === 0) {
    throw new RpcConfigurationError("createRpcClient() requires a non-empty baseUrl.");
  }
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const codec = options.codec ?? defaultJsonRpcCodec;
  const defaultTimeoutMs = options.timeoutMs ?? 0;
  const defaultQueryMethod = options.queryMethod ?? "GET";
  const maxGetUrlLength = options.maxGetUrlLength ?? 2048;
  const fetchFn = options.fetch ?? ((req: Request) => globalThis.fetch(req));

  const buildRequest = async (
    procedure: string,
    kind: "query" | "mutation" | "stream",
    input: unknown,
    callOpts: RpcCallOptions | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Request> => {
    const baseHeaders =
      typeof options.headers === "function" ? await options.headers() : options.headers;
    const headers = mergeHeaders(baseHeaders, callOpts?.headers);

    const urlBase = `${baseUrl}/${procedure}`;
    let method: "GET" | "POST" =
      kind === "mutation"
        ? "POST"
        : kind === "stream"
          ? (callOpts?.method ?? "POST")
          : (callOpts?.method ?? defaultQueryMethod);

    let url = urlBase;
    let body: Bun.BodyInit | undefined;

    if (method === "GET") {
      if (input !== undefined) {
        const encoded = codec.encode(input);
        const raw = typeof encoded === "string" ? encoded : textDecoder.decode(encoded);
        const candidate = `${urlBase}?input=${encodeURIComponent(raw)}`;
        if (candidate.length <= maxGetUrlLength) {
          url = candidate;
        } else {
          // 超长 GET 参数自动降级为 POST，防止被代理/服务器截断返回 414
          method = "POST";
          body = encoded as Bun.BodyInit;
          if (!headers.has("content-type")) {
            headers.set("content-type", `${codec.contentType}; charset=utf-8`);
          }
        }
      }
    } else if (input !== undefined) {
      body = codec.encode(input) as Bun.BodyInit;
      if (!headers.has("content-type")) {
        headers.set("content-type", `${codec.contentType}; charset=utf-8`);
      }
    }

    if (kind === "stream") {
      headers.set("accept", "text/event-stream");
    } else if (!headers.has("accept")) {
      headers.set("accept", codec.contentType);
    }

    return new Request(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  };

  const invokeUnary = async (
    procedure: string,
    kind: "query" | "mutation",
    input: unknown,
    callOpts?: RpcCallOptions,
  ): Promise<unknown> => {
    const timeoutMs = callOpts?.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    const cleanups: Array<() => void> = [];

    if (callOpts?.signal) {
      if (callOpts.signal.aborted) {
        controller.abort(callOpts.signal.reason);
      } else {
        const onAbort = () => controller.abort(callOpts.signal!.reason);
        callOpts.signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => callOpts.signal!.removeEventListener("abort", onAbort));
      }
    }
    let timedOut = false;
    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
      cleanups.push(() => clearTimeout(timer));
    }

    try {
      const req = await buildRequest(procedure, kind, input, callOpts, controller.signal);
      await options.onRequest?.(req, procedure);
      const res = await fetchFn(req);
      await options.onResponse?.(res, procedure);

      if (!res.ok) {
        const text = await res.text();
        throw parseErrorEnvelope(procedure, res.status, text);
      }

      // Response.bytes() 直接返回 Uint8Array，省去先物化 ArrayBuffer 再包一层视图的开销
      const bytes = await res.bytes();
      if (bytes.byteLength === 0) return undefined;
      const decoded = codec.decode(bytes);
      if (decoded !== null && typeof decoded === "object" && "result" in decoded) {
        return (decoded as { result: unknown }).result;
      }
      return decoded;
    } catch (error) {
      if (error instanceof RpcClientError) throw error;
      if (timedOut) {
        throw new RpcClientError(
          procedure,
          RPC_CODES.DeadlineExceeded,
          `RPC call "${procedure}" timed out after ${timeoutMs}ms.`,
          { code: RPC_ERROR_CODES.Timeout, httpStatus: 504, cause: error },
        );
      }
      if (controller.signal.aborted) {
        throw new RpcClientError(
          procedure,
          RPC_CODES.Canceled,
          `RPC call "${procedure}" was canceled.`,
          {
            code: RPC_ERROR_CODES.ClientTransport,
            httpStatus: 408,
            cause: error,
          },
        );
      }
      throw new RpcClientError(
        procedure,
        RPC_CODES.Unavailable,
        error instanceof Error ? error.message : String(error),
        { code: RPC_ERROR_CODES.ClientTransport, httpStatus: 503, cause: error },
      );
    } finally {
      for (const fn of cleanups) fn();
    }
  };

  const invokeStream = (
    procedure: string,
    input: unknown,
    callOpts?: RpcCallOptions,
  ): AsyncIterable<unknown> => ({
    async *[Symbol.asyncIterator]() {
      const timeoutMs = callOpts?.timeoutMs ?? defaultTimeoutMs;
      const externalSignal = callOpts?.signal;
      const controller = new AbortController();
      const cleanups: Array<() => void> = [];

      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          const onExternalAbort = () => controller.abort(externalSignal.reason);
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
          cleanups.push(() => externalSignal.removeEventListener("abort", onExternalAbort));
        }
      }

      let timedOut = false;
      if (timeoutMs > 0) {
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        if (typeof (timer as { unref?: () => void }).unref === "function") {
          (timer as { unref: () => void }).unref();
        }
        cleanups.push(() => clearTimeout(timer));
      }

      // 超时必须能打断挂起中的 reader.read()：服务端长时间静默时，仅在读前检查信号是不够的
      let rejectOnAbort: ((reason: unknown) => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        rejectOnAbort = reject;
      });
      abortPromise.catch(() => undefined);
      const onAbortSignal = () => rejectOnAbort?.(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbortSignal, { once: true });
      cleanups.push(() => controller.signal.removeEventListener("abort", onAbortSignal));

      try {
        const req = await buildRequest(procedure, "stream", input, callOpts, controller.signal);
        await options.onRequest?.(req, procedure);
        let res: Response;
        try {
          controller.signal.throwIfAborted();
          res = await Promise.race([fetchFn(req), abortPromise]);
        } catch (error) {
          if (controller.signal.aborted) throw error;
          throw new RpcClientError(
            procedure,
            RPC_CODES.Unavailable,
            error instanceof Error ? error.message : String(error),
            { code: RPC_ERROR_CODES.ClientTransport, cause: error },
          );
        }
        await options.onResponse?.(res, procedure);

        if (!res.ok) {
          const text = await res.text();
          throw parseErrorEnvelope(procedure, res.status, text);
        }
        if (!res.body) return;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const parseFrame = (rawFrame: string): { event: string; data: string } | undefined => {
          const trimmed = rawFrame.trim();
          if (trimmed.length === 0) return undefined;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of rawFrame.split(/\r?\n/)) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("event:")) {
              event = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
            }
          }
          return { event, data: dataLines.join("\n") };
        };

        try {
          while (true) {
            const readPromise = reader.read();
            // 竞速放弃后 readPromise 仍可能拒绝，先挂处理器避免未处理拒绝逃逸
            readPromise.catch(() => undefined);
            const { done, value } = await Promise.race([readPromise, abortPromise]);
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            while (true) {
              const sepMatch = /\r?\n\r?\n/.exec(buffer);
              if (!sepMatch) break;
              const rawFrame = buffer.slice(0, sepMatch.index);
              buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
              const frame = parseFrame(rawFrame);
              if (!frame) continue;
              if (frame.event === "end") return;
              if (frame.event === "error") {
                throw parseErrorEnvelope(procedure, 500, frame.data);
              }
              if (frame.event === "data" || frame.event === "message") {
                yield codec.decode(frame.data);
              }
            }
          }

          const trailing = buffer + decoder.decode();
          const frame = parseFrame(trailing);
          if (frame) {
            if (frame.event === "error") throw parseErrorEnvelope(procedure, 500, frame.data);
            if (frame.event === "data" || frame.event === "message") {
              yield codec.decode(frame.data);
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      } catch (error) {
        // 仅在超时/取消时改写错误；服务端错误帧等既有 RpcClientError 与其他异常保持原样上抛
        if (error instanceof RpcClientError) throw error;
        if (timedOut) {
          throw new RpcClientError(
            procedure,
            RPC_CODES.DeadlineExceeded,
            `RPC stream "${procedure}" timed out after ${timeoutMs}ms.`,
            { code: RPC_ERROR_CODES.Timeout, httpStatus: 504, cause: error },
          );
        }
        if (controller.signal.aborted) {
          throw new RpcClientError(
            procedure,
            RPC_CODES.Canceled,
            `RPC stream "${procedure}" was canceled.`,
            { code: RPC_ERROR_CODES.ClientTransport, httpStatus: 408, cause: error },
          );
        }
        throw error;
      } finally {
        for (const fn of cleanups) fn();
      }
    },
  });

  const createBranch = (segments: readonly string[]): unknown => {
    const leafKind = segments.length >= 2 ? segments[segments.length - 1] : undefined;
    const isLeaf = leafKind === "query" || leafKind === "mutation" || leafKind === "stream";
    // 过程路径只在建节点时拼接一次，避免每次调用都重复 slice + join
    const procedure = isLeaf ? segments.slice(0, -1).join(".") : "";
    const target =
      leafKind === "query" || leafKind === "mutation"
        ? (input?: unknown, callOpts?: RpcCallOptions) =>
            invokeUnary(procedure, leafKind, input, callOpts)
        : leafKind === "stream"
          ? (input?: unknown, callOpts?: RpcCallOptions) => invokeStream(procedure, input, callOpts)
          : () => undefined;

    // 子节点懒创建并缓存：重复属性访问退化为一次 Map 查找，不再每次分配 Proxy + 展开数组
    const children = new Map<string, unknown>();
    return new Proxy(target, {
      get(_target, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        let child = children.get(prop);
        if (child === undefined) {
          child = createBranch([...segments, prop]);
          children.set(prop, child);
        }
        return child;
      },
    });
  };

  return createBranch([]) as RpcClient<TRouter>;
}
