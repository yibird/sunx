import type { BunRequest } from "bun";
import type { ScopeContext } from "@sunx/core";
import type { CookieJar } from "./cookies.ts";
import type { SseStream } from "./sse/stream.ts";
import type { RouteInputJsonSchemas, SchemaSource } from "./validation/schema.ts";

/** 支持的 HTTP 路由动词集合。 */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

declare const metadataBrand: unique symbol;
declare const stateBrand: unique symbol;

/** 唯一元数据键；不同包可各自 createMetadataKey，互不冲突。 */
export type MetadataKey<T = unknown> = symbol & { readonly [metadataBrand]: T };

/** 类型安全的请求/连接状态键；底层为隔离 `symbol`，配合 `ctx.get` / `ctx.set` 读写。 */
export type StateKey<T = unknown> = symbol & { readonly [stateBrand]: T };

/** 保留 `MetadataKey<T>` 值类型推导的只读路由元数据视图。 */
export interface ReadonlyMetadataMap extends ReadonlyMap<MetadataKey, unknown> {
  get<T>(key: MetadataKey<T>): T | undefined;
}

/** 启动期冻结的只读路由描述信息，供中间件、日志、OpenAPI 与诊断工具读取。 */
export interface RouteInfo {
  readonly method: HttpMethod;
  readonly path: string;
  readonly controller: string;
  readonly handler: string;
  readonly module: string;
  readonly metadata: ReadonlyMetadataMap;
  readonly sse: boolean;
  /** 仅 Adapter / Standard Schema 提供的 JSON Schema；可直接供 OpenAPI 工具读取。 */
  readonly jsonSchema?: RouteInputJsonSchemas;
  /** 声明了 Schema，但验证器未提供 JSON Schema 的输入源。 */
  readonly jsonSchemaMissing?: readonly SchemaSource[];
  /** 显式成功状态（`RouteSchemas.status`）；缺省时 POST 201、其它 200、空值 204。 */
  readonly status?: number;
}

/** 路由处理器允许返回的值类型；框架会自动归一化为标准 `Response`。 */
export type RouteResult = Response | SseStream | object | string | null | undefined;
/** 中间件调用下游链路的继续函数。 */
export type HttpNext = () => Promise<Response>;

/**
 * 中间件看到的原始请求上下文。输入校验发生在中间件之后、处理器之前，
 * 因此这里的 `params/query/headers` 始终是未转换的原始值；处理器使用 `Input<S>` 视图。
 */
export interface HttpContext<P = Readonly<Record<string, string>>> {
  readonly req: BunRequest;
  /** `req` 的别名；保留 Web 习惯的完整命名。 */
  readonly request: BunRequest;
  readonly method: HttpMethod;
  readonly path: string;
  readonly params: P;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly route: RouteInfo;
  /** 每个请求可写的中间件共享状态，懒创建。 */
  readonly state: Map<symbol, unknown>;
  /** 读取类型化状态键对应的值；未写入时不触发 `state` 分配。 */
  get<T>(key: StateKey<T>): T | undefined;
  /** 判断类型化状态键是否已写入；未写入时不触发 `state` 分配。 */
  has(key: StateKey<unknown>): boolean;
  /** 写入类型化状态键对应的值。 */
  set<T>(key: StateKey<T>, value: T): void;
  /** 移除类型化状态键；未写入时不触发 `state` 分配。 */
  delete(key: StateKey<unknown>): boolean;
  readonly cookies: CookieJar;
  /** 客户端 IP 地址（懒解析，支持 `server.trustedProxies` 与 `x-forwarded-for`）。 */
  readonly ip: string | undefined;
  /** 合并客户端断开、服务器 drain、超时的取消信号。 */
  readonly signal: AbortSignal;
  /**
   * 被动订阅请求中止/超时事件，不主动创建 `AbortController`；
   * 返回取消订阅函数，推荐在观测/日志中间件中使用以降低热路径分配。
   */
  onAbort(listener: (reason?: unknown) => void): () => void;
  /** 模块可见性的请求作用域，懒创建。 */
  readonly scope: ScopeContext;
  abort(reason?: unknown): void;
  json(value: unknown, init?: ResponseInit): Response;
  text(value: string, init?: ResponseInit): Response;
  html(value: string, init?: ResponseInit): Response;
  redirect(url: string, status?: number): Response;
  noContent(init?: ResponseInit): Response;
}

/** 函数式 HTTP 中间件签名，与 `HttpMiddleware.handle` 等价。 */
export type HttpMiddlewareFn = (ctx: HttpContext, next: HttpNext) => Response | Promise<Response>;

/** HTTP 中间件协议：接收原始 `HttpContext` 与 `next`，返回最终 `Response`。 */
export interface HttpMiddleware {
  handle(ctx: HttpContext, next: HttpNext): Response | Promise<Response>;
}

/** WebSocket `@OnUpgrade` 钩子收到的升级握手上下文（`query`/`cookies`/`ip` 均为懒解析）。 */
export interface UpgradeContext {
  readonly request: BunRequest;
  readonly gateway: string;
  readonly path: string;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly cookies: CookieJar;
  readonly ip: string | undefined;
}

/** `@OnUpgrade` 钩子可返回的显式决策对象：`allow: true` 时可附带只读连接数据透传给 `SocketContext.data`。 */
export interface UpgradeDecision<
  Data extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly allow: boolean;
  readonly data?: Data;
}

/** `@OnUpgrade` 钩子返回值：`true`/`undefined` 放行，`false` 返回 403，`Response` 原样响应，`{ allow, data? }` 放行并附带连接数据。 */
export type UpgradeResult<
  Data extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> =
  | boolean
  | Response
  | UpgradeDecision<Data>
  | undefined
  | Promise<boolean | Response | UpgradeDecision<Data> | undefined>;
