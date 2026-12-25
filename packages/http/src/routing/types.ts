// @sunxjs/transform-ignore
import type { MiddlewareInput } from "../module.ts";
import type { TrackedStream } from "../sse/runtime.ts";
import type { HttpContext, HttpMethod, RouteInfo, RouteResult } from "../types.ts";
import type { RouteSchemas, SchemaAdapter, StandardSchemaV1 } from "../validation/index.ts";

export type InferSchemaOutput<S> =
  S extends StandardSchemaV1<unknown, infer Output>
    ? Output
    : S extends SchemaAdapter<infer Output>
      ? Output
      : unknown;

type SegmentKey<S extends string> = S extends `:${infer Name}` ? Name : S extends "*" ? "*" : never;

// Accumulate keys once. Only a dynamic segment can open the key set.
type ParseRouteParams<
  Path extends string,
  Keys extends string = never,
> = Path extends `${infer Segment}/${infer Rest}`
  ? string extends Segment
    ? Readonly<Record<string, string>> & ParseRouteParams<Rest, Keys>
    : ParseRouteParams<Rest, Keys | SegmentKey<Segment>>
  : string extends Path
    ? Readonly<Record<string, string>> & { readonly [K in Keys]: string }
    : { readonly [K in Keys | SegmentKey<Path>]: string };

// Cache common suffixes after a literal prefix, without losing leading wildcards.
export type RouteParams<Path extends string> = Path extends `/${infer Head}/${infer Rest}`
  ? string extends Head
    ? ParseRouteParams<Path>
    : Head extends `:${string}` | "*"
      ? ParseRouteParams<Path>
      : ParseRouteParams<Rest> & {}
  : string extends Path
    ? Readonly<Record<string, string>>
    : ParseRouteParams<Path>;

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
    : RouteContextObject<{}, Path>;

type DefaultStatus<Method> = Method extends "POST" ? 201 : 200;
type ResponseStatus<S, Method> = S extends { status: infer Status extends number }
  ? Status
  : "status" extends keyof S
    ? S["status"] extends undefined
      ? DefaultStatus<Method>
      : number
    : DefaultStatus<Method>;

type IsUnion<T, All = T> = T extends unknown ? ([All] extends [T] ? false : true) : never;

// A dynamic status must not turn every documented response into a valid handler result.
type MappedResponse<R, Status extends number> = number extends Status | keyof R
  ? unknown
  : IsUnion<Status> extends true
    ? unknown
    : [R] extends [Record<Status, infer Schema>]
      ? Schema
      : unknown;

type ValidatedResponse<S, Method> = [S] extends [{ responseMode: "validate"; response: infer R }]
  ? [R] extends [StandardSchemaV1]
    ? R
    : MappedResponse<R, ResponseStatus<S, Method>>
  : unknown;

// Validation consumes the handler's value before any Standard Schema transforms.
export type HandlerResult<S, Method extends HttpMethod> = [S] extends [{ status: 204 | 205 | 304 }]
  ? RouteResult
  : [ValidatedResponse<S, Method>] extends [StandardSchemaV1<infer Input, unknown>]
    ? unknown extends Input
      ? RouteResult
      : | (RouteResult & Input)
        | Response
        | TrackedStream
        | (S extends { status: number } ? never : null | undefined | void)
    : RouteResult;

export type HandlerReturn<T> = T | Promise<T>;

/** Set Method on a standalone handler to select the route's default response status. */
export type HttpHandler<
  S extends RouteSchemas = {},
  Path extends string = string,
  Method extends HttpMethod = HttpMethod,
> = (ctx: RouteContext<S, Path>) => HandlerReturn<HandlerResult<S, Method>>;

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
