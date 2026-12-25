// @sunxjs/transform-ignore
import type { MiddlewareInput } from "../module.ts";
import type { TrackedStream } from "../sse/runtime.ts";
import type { HttpContext, HttpMethod, RouteInfo, RouteResult } from "../types.ts";
import type { RouteSchemas, SchemaAdapter, StandardSchemaV1 } from "../validation/index.ts";

export type InferSchemaOutput<S> =
  S extends StandardSchemaV1<any, infer Output>
    ? Output
    : S extends SchemaAdapter<infer Output>
      ? Output
      : unknown;

type PrettifyReadonly<T> = { readonly [K in keyof T]: T[K] } & {};

type SegmentParams<Segment extends string> = string extends Segment
  ? Readonly<Record<string, string>>
  : Segment extends `:${infer Name}`
    ? { readonly [K in Name]: string }
    : Segment extends "*"
      ? { readonly "*": string }
      : {};

type ParseRouteParams<Path extends string, Params> = Path extends `${infer Segment}/${infer Rest}`
  ? ParseRouteParams<Rest, Params & SegmentParams<Segment>>
  : PrettifyReadonly<Params & SegmentParams<Path>>;

export type RouteParams<Path extends string> = ParseRouteParams<Path, {}>;

type EffectivePath<S extends RouteSchemas, Path extends string> = string extends Path
  ? S extends { readonly path: infer SP extends string }
    ? SP
    : string
  : Path;

type RouteContextObject<S extends RouteSchemas = {}, Path extends string = string> = Omit<
  HttpContext,
  "params" | "query" | "headers" | "valid"
> & {
  readonly params: S extends { params: infer P }
    ? [NonNullable<P>] extends [never]
      ? RouteParams<EffectivePath<S, Path>>
      : InferSchemaOutput<NonNullable<P>>
    : RouteParams<EffectivePath<S, Path>>;
  readonly query: S extends { query: infer Q }
    ? [NonNullable<Q>] extends [never]
      ? URLSearchParams
      : InferSchemaOutput<NonNullable<Q>>
    : URLSearchParams;
  readonly headers: S extends { headers: infer H }
    ? [NonNullable<H>] extends [never]
      ? Headers
      : InferSchemaOutput<NonNullable<H>>
    : Headers;
  readonly valid: {
    readonly params: S extends { params: infer P }
      ? [NonNullable<P>] extends [never]
        ? undefined
        : InferSchemaOutput<NonNullable<P>>
      : undefined;
    readonly query: S extends { query: infer Q }
      ? [NonNullable<Q>] extends [never]
        ? undefined
        : InferSchemaOutput<NonNullable<Q>>
      : undefined;
    readonly headers: S extends { headers: infer H }
      ? [NonNullable<H>] extends [never]
        ? undefined
        : InferSchemaOutput<NonNullable<H>>
      : undefined;
    readonly body: S extends { body: infer B }
      ? [NonNullable<B>] extends [never]
        ? undefined
        : InferSchemaOutput<NonNullable<B>>
      : undefined;
  };
} & (S extends { body: infer B }
    ? [NonNullable<B>] extends [never]
      ? {}
      : { readonly body: InferSchemaOutput<NonNullable<B>> }
    : {});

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
    ? RouteContextObject<SOrPath, Path>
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
type HandlerResult<S, Method, Fallback> = [S] extends [{ status: 204 | 205 | 304 }]
  ? Fallback
  : [ValidatedResponse<S, Method>] extends [StandardSchemaV1<infer Input, unknown>]
    ? unknown extends Input
      ? Fallback
      : | Input
        | Response
        | TrackedStream
        | (S extends { status: number } ? never : null | undefined | void)
    : Fallback;

export type HandlerReturn<S, Method extends HttpMethod = HttpMethod, Fallback = RouteResult> =
  HandlerResult<S, Method, Fallback> | Promise<HandlerResult<S, Method, Fallback>>;

/** Set Method on a standalone handler to select the route's default response status. */
export type HttpHandler<
  S extends RouteSchemas = {},
  Path extends string = string,
  Method extends HttpMethod = HttpMethod,
> = (ctx: RouteContext<S, Path>) => HandlerReturn<S, Method>;

export const defineRouteSchemas = <const S extends RouteSchemas>(schemas: S): S => schemas;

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
