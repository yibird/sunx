import type { EventBus, Logger, ModuleRef, ScopeContext } from "@sunxjs/core";
import type { RpcCodec } from "../codec.ts";
import type { RpcInterceptor, RpcObserver } from "../contracts.ts";
import type { RpcEventPayloadMap } from "../events.ts";
import type { RpcProcedureDefinition, RpcRouter, RpcRouterRecord } from "../procedure.ts";

export type RpcServerState = "ready" | "draining" | "closed";

/** `createRpcServer()` / `RpcModule.forRoot()` 服务端配置选项。 */
export interface RpcServerOptions<TRouter extends RpcRouter<any> = RpcRouter<any>> {
  /** 已定义的根路由树。 */
  readonly router: TRouter;
  /** HTTP 挂载前缀，默认 `"/rpc"`。 */
  readonly prefix?: string;
  /**
   * `prefix` 的兼容别名（与 `GraphQLModule` / `DevToolsModule` / `McpModule` 的 `path` 选项对齐）；
   * 若同时配置 `prefix` 与 `path` 且规范化后不同将抛出 `RpcConfigurationError`。
   * @deprecated 请优先使用 `prefix`。
   */
  readonly path?: string;
  /** 是否允许 `@sunxjs/http` 自动挂载 `RpcMiddleware`（默认 `true`）。 */
  readonly autoMount?: boolean;
  /** 负载编解码器，默认 `JsonRpcCodec`。 */
  readonly codec?: RpcCodec;
  /** 单次请求体最大字节上限，默认 `1_048_576`（1 MiB）。 */
  readonly maxBodyBytes?: number;
  /** Unary 调用默认超时时间（毫秒）；`0` 或省略表示不设额外超时。 */
  readonly timeout?: number;
  /** 是否向外暴露未识别的内部异常消息（生产默认 `false`，仅开发环境建议开启）。 */
  readonly exposeInternalErrors?: boolean;
  /** 全局拦截器链（由外向内包裹所有过程调用）。 */
  readonly interceptors?: readonly RpcInterceptor[];
  /** 可选单观测器。 */
  readonly observer?: RpcObserver;
  /** 可选多观测器列表（与 `observer` 合并执行，彼此异常隔离）。 */
  readonly observers?: readonly RpcObserver[];
  /** 可选 `@sunxjs/core` Logger（由 `RpcModule` 自动注入）。 */
  readonly logger?: Logger;
  /** 可选 `@sunxjs/core` EventBus（由 `RpcModule` 自动注入；支持通用 `EventBus` 或窄化 `EventBus<RpcEventPayloadMap>`）。 */
  readonly events?: EventBus<RpcEventPayloadMap> | EventBus;
  /** 可选 `@sunxjs/core` ModuleRef，用于按需创建每请求 `ScopeContext`。 */
  readonly moduleRef?: ModuleRef;
  /** 优雅停机等待在途调用与活跃流收敛的上限（毫秒），默认 `10_000`。 */
  readonly shutdownTimeout?: number;
}

/** 供 `@sunxjs/http` 鸭子类型兼容的中间件接口（零硬依赖 `@sunxjs/http`）。 */
export interface RpcHttpContextLike {
  readonly req: Request;
  readonly request?: Request;
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly signal?: AbortSignal;
  readonly scope?: ScopeContext;
}

export interface RpcHttpMiddleware {
  readonly pathPrefix?: string;
  handle(ctx: RpcHttpContextLike, next: () => Promise<Response>): Promise<Response>;
}

/** 服务端内直调 `server.call()` 的可选参数。 */
export interface RpcDirectCallOptions {
  readonly headers?: Bun.HeadersInit;
  readonly signal?: AbortSignal;
}

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;
type JoinProcedurePath<Prefix extends string, Key extends string> = Prefix extends ""
  ? Key
  : `${Prefix}.${Key}`;

type FlattenUnaryEntries<TRoutes extends RpcRouterRecord, Prefix extends string = ""> = {
  [K in keyof TRoutes & string]: TRoutes[K] extends RpcRouter<infer TSub>
    ? FlattenUnaryEntries<TSub, JoinProcedurePath<Prefix, K>>
    : TRoutes[K] extends RpcProcedureDefinition<"query" | "mutation", infer TIn, infer TOut>
      ? { readonly [P in JoinProcedurePath<Prefix, K>]: readonly [TIn, TOut] }
      : never;
}[keyof TRoutes & string];

export type IsGenericRouter<TRouter extends RpcRouter<any>> =
  TRouter extends RpcRouter<infer TRoutes> ? (string extends keyof TRoutes ? true : false) : true;

export type UnaryProcedureMap<TRouter extends RpcRouter<any>> =
  TRouter extends RpcRouter<infer TRoutes>
    ? [FlattenUnaryEntries<TRoutes>] extends [never]
      ? {}
      : UnionToIntersection<FlattenUnaryEntries<TRoutes>>
    : {};

export type DirectCallArgs<TIn> = [TIn] extends [void]
  ? [input?: undefined, options?: RpcDirectCallOptions]
  : undefined extends TIn
    ? [input?: TIn, options?: RpcDirectCallOptions]
    : [input: TIn, options?: RpcDirectCallOptions];
