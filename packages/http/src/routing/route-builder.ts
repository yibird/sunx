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
import type { RouteContext } from "./types.ts";

const VALID_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ROUTE_EXTRA_KEYS = new Set(["name", "middleware", "metadata", "decorators"]);

export type MetadataEntry<T = any> = readonly [key: MetadataKey<T>, value: T];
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

export type DefineControllerOptions<D extends readonly ProviderDependency[] = readonly []> =
  | (DefineControllerBaseOptions<D> & { readonly path?: string; readonly prefix?: never })
  | (DefineControllerBaseOptions<D> & { readonly prefix?: string; readonly path?: never });

export interface FunctionalRouteOptions<Path extends string = string> extends RouteSchemas<Path> {
  readonly name?: string;
  readonly middleware?: readonly MiddlewareInput[];
  readonly metadata?: readonly MetadataEntry[];
  readonly decorators?: readonly RouteMethodDecorator[];
}

export interface RouteVerbMethod {
  (
    handler: (ctx: RouteContext<{}, "/">) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const S extends FunctionalRouteOptions & { readonly path: string }>(
    options: S,
    handler: (ctx: RouteContext<S, S["path"]>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string>(
    path: Path,
    handler: (ctx: RouteContext<{}, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string, const S extends FunctionalRouteOptions>(
    path: Path,
    options: S,
    handler: (ctx: RouteContext<S, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
}

export interface SseRouteMethod {
  (handler: (ctx: RouteContext<{}, "/">) => SseResult | Promise<SseResult>): ControllerRouteBuilder;
  <const S extends FunctionalRouteOptions & { readonly path: string }>(
    options: S,
    handler: (ctx: RouteContext<S, S["path"]>) => SseResult | Promise<SseResult>,
  ): ControllerRouteBuilder;
  <const Path extends string>(
    path: Path,
    handler: (ctx: RouteContext<{}, Path>) => SseResult | Promise<SseResult>,
  ): ControllerRouteBuilder;
  <const Path extends string, const S extends FunctionalRouteOptions>(
    path: Path,
    options: S,
    handler: (ctx: RouteContext<S, Path>) => SseResult | Promise<SseResult>,
  ): ControllerRouteBuilder;
}

export interface ExplicitVerbMethod {
  (
    method: HttpMethod,
    handler: (ctx: RouteContext<{}, "/">) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const S extends FunctionalRouteOptions & { readonly path: string }>(
    method: HttpMethod,
    options: S,
    handler: (ctx: RouteContext<S, S["path"]>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string>(
    method: HttpMethod,
    path: Path,
    handler: (ctx: RouteContext<{}, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string, const S extends FunctionalRouteOptions>(
    method: HttpMethod,
    path: Path,
    options: S,
    handler: (ctx: RouteContext<S, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
}

export interface ControllerRouteBuilder {
  readonly get: RouteVerbMethod;
  readonly post: RouteVerbMethod;
  readonly put: RouteVerbMethod;
  readonly patch: RouteVerbMethod;
  readonly delete: RouteVerbMethod;
  readonly head: RouteVerbMethod;
  readonly options: RouteVerbMethod;
  readonly sse: SseRouteMethod;
  readonly route: ExplicitVerbMethod;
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
  v !== null && typeof v === "object" && !Array.isArray(v);

export function assertMetadataEntries(entries: unknown, label: string): readonly MetadataEntry[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) {
    throw new HttpDefinitionError(`${label} metadata must be an array of [key, value] entries.`);
  }
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "symbol") {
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
  if (!Array.isArray(list) || !list.every((fn) => typeof fn === "function")) {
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
    if (typeof first === "string") {
      path = first;
    } else if (isPlainObj(first)) {
      if (typeof first["path"] !== "string") {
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
    if (typeof args[0] !== "string") {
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

  if (typeof fn !== "function") {
    throw new HttpDefinitionError(`${label}() requires a route handler function.`);
  }

  let explicitName: string | undefined;
  if (rawOptions?.name !== undefined) {
    if (typeof rawOptions.name !== "string" || rawOptions.name.trim() === "") {
      throw new HttpDefinitionError(`${label}() option "name" must be a non-empty string.`);
    }
    if (rawOptions.name.trim() === "constructor") {
      throw new HttpDefinitionError(`${label}() option "name" cannot be "constructor".`);
    }
    explicitName = rawOptions.name.trim();
  }
  if (rawOptions?.middleware !== undefined && !Array.isArray(rawOptions.middleware)) {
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
    get: mkVerb("GET", false, "r.get") as RouteVerbMethod,
    post: mkVerb("POST", false, "r.post") as RouteVerbMethod,
    put: mkVerb("PUT", false, "r.put") as RouteVerbMethod,
    patch: mkVerb("PATCH", false, "r.patch") as RouteVerbMethod,
    delete: mkVerb("DELETE", false, "r.delete") as RouteVerbMethod,
    head: mkVerb("HEAD", false, "r.head") as RouteVerbMethod,
    options: mkVerb("OPTIONS", false, "r.options") as RouteVerbMethod,
    sse: mkVerb("GET", true, "r.sse") as SseRouteMethod,
    route: ((rawMethod: unknown, ...rest: unknown[]): ControllerRouteBuilder => {
      if (typeof rawMethod !== "string") {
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
