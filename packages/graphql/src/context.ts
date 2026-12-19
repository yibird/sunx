import { Loader, type LoaderDefinition } from "./loader.ts";

export interface GraphQLRouteInfo {
  /** 字段路径，如 `"Query.cats"`、`"Mutation.createCat"`、`"Cat.owner"`。 */
  readonly path: string;
  readonly method: "QUERY" | "MUTATION" | "SUBSCRIPTION" | "FIELD";
  readonly metadata: ReadonlyMap<string | symbol, unknown>;
}

/**
 * 每次 GraphQL 操作创建一份 `GraphQLContext`（含独立 `Loader` 缓存、共享 `state` 与 `AbortSignal`）。
 */
export interface GraphQLContext<TExtra extends object = Record<string, unknown>> {
  /** 原始 Web `Request`（HTTP / SSE / WebSocket upgrade）。 */
  readonly req?: Request;
  /** 请求头。 */
  readonly headers: Headers;
  /** 可选 `@sunxjs/http` 上下文对象（经 HTTP 中间件透传）。 */
  readonly http?: any;
  /** 请求级共享状态（Guard 写入的 `user` 或租户信息在所有子字段解析器间可见）。 */
  readonly state: Record<string, unknown>;
  /** 当前已认证用户（与 HTTP `ctx.user` 对齐）。 */
  user?: unknown;
  /** 取消信号（客户端断连或 WebSocket 关闭时触发）。 */
  readonly signal: AbortSignal;
  /** 按请求隔离的 `Loader` 实例获取器。 */
  loader<K, V>(
    def: LoaderDefinition<K, V, GraphQLContext<TExtra>>,
  ): Loader<K, V, GraphQLContext<TExtra>>;
  /** WebSocket `connection_init` 参数（仅 WS 订阅存在）。 */
  readonly connectionParams?: Readonly<Record<string, unknown>>;
  /** 自定义扩展字段（由 `context` 回调注入）。 */
  readonly extra?: TExtra;
}

/** 传给 Guard / Interceptor 的字段级执行上下文。 */
export interface GqlExecutionContext<TParent = any, TArgs = any> {
  readonly req?: Request;
  readonly headers: Headers;
  readonly http?: any;
  readonly state: Record<string, unknown>;
  user?: unknown;
  readonly signal: AbortSignal;
  readonly parent: TParent;
  readonly args: TArgs;
  readonly context: GraphQLContext;
  readonly info: any;
  readonly route: GraphQLRouteInfo;
}

export function createGraphQLContext(options: {
  readonly req?: Request;
  readonly headers?: Headers;
  readonly http?: any;
  readonly signal?: AbortSignal;
  readonly connectionParams?: Readonly<Record<string, unknown>>;
  readonly extra?: Record<string, unknown>;
}): GraphQLContext {
  const loaders = new Map<LoaderDefinition<any, any, any>, Loader<any, any, any>>();
  const headers = options.headers ?? options.req?.headers ?? new Headers();
  const state: Record<string, unknown> = {};
  const controller = options.signal ? undefined : new AbortController();
  const signal = options.signal ?? controller!.signal;

  const ctx: GraphQLContext = {
    ...(options.req ? { req: options.req } : {}),
    headers,
    ...(options.http !== undefined ? { http: options.http } : {}),
    state,
    ...(options.http && typeof options.http === "object" && "user" in options.http
      ? { user: (options.http as { user?: unknown }).user }
      : {}),
    signal,
    ...(options.connectionParams ? { connectionParams: options.connectionParams } : {}),
    ...(options.extra ? { extra: options.extra } : {}),
    loader<K, V>(def: LoaderDefinition<K, V, any>): Loader<K, V, any> {
      let instance = loaders.get(def);
      if (!instance) {
        instance = new Loader(def, ctx);
        loaders.set(def, instance);
      }
      return instance;
    },
  };

  return ctx;
}
