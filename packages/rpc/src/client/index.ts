import { defaultJsonRpcCodec } from "../codec.ts";
import { RPC_CODES } from "../status.ts";
import { RpcClientError, RpcConfigurationError } from "../errors.ts";
import type { RpcRouter } from "../procedure.ts";
import type { RpcCallOptions, RpcClientOptions, RpcClient } from "./types.ts";
import { mergeHeaders, parseErrorEnvelope } from "./http.ts";

const textDecoder = new TextDecoder();
const INSPECT_PROPS = new Set([
  "then",
  "toJSON",
  "toString",
  "valueOf",
  "constructor",
  "__v_isRef",
  "$$typeof",
]);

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
          { httpStatus: 504, cause: error },
        );
      }
      if (controller.signal.aborted) {
        throw new RpcClientError(
          procedure,
          RPC_CODES.Canceled,
          `RPC call "${procedure}" was canceled.`,
          {
            httpStatus: 408,
            cause: error,
          },
        );
      }
      throw new RpcClientError(
        procedure,
        RPC_CODES.Unavailable,
        error instanceof Error ? error.message : String(error),
        { httpStatus: 503, cause: error },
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
            { cause: error },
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
            { httpStatus: 504, cause: error },
          );
        }
        if (controller.signal.aborted) {
          throw new RpcClientError(
            procedure,
            RPC_CODES.Canceled,
            `RPC stream "${procedure}" was canceled.`,
            { httpStatus: 408, cause: error },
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
          : () => {
              const path = segments.length > 0 ? segments.join(".") : "<root>";
              throw new RpcClientError(
                path,
                RPC_CODES.InvalidArgument,
                `Cannot invoke RPC branch "${path}" directly; call a terminal .query(), .mutation(), or .stream() method.`,
              );
            };

    // 子节点懒创建并缓存：重复属性访问退化为一次 Map 查找，不再每次分配 Proxy + 展开数组
    const children = new Map<string, unknown>();
    return new Proxy(target, {
      get(_target, prop) {
        if (typeof prop === "symbol" || INSPECT_PROPS.has(prop)) return undefined;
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
