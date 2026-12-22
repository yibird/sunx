import type { RpcCodec } from "../codec.ts";
import type { RpcProcedureDefinition, RpcRouter, RpcRouterRecord } from "../procedure.ts";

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
