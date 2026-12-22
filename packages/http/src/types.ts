import type { BunRequest } from "bun";
import type { ScopeContext } from "@sunxjs/core";
import type { CookieJar } from "./cookies.ts";
import type { SseStream } from "./realtime.ts";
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
export type StateKey<T = unknown> = symbol & { readonly [stateBrand]: T };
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
export type RouteResult = Response | SseStream | object | string | null | undefined;
export type HttpNext = () => Promise<Response>;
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
  /** 经 Schema 校验后的强类型输入集合（仅当路由声明对应 Schema 时存在对应字段）。 */
  readonly valid?: Readonly<{
    readonly params?: unknown;
    readonly query?: unknown;
    readonly headers?: unknown;
    readonly body?: unknown;
  }>;
  readonly route: RouteInfo;
  readonly state: Map<symbol, unknown>;
  get<T>(key: StateKey<T>): T | undefined;
  has(key: StateKey<unknown>): boolean;
  set<T>(key: StateKey<T>, value: T): void;
  delete(key: StateKey<unknown>): boolean;
  readonly cookies: CookieJar;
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
export type HttpMiddlewareFn = ((
  ctx: HttpContext,
  next: HttpNext,
) => Response | Promise<Response>) & {
  readonly pathPrefix?: string;
};
export interface HttpMiddleware {
  readonly pathPrefix?: string;
  handle(ctx: HttpContext, next: HttpNext): Response | Promise<Response>;
}
export interface UpgradeContext {
  readonly request: BunRequest;
  readonly gateway: string;
  readonly path: string;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly cookies: CookieJar;
  readonly ip: string | undefined;
}
export interface UpgradeDecision<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly allow: boolean;
  readonly data?: D;
}
export type UpgradeResult<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> =
  | boolean
  | Response
  | UpgradeDecision<D>
  | undefined
  | Promise<boolean | Response | UpgradeDecision<D> | undefined>;
