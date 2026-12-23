// @sunxjs/transform-ignore
import type { MiddlewareInput } from "../module.ts";
import type { HttpContext, RouteInfo, RouteResult } from "../types.ts";
import type { RouteSchemas, SchemaAdapter, StandardSchemaV1 } from "../validation/index.ts";

export type InferSchemaOutput<S> =
  S extends StandardSchemaV1<any, infer Output>
    ? Output
    : S extends SchemaAdapter<infer Output>
      ? Output
      : unknown;

type PrettifyReadonly<T> = { readonly [K in keyof T]: T[K] } & {};

type ParseRouteParams<Path extends string> = Path extends `${string}/:${infer P}/${infer Rest}`
  ? PrettifyReadonly<{ [K in P]: string } & ParseRouteParams<`/${Rest}`>>
  : Path extends `${string}/:${infer P}`
    ? { readonly [K in P]: string }
    : Path extends `${string}*${string}`
      ? { readonly "*": string }
      : Readonly<Record<string, string>>;

export type RouteParams<Path extends string> = string extends Path
  ? Readonly<Record<string, string>>
  : ParseRouteParams<`/${Path}`>;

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
    : RouteContextObject<{}, string>;

export type HttpHandler<S extends RouteSchemas = {}, Path extends string = string> = (
  ctx: RouteContext<S, Path>,
) => RouteResult | Promise<RouteResult>;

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
