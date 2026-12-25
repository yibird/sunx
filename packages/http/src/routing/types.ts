// @sunxjs/transform-ignore
import type { MiddlewareInput } from "../module.ts";
import type { SseStream } from "../sse/stream.ts";
import type { HttpContext, RouteInfo, RouteResult } from "../types.ts";
import type { RouteSchemas, SchemaAdapter, StandardSchemaV1 } from "../validation/index.ts";

export type InferSchemaOutput<S> =
  S extends StandardSchemaV1<unknown, infer Output>
    ? Output
    : S extends SchemaAdapter<infer Output>
      ? Output
      : unknown;

// Reuse the dynamic suffix across prefixes and build the parameter object only once.
type NamedParams<
  Tail extends string,
  Keys extends string = never,
> = Tail extends `${infer Name}/${infer Rest}`
  ? `/${Rest}` extends `${string}/:${infer Next}`
    ? NamedParams<Next, Keys | Name>
    : Rest extends `${string}*${string}`
      ? { readonly [K in Keys | Name | "*"]: string }
      : Readonly<Record<string, string>> & { readonly [K in Keys | Name]: string }
  : { readonly [K in Keys | Tail]: string };

// `& {}` lets TS cache the initial suffix while NamedParams stays tail-recursive.
type ParseRouteParams<Path extends string> = Path extends `${string}/:${infer Tail}`
  ? Tail extends `${string}/${string}`
    ? NamedParams<Tail> & {}
    : { readonly [K in Tail]: string }
  : Path extends `${string}*${string}`
    ? { readonly "*": string }
    : Readonly<Record<string, string>>;

export type RouteParams<Path extends string> = ParseRouteParams<`/${Path}`>;

// Distribute over the schema, not its output: an installed validator can return undefined.
type SourceValue<T, Raw> = T extends undefined ? Raw : InferSchemaOutput<T>;
type Source<S, K extends PropertyKey, Raw = undefined> = K extends keyof S
  ? SourceValue<S[K], Raw>
  : Raw;
type BodyView<S> = "body" extends keyof S
  ? [S["body"]] extends [undefined]
    ? {}
    : undefined extends S["body"]
      ? { readonly body?: Source<S, "body"> }
      : { readonly body: Source<S, "body"> }
  : {};

type RouteContextObject<S extends RouteSchemas, Path extends string> = Omit<
  HttpContext,
  "params" | "query" | "headers" | "valid"
> & {
  readonly params: Source<S, "params", RouteParams<Path>>;
  readonly query: Source<S, "query", URLSearchParams>;
  readonly headers: Source<S, "headers", Headers>;
  readonly valid: { readonly [K in "params" | "query" | "headers" | "body"]: Source<S, K> };
} & BodyView<S>;

// Distribute over schemas once, resolving the fallback path only when one is declared.
export type SchemaRouteContext<S extends RouteSchemas, Path extends string> = S extends {
  readonly path: string;
}
  ? RouteContextObject<S, string extends Path ? S["path"] : Path>
  : RouteContextObject<S, Path>;

/**
 * 路由处理器接收的完整请求上下文类型（扩展自 `HttpContext`）。
 *
 * - 无 Schema：`RouteContext` 或 `RouteContext<"/:id">`（按路径模板推导 `params`）
 * - 有 Schema：`RouteContext<typeof schemas>` 或 `RouteContext<typeof schemas, "/:id">`
 */
export type RouteContext<
  SOrPath extends RouteSchemas | string = {},
  Path extends string = string,
> = SOrPath extends string
  ? RouteContextObject<{}, SOrPath>
  : SOrPath extends RouteSchemas
    ? SchemaRouteContext<SOrPath, Path>
    : RouteContextObject<{}, string>;

// Handlers provide the input of a response transform, not the serialized output.
type ResponseInput<T> = T extends StandardSchemaV1<infer Input, unknown> ? Input : unknown;
type ResponseAt<T, Status extends number> = T extends StandardSchemaV1
  ? ResponseInput<T>
  : Status extends keyof T
    ? ResponseInput<T[Status]>
    : `${Status}` extends keyof T
      ? ResponseInput<T[`${Status}`]>
      : unknown;

type ValidatedResult<T, Status extends number> = Status extends 204 | 205 | 304
  ? RouteResult
  : Response | SseStream | (RouteResult & ResponseAt<T, Status>);

export type HandlerResult<S, Default extends number> = [S] extends [never]
  ? RouteResult
  : S extends { readonly responseMode: "validate"; readonly response: infer R }
    ? S extends { readonly status: infer Status extends number }
      ? ValidatedResult<R, Status>
      : ValidatedResult<R, Default> | null | undefined
    : RouteResult;

export type HandlerReturn<T> = T | Promise<T>;

export type HttpHandler<S extends RouteSchemas = {}, Path extends string = string> = (
  ctx: RouteContext<S, Path>,
) => HandlerReturn<HandlerResult<S, number>>;

export type CheckedOptions<S, Shape = RouteSchemas, Path extends string = string> = S &
  Record<Exclude<keyof S, keyof Shape>, never> &
  (S extends { readonly path: infer P extends string }
    ? string extends P
      ? unknown
      : { readonly path: NoInfer<Path> }
    : unknown);

export const defineRouteSchemas = <const S extends RouteSchemas>(schemas: CheckedOptions<S>): S =>
  schemas;

export interface DiscoveredRoute {
  readonly info: RouteInfo;
  readonly controller: object;
  readonly rawHandler: (this: object, input?: unknown) => unknown | Promise<unknown>;
  readonly elideThis: boolean;
  readonly handler: (input: unknown) => unknown | Promise<unknown>;
  readonly zeroArgHandler: (() => unknown | Promise<unknown>) | undefined;
  readonly schemas: RouteSchemas | undefined;
  readonly responseHeaders: Bun.HeadersInit | undefined;
  readonly sse: boolean;
  readonly timeout: number | undefined;
  readonly classMiddleware: readonly MiddlewareInput[];
  readonly methodMiddleware: readonly MiddlewareInput[];
}

export interface DiscoverControllerOptions {
  readonly controllerName: string;
  readonly moduleName: string;
  readonly prefix?: string;
}
