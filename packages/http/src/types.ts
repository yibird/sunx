// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import type { ScopeContext } from "@sunxjs/core";
import type { CookieJar } from "./cookies/index.ts";
import type { SseStream } from "./sse/stream.ts";
import type { HttpSession } from "./session/http-session.ts";
import type {
  HttpSchema,
  MultipartLimits,
  RouteInputJsonSchemas,
  SchemaSource,
} from "./validation/index.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
declare const metadataBrand: unique symbol;
declare const stateBrand: unique symbol;
export type MetadataKey<T = unknown> = symbol & { readonly [metadataBrand]: T };
/** 不变类型化状态键：阻止通过 `ctx.set<unknown>(numKey, "wrong")` 显式宽化绕过值类型校验。 */
export type StateKey<T = unknown> = symbol & { readonly [stateBrand]: (value: T) => T };
type PlainStateKey = symbol & { readonly [stateBrand]?: never };
/** 请求/连接状态表：对 `StateKey<T>` 强类型校验读写值，同时保留普通 `symbol` 键的自由访问。 */
export interface ContextStateMap extends Omit<Map<symbol, unknown>, "get" | "set"> {
  get<T>(key: StateKey<T>): T | undefined;
  get(key: PlainStateKey): unknown;
  set<T>(key: StateKey<T>, value: NoInfer<T>): this;
  set(key: PlainStateKey, value: unknown): this;
}
export interface ReadonlyMetadataMap extends ReadonlyMap<MetadataKey, unknown> {
  get<T>(key: MetadataKey<T>): T | undefined;
}
export interface RouteInfo {
  readonly method: HttpMethod;
  readonly path: string;
  readonly controller: string;
  readonly handler: string;
  readonly module: string;
  readonly metadata: ReadonlyMetadataMap;
  readonly sse: boolean;
  readonly jsonSchema?: RouteInputJsonSchemas;
  readonly jsonSchemaMissing?: readonly SchemaSource[];
  readonly status?: number;
  readonly limits?: MultipartLimits;
  readonly response?: HttpSchema | Readonly<Record<number, HttpSchema>>;
}
// Promises must match the asynchronous branch, never the plain object branch.
type RouteData = (object | Readonly<Record<string, unknown>>) & { readonly then?: never };
export type RouteResult = Response | SseStream | RouteData | string | null | undefined;
export type HttpNext = () => Promise<Response>;
export type HttpSyncNext = () => Response | Promise<Response>;
export interface HttpContext<P = Readonly<Record<string, string>>> {
  readonly req: BunRequest;
  readonly request: BunRequest;
  readonly method: HttpMethod;
  readonly path: string;
  readonly params: P;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  /** 始终为原始路由参数（不受 `params` Schema 校验结果覆盖）。 */
  readonly rawParams: Readonly<Record<string, string>>;
  /** 始终为原始 `URLSearchParams`（不受 `query` Schema 校验结果覆盖）。 */
  readonly searchParams: URLSearchParams;
  /** 始终为原始请求 `Headers`（不受 `headers` Schema 校验结果覆盖）。 */
  readonly requestHeaders: Headers;
  /** 预先快照的传输层 `Content-Length` 字节数（无请求体、分块传输或非法值时为 `undefined`）。 */
  readonly transportBodyLength?: number;
  /** 读取上游解码中间件（如 `@sunxjs/http-msgpack`）注入的预解析请求体。 */
  readonly parsedBody?: unknown;
  /** 由上游解码中间件注入预解析请求体，供路由 Schema 校验与控制器直接消费。 */
  setParsedBody?(value: unknown): void;
  /** 读取上游验签中间件（如 `@sunxjs/http-webhook`）注入的原始请求体字节。 */
  readonly rawBody?: Uint8Array;
  /** 由上游中间件注入原始请求体字节，使下游 Schema 校验免于触发 `request.bodyUsed` 报错。 */
  setRawBody?(bytes: Uint8Array): void;
  /** 经 Schema 校验后的强类型输入集合（仅当路由声明对应 Schema 时存在对应字段）。 */
  readonly valid?: Readonly<{
    readonly params?: unknown;
    readonly query?: unknown;
    readonly headers?: unknown;
    readonly body?: unknown;
  }>;
  readonly route: RouteInfo;
  readonly state: ContextStateMap;
  get<T>(key: StateKey<T>): T | undefined;
  has<T>(key: StateKey<T>): boolean;
  set<T>(key: StateKey<T>, value: NoInfer<T>): void;
  delete<T>(key: StateKey<T>): boolean;
  readonly cookies: CookieJar;
  readonly session: HttpSession;
  readonly ip: string | undefined;
  readonly signal: AbortSignal;
  onAbort(listener: (reason?: unknown) => void): () => void;
  readonly scope: ScopeContext;
  abort(reason?: unknown): void;
  json(value: unknown, init?: ResponseInit): Response;
  text(value: string, init?: ResponseInit): Response;
  html(value: string, init?: ResponseInit): Response;
  redirect(url: string, status?: number): Response;
  noContent(init?: ResponseInit): Response;
}
export interface HttpMiddlewareMetadata {
  /** 可选中间件诊断名称（如 `"sunx:http-cors"`）。 */
  readonly name?: string;
  /** 仅挂载到该路径前缀下的已匹配路由（未匹配路由回退链仍会执行）。 */
  readonly pathPrefix?: string;
  /** 仅挂载到指定 HTTP 方法集合内的已匹配路由。 */
  readonly matchMethods?: readonly HttpMethod[];
  /** 仅挂载到路径模板可能命中此列表中任一路径的已匹配路由。 */
  readonly matchPaths?: readonly string[];
  /**
   * 可选编译期路由裁剪谓词：返回 `false` 时该中间件不会挂载到对应路由上，
   * 使注解型中间件（如 `@Idempotent`、`@RequireAuth`）在无关路由上保持零运行期开销并保留静态/快路径层级。
   */
  readonly matchRoute?: (route: RouteInfo) => boolean;
  /** 优雅停机排空期（`draining`）豁免 `503` 的请求路径列表（如 `["/livez"]`）。 */
  readonly drainExemptPaths?: readonly string[];
  /** 是否在进入中间件链前预先快照传输层 `Content-Length` 到 `ctx.transportBodyLength`。 */
  readonly captureTransportBodyLength?: boolean;
  /**
   * 声明该中间件兼容同步 `Response` 返回值（先判断 `out instanceof Response` 或使用 `await next()`，而非直接调用 `next().then(...)`）。
   * 启用后，当下游层与终端路由均为同步时，`next()` 直接返回同步 `Response` 对象，保留零 `Promise` 快速路径。
   */
  readonly sync?: boolean;
}

type MiddlewareMode<Sync extends boolean> = true extends Sync
  ? { readonly sync: Sync }
  : { readonly sync?: false };

type MiddlewareCallback<Next extends HttpSyncNext> = (
  ctx: HttpContext,
  next: Next,
) => Response | Promise<Response>;
type NextFor<Sync extends boolean> = true extends Sync ? HttpSyncNext : HttpNext;

// Function properties keep strict parameter variance, including for class implementations.
export type HttpMiddleware<Sync extends boolean = false> = HttpMiddlewareMetadata &
  MiddlewareMode<Sync> & { handle: MiddlewareCallback<NextFor<Sync>> };

export type HttpMiddlewareFn<Sync extends boolean = false> = HttpMiddlewareMetadata &
  MiddlewareMode<Sync> &
  MiddlewareCallback<NextFor<Sync>>;

export type RegisteredMiddleware = HttpMiddleware | HttpMiddleware<boolean>;
// Keep inline functions contextually typed as the default mode while checking marked functions strictly.
export type RegisteredMiddlewareFn =
  | HttpMiddlewareFn
  | (HttpMiddlewareFn<boolean> & {
      <Next extends HttpSyncNext>(ctx: HttpContext, next: Next): Response | Promise<Response>;
    });
