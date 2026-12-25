// @sunxjs/transform-ignore
import type { ProviderDependency } from "@sunxjs/core";
import {
  EMPTY_MW,
  type ControllerExcludeRule,
  type ControllerIncludeRule,
} from "../decorators/metadata.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import type { MiddlewareInput } from "../module.ts";
import type { SseResult } from "../sse/stream.ts";
import type { HttpMethod, MetadataKey, RouteResult } from "../types.ts";
import { assertRouteSchemas } from "../validation/schema.ts";
import type { RouteSchemas } from "../validation/types.ts";
import type { HandlerResult, HandlerReturn, SchemaRouteContext } from "./types.ts";
import { isArray, isFunc, isObject, isString, isSymbol } from "@sunxjs/core/internal";

const VALID_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ROUTE_EXTRA_KEYS = new Set(["name", "middleware", "metadata", "decorators"]);

export type MetadataEntry<T = unknown> = readonly [key: MetadataKey<T>, value: T];

type CheckEntry<E> = E extends readonly [MetadataKey<infer T>, unknown] ? MetadataEntry<T> : never;
type CheckedEntries<M> = { readonly [I in keyof M]: CheckEntry<M[I]> };
// Constrain only the supplied keys, keeping generic decorators and DI tuples inferable.
export type CheckedRegistration<S, Shape = FunctionalRouteOptions> = object &
  Shape & {
    [K in keyof S]: K extends "metadata"
      ? CheckedEntries<S[K]>
      : K extends keyof Shape
        ? unknown
        : never;
  };

type MatchingPath<Path extends string, S> = Path &
  (S extends { readonly path: string } ? (string extends Path ? unknown : S["path"]) : unknown);

export type ControllerClassDecorator = (
  target: abstract new (...args: never[]) => object,
  context: ClassDecoratorContext,
) => unknown;
export type RouteMethodDecorator = (
  target: (...args: any[]) => unknown,
  context: ClassMethodDecoratorContext,
) => unknown;

interface DefineControllerBaseOptions<D extends readonly ProviderDependency[] = readonly []> {
  readonly name?: string;
  readonly inject?: D;
  readonly middleware?: readonly MiddlewareInput[];
  readonly includes?: readonly ControllerIncludeRule[];
  readonly excludes?: readonly ControllerExcludeRule[];
  readonly timeout?: number;
  readonly metadata?: readonly MetadataEntry[];
  readonly decorators?: readonly ControllerClassDecorator[];
}

export type DefineControllerOptions<
  D extends readonly ProviderDependency[] = readonly [],
  Prefix extends string = string,
> =
  | (DefineControllerBaseOptions<D> & { readonly path?: Prefix; readonly prefix?: never })
  | (DefineControllerBaseOptions<D> & { readonly prefix?: Prefix; readonly path?: never });

export interface FunctionalRouteOptions<Path extends string = string> extends RouteSchemas<Path> {
  readonly name?: string;
  readonly middleware?: readonly MiddlewareInput[];
  readonly metadata?: readonly MetadataEntry[];
  readonly decorators?: readonly RouteMethodDecorator[];
}

type ChildPath<Prefix extends string, Path extends string> = Prefix extends "" | "/"
  ? Path
  : Path extends `/${string}`
    ? `${Prefix}${Path}`
    : `${Prefix}/${Path}`;

type RawHandler<Path extends string> = (
  ctx: SchemaRouteContext<{}, Path>,
) => HandlerReturn<RouteResult>;

// Infer from the registration, not a reusable handler. Keep the two checks independent.
type BuilderHandler<S extends RouteSchemas, Path extends string, Method extends HttpMethod> = (
  ctx: NoInfer<SchemaRouteContext<S, Path>>,
) => NoInfer<HandlerReturn<HandlerResult<S, Method>>>;

// Raw routes never consult the status table. Share their signatures across verbs.
interface RawVerbMethod<Prefix extends string> {
  (handler: RawHandler<Prefix>): ControllerRouteBuilder<Prefix>;
  <const Path extends string>(
    path: Path,
    handler: RawHandler<ChildPath<Prefix, Path>>,
  ): ControllerRouteBuilder<Prefix>;
}

interface SchemaVerbMethod<Method extends HttpMethod, Prefix extends string> {
  <const S extends CheckedRegistration<S> & { readonly path: string }>(
    options: S,
    handler: BuilderHandler<S, ChildPath<Prefix, S["path"]>, Method>,
  ): ControllerRouteBuilder<Prefix>;
  <const Path extends string, const S extends CheckedRegistration<S>>(
    path: MatchingPath<Path, NoInfer<S>>,
    options: S,
    handler: BuilderHandler<S, ChildPath<Prefix, Path>, Method>,
  ): ControllerRouteBuilder<Prefix>;
}

export interface RouteVerbMethod<Method extends HttpMethod = HttpMethod, Prefix extends string = "">
  extends RawVerbMethod<Prefix>, SchemaVerbMethod<Method, Prefix> {}

type SseHandler<S extends RouteSchemas, Path extends string> = (
  ctx: SchemaRouteContext<S, Path>,
) => SseResult | Promise<SseResult>;
export interface SseRouteMethod<Prefix extends string = ""> {
  (handler: SseHandler<{}, Prefix>): ControllerRouteBuilder<Prefix>;
  <const Path extends string>(
    path: Path,
    handler: SseHandler<{}, ChildPath<Prefix, Path>>,
  ): ControllerRouteBuilder<Prefix>;
  <const S extends CheckedRegistration<S> & { readonly path: string }>(
    options: S,
    handler: SseHandler<S, ChildPath<Prefix, S["path"]>>,
  ): ControllerRouteBuilder<Prefix>;
  <const Path extends string, const S extends CheckedRegistration<S>>(
    path: MatchingPath<Path, NoInfer<S>>,
    options: S,
    handler: SseHandler<S, ChildPath<Prefix, Path>>,
  ): ControllerRouteBuilder<Prefix>;
}

export interface ExplicitVerbMethod<Prefix extends string = ""> {
  (method: HttpMethod, handler: RawHandler<Prefix>): ControllerRouteBuilder<Prefix>;
  <const Path extends string>(
    method: HttpMethod,
    path: Path,
    handler: RawHandler<ChildPath<Prefix, Path>>,
  ): ControllerRouteBuilder<Prefix>;
  <
    const S extends CheckedRegistration<S> & { readonly path: string },
    const Method extends HttpMethod = HttpMethod,
  >(
    method: Method,
    options: S,
    handler: BuilderHandler<S, ChildPath<Prefix, S["path"]>, Method>,
  ): ControllerRouteBuilder<Prefix>;
  <
    const Path extends string,
    const S extends CheckedRegistration<S>,
    const Method extends HttpMethod = HttpMethod,
  >(
    method: Method,
    path: MatchingPath<Path, NoInfer<S>>,
    options: S,
    handler: BuilderHandler<S, ChildPath<Prefix, Path>, Method>,
  ): ControllerRouteBuilder<Prefix>;
}

export interface ControllerRouteBuilder<Prefix extends string = ""> {
  readonly get: RouteVerbMethod<"GET", Prefix>;
  readonly post: RouteVerbMethod<"POST", Prefix>;
  readonly put: RouteVerbMethod<"PUT", Prefix>;
  readonly patch: RouteVerbMethod<"PATCH", Prefix>;
  readonly delete: RouteVerbMethod<"DELETE", Prefix>;
  readonly head: RouteVerbMethod<"HEAD", Prefix>;
  readonly options: RouteVerbMethod<"OPTIONS", Prefix>;
  readonly sse: SseRouteMethod<Prefix>;
  readonly route: ExplicitVerbMethod<Prefix>;
}

export interface RecordedFunctionalRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly sse: boolean;
  readonly explicitName: string | undefined;
  readonly schemas: RouteSchemas | undefined;
  readonly middleware: readonly MiddlewareInput[];
  readonly metadata: readonly MetadataEntry[];
  readonly decorators: readonly RouteMethodDecorator[];
  readonly fn: (input?: unknown) => unknown;
}

export const isPlainObj = (v: unknown): v is Readonly<Record<string, unknown>> =>
  isObject(v) && !isArray(v);

export function assertMetadataEntries(entries: unknown, label: string): readonly MetadataEntry[] {
  if (entries === undefined) return [];
  if (!isArray(entries)) {
    throw new HttpDefinitionError(`${label} metadata must be an array of [key, value] entries.`);
  }
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (!isArray(item) || item.length !== 2 || !isSymbol(item[0])) {
      throw new HttpDefinitionError(
        `${label} metadata[${i}] must be a [MetadataKey, value] tuple.`,
      );
    }
  }
  return entries as readonly MetadataEntry[];
}

export function assertDecoratorList<T extends Function>(
  list: unknown,
  label: string,
): readonly T[] {
  if (list === undefined) return [];
  if (!isArray(list) || !list.every((fn) => isFunc(fn))) {
    throw new HttpDefinitionError(`${label} decorators must be an array of decorator functions.`);
  }
  return list as readonly T[];
}

function extractRouteSchemas(
  options: FunctionalRouteOptions | undefined,
): RouteSchemas | undefined {
  if (options === undefined) return undefined;
  let hasSchemaKey = false;
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(options)) {
    if (ROUTE_EXTRA_KEYS.has(key)) continue;
    hasSchemaKey = true;
    picked[key] = (options as Readonly<Record<string, unknown>>)[key];
  }
  if (!hasSchemaKey) return undefined;
  const schemas = picked as RouteSchemas;
  assertRouteSchemas(schemas);
  return schemas;
}

function parseFunctionalRouteArgs(
  label: string,
  method: HttpMethod,
  sse: boolean,
  args: readonly unknown[],
): RecordedFunctionalRoute {
  let path: string;
  let rawOptions: FunctionalRouteOptions | undefined;
  let fn: unknown;

  if (args.length === 1) {
    path = "/";
    fn = args[0];
  } else if (args.length === 2) {
    const first = args[0];
    fn = args[1];
    if (isString(first)) {
      path = first;
    } else if (isPlainObj(first)) {
      if (!isString(first["path"])) {
        throw new HttpDefinitionError(
          `Single-options ${label}(options, handler) requires a string "path" property.`,
        );
      }
      path = first["path"];
      rawOptions = first as FunctionalRouteOptions;
    } else {
      throw new HttpDefinitionError(
        `${label}() expects (handler), (path, handler), (optionsWithPath, handler), or (path, options, handler).`,
      );
    }
  } else if (args.length === 3) {
    if (!isString(args[0])) {
      throw new HttpDefinitionError(`${label}(path, options, handler) requires a string path.`);
    }
    if (args[1] !== undefined && !isPlainObj(args[1])) {
      throw new HttpDefinitionError(`${label}(path, options, handler) options must be an object.`);
    }
    path = args[0];
    rawOptions = args[1] as FunctionalRouteOptions | undefined;
    fn = args[2];
    if (rawOptions?.path !== undefined && rawOptions.path !== path) {
      throw new HttpDefinitionError(
        `Route path "${path}" conflicts with options.path "${rawOptions.path}".`,
      );
    }
  } else {
    throw new HttpDefinitionError(
      `${label}() expects between 1 and 3 arguments, received ${args.length}.`,
    );
  }

  if (!isFunc(fn)) {
    throw new HttpDefinitionError(`${label}() requires a route handler function.`);
  }

  let explicitName: string | undefined;
  if (rawOptions?.name !== undefined) {
    if (!isString(rawOptions.name) || rawOptions.name.trim() === "") {
      throw new HttpDefinitionError(`${label}() option "name" must be a non-empty string.`);
    }
    if (rawOptions.name.trim() === "constructor") {
      throw new HttpDefinitionError(`${label}() option "name" cannot be "constructor".`);
    }
    explicitName = rawOptions.name.trim();
  }
  if (rawOptions?.middleware !== undefined && !isArray(rawOptions.middleware)) {
    throw new HttpDefinitionError(`${label}() option "middleware" must be an array.`);
  }

  const metadata = assertMetadataEntries(rawOptions?.metadata, `${label}()`);
  const decorators = assertDecoratorList<RouteMethodDecorator>(
    rawOptions?.decorators,
    `${label}()`,
  );
  const schemas = extractRouteSchemas(rawOptions);

  return {
    method,
    path,
    sse,
    explicitName,
    schemas,
    middleware: rawOptions?.middleware ?? EMPTY_MW,
    metadata,
    decorators,
    fn: fn as (input?: unknown) => unknown,
  };
}

export function createRouteBuilder(
  onRoute: (record: RecordedFunctionalRoute) => void,
): ControllerRouteBuilder {
  const mkVerb =
    (method: HttpMethod, sse: boolean, label: string) =>
    (...args: unknown[]): ControllerRouteBuilder => {
      onRoute(parseFunctionalRouteArgs(label, method, sse, args));
      return builder;
    };

  const builder: ControllerRouteBuilder = Object.freeze({
    get: mkVerb("GET", false, "r.get"),
    post: mkVerb("POST", false, "r.post"),
    put: mkVerb("PUT", false, "r.put"),
    patch: mkVerb("PATCH", false, "r.patch"),
    delete: mkVerb("DELETE", false, "r.delete"),
    head: mkVerb("HEAD", false, "r.head"),
    options: mkVerb("OPTIONS", false, "r.options"),
    sse: mkVerb("GET", true, "r.sse") as SseRouteMethod,
    route: ((rawMethod: unknown, ...rest: unknown[]): ControllerRouteBuilder => {
      if (!isString(rawMethod)) {
        throw new HttpDefinitionError("r.route(method, ...) requires a valid HTTP method string.");
      }
      const upper = rawMethod.trim().toUpperCase();
      if (!VALID_METHODS.has(upper)) {
        throw new HttpDefinitionError(`Invalid HTTP method "${rawMethod}" in r.route().`);
      }
      onRoute(parseFunctionalRouteArgs("r.route", upper as HttpMethod, false, rest));
      return builder;
    }) as ExplicitVerbMethod,
  });

  return builder;
}
