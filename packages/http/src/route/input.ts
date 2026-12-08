import type { HttpContext, RouteResult } from "../types.ts";
import type { RouteSchemas, SchemaAdapter, StandardSchemaV1 } from "../validation/schema.ts";

/** 从 Standard Schema / SchemaAdapter 推导校验后的输出类型；无法推导时为 `unknown`。 */
export type InferSchemaOutput<S> =
  S extends StandardSchemaV1<any, infer Output>
    ? Output
    : S extends SchemaAdapter<infer Output>
      ? Output
      : unknown;

type PrettifyReadonly<T> = { readonly [K in keyof T]: T[K] } & {};

type ParseRouteParams<Path extends string> = Path extends `${string}/:${infer Param}/${infer Rest}`
  ? PrettifyReadonly<{ [K in Param]: string } & ParseRouteParams<`/${Rest}`>>
  : Path extends `${string}/:${infer Param}`
    ? { readonly [K in Param]: string }
    : Path extends `${string}*${string}`
      ? { readonly "*": string }
      : Readonly<Record<string, never>>;

/** 从路由模板推导未校验的原始路径参数；`req.params` 始终是字符串。 */
export type RouteParams<Path extends string> = string extends Path
  ? Readonly<Record<string, string>>
  : ParseRouteParams<`/${Path}`>;

/**
 * 处理器收到的类型化视图。请求声明的输入源在校验/转换后提升为顶层字段：
 *
 * ```ts
 * const findUser = { params: z.object({ id: z.coerce.number() }) } as const;
 *
 * @Get("/:id", findUser)
 * find(input: Input<typeof findUser>) {
 *   return input.params.id; // number
 * }
 * ```
 *
 * 未声明的源保持原始形式：`params` 是路径参数，`query` 是 URLSearchParams，
 * `headers` 是 Headers；`body` 不存在。原始请求始终通过 `req` / `request` 读取。
 */
export type Input<S extends RouteSchemas = {}, Path extends string = string> = Omit<
  HttpContext,
  "params" | "query" | "headers"
> & {
  readonly params: S extends { params: infer P }
    ? [NonNullable<P>] extends [never]
      ? RouteParams<Path>
      : InferSchemaOutput<NonNullable<P>>
    : RouteParams<Path>;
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
} & (S extends { body: infer B }
    ? [NonNullable<B>] extends [never]
      ? {}
      : { readonly body: InferSchemaOutput<NonNullable<B>> }
    : {});

/** 路由处理器签名；返回值由框架统一转换为 Response。 */
export type HttpHandler<S extends RouteSchemas = {}, Path extends string = string> = (
  input: Input<S, Path>,
) => RouteResult | Promise<RouteResult>;

/**
 * 保留 Schema 对象的字面量类型，避免作为 `RouteSchemas` 传参后丢失推断。
 * 不改变运行时行为，返回同一个对象。
 */
export function defineRouteSchemas<const S extends RouteSchemas>(schemas: S): S {
  return schemas;
}
