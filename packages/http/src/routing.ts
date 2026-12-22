// @sunxjs/transform-ignore
import type {
  InjectionToken,
  OptionalDependency,
  ProviderDependency,
  ResolvedDependencies,
} from "@sunxjs/core";
import { HttpDefinitionError, HttpError } from "./errors.ts";
import type { MiddlewareInput } from "./module.ts";
import { SseStream, type SseEvent } from "./realtime.ts";
import type { HttpContext, HttpMethod, HttpMiddleware, MetadataKey } from "./types.ts";
import type { ReadonlyMetadataMap, RouteInfo, RouteResult } from "./types.ts";
import { assertRouteSchemas, inputJsonSchemaReport } from "./validation.ts";
import type {
  RouteSchemas,
  SchemaAdapter,
  StandardSchemaV1,
  SyncResponseSerializer,
} from "./validation.ts";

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
export type Input<S extends RouteSchemas = {}, Path extends string = string> = Omit<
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
/** 无 Schema 时按路径模板推导的纯路由上下文类型。 */
export type RouteContext<Path extends string = "/"> = Input<{}, Path>;
export type HttpHandler<S extends RouteSchemas = {}, Path extends string = string> = (
  input: Input<S, Path>,
) => RouteResult | Promise<RouteResult>;
export const defineRouteSchemas = <const S extends RouteSchemas>(schemas: S): S => schemas;

export type CompiledExcludeRule =
  | { readonly kind: "handler"; readonly handler: string }
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "route"; readonly method: HttpMethod; readonly path: string };
export interface ControllerMetadata {
  readonly prefix: string;
  readonly excludes: readonly CompiledExcludeRule[];
}
export interface RouteMetadata {
  readonly method: HttpMethod;
  readonly path: string;
  readonly schemas: RouteSchemas | undefined;
  readonly sse: boolean;
  readonly handlerName: string;
}
export type GatewayHandlerKind = "open" | "message" | "close" | "ping" | "pong" | "upgrade";
export interface GatewayMetadata {
  readonly path: string;
}

const controllers = new WeakMap<Function, ControllerMetadata>();
const routes = new WeakMap<Function, RouteMetadata>();
const gateways = new WeakMap<Function, GatewayMetadata>();
const gatewayHandlers = new WeakMap<Function, GatewayHandlerKind>();
const classMetadata = new WeakMap<Function, Map<MetadataKey, unknown>>();
const methodMetadata = new WeakMap<Function, Map<MetadataKey, unknown>>();
const classMiddleware = new WeakMap<Function, MiddlewareInput[]>();
const methodMiddleware = new WeakMap<Function, MiddlewareInput[]>();
const routeValidators = new WeakMap<
  MetadataKey,
  (r: RouteInfo, mw: readonly HttpMiddleware[]) => void
>();
const EMPTY_MW: readonly MiddlewareInput[] = Object.freeze([]);
const EMPTY_EX: readonly CompiledExcludeRule[] = Object.freeze([]);
const EMPTY_META = new Map<MetadataKey, unknown>();

export function createMetadataKey<T = unknown>(
  description = "sunx.http.metadata",
  validate?: (route: RouteInfo, middleware: readonly HttpMiddleware[]) => void,
): MetadataKey<T> {
  const key = Symbol(description) as MetadataKey<T>;
  if (validate) routeValidators.set(key, validate);
  return key;
}
export function validateRouteMiddleware(
  route: RouteInfo,
  middleware: readonly HttpMiddleware[],
): void {
  for (const key of route.metadata.keys()) routeValidators.get(key)?.(route, middleware);
}
const DESCRIBE_CONTROLLER_METADATA = Symbol.for("sunx:http:describe-controller");

function describeMarkedController(this: Function, moduleName?: string): readonly RouteInfo[] {
  return Object.freeze(
    discoverController(Object.create(this.prototype) as object, {
      controllerName: this.name || "<anonymous>",
      moduleName: moduleName ?? "<anonymous>",
    }).map((r) => r.info),
  );
}

export function markController(
  target: Function,
  prefix: string,
  excludes: readonly CompiledExcludeRule[] = EMPTY_EX,
): void {
  controllers.set(target, {
    prefix: normalizePrefix(prefix),
    excludes: excludes.length === 0 ? EMPTY_EX : Object.freeze([...excludes]),
  });
  Object.defineProperty(target, DESCRIBE_CONTROLLER_METADATA, {
    value: describeMarkedController,
    enumerable: false,
    configurable: true,
    writable: false,
  });
}
export function markRoute(target: Function, route: RouteMetadata): void {
  if (routes.has(target)) {
    throw new HttpDefinitionError(
      `Handler "${target.name || route.handlerName}" declares more than one HTTP route.`,
    );
  }
  routes.set(target, route);
}
export const markGateway = (target: Function, path: string): void => {
  gateways.set(target, { path: normalizePrefix(path) });
};
export function markGatewayHandler(target: Function, kind: GatewayHandlerKind): void {
  if (gatewayHandlers.has(target)) {
    throw new HttpDefinitionError(`Handler "${target.name}" declares more than one gateway event.`);
  }
  gatewayHandlers.set(target, kind);
}
export const getControllerMetadata = (t: Function) => controllers.get(t);
export const getGatewayMetadata = (t: Function) => gateways.get(t);
export const getGatewayHandlerMetadata = (t: Function) => gatewayHandlers.get(t);

function unshiftMw(
  store: WeakMap<Function, MiddlewareInput[]>,
  target: Function,
  list: readonly MiddlewareInput[],
): void {
  if (!list.length) return;
  let existing = store.get(target);
  if (!existing) store.set(target, (existing = []));
  existing.unshift(...list);
}

export function Middleware(...middlewares: readonly MiddlewareInput[]) {
  return <T>(target: T, ctx: ClassDecoratorContext | ClassMethodDecoratorContext): T => {
    if (ctx.kind === "class")
      unshiftMw(classMiddleware, target as unknown as Function, middlewares);
    else if (ctx.kind === "method")
      unshiftMw(methodMiddleware, target as unknown as Function, middlewares);
    else
      throw new HttpDefinitionError(
        "@Middleware can only decorate a controller class or route method.",
      );
    return target;
  };
}
export function SetMetadata<T>(key: MetadataKey<T>, value: T) {
  return <Target>(
    target: Target,
    ctx: ClassDecoratorContext | ClassMethodDecoratorContext,
  ): Target => {
    const store =
      ctx.kind === "class" ? classMetadata : ctx.kind === "method" ? methodMetadata : undefined;
    if (!store)
      throw new HttpDefinitionError(
        "@SetMetadata can only decorate a controller class or route method.",
      );
    let map = store.get(target as unknown as Function);
    if (!map) store.set(target as unknown as Function, (map = new Map()));
    map.set(key, value);
    return target;
  };
}

export function normalizePrefix(prefix: string): string {
  if (!prefix || prefix === "/") return "/";
  const s = (prefix.startsWith("/") ? prefix : `/${prefix}`).replace(/\/{2,}/g, "/");
  return s.length > 1 ? s.replace(/\/+$/, "") : "/";
}
export function joinRoutePath(prefix: string, path: string): string {
  const norm = normalizePrefix(prefix);
  const left = norm === "/" ? "" : norm;
  const right = !path || path === "/" ? "" : path.startsWith("/") ? path : `/${path}`;
  const s = (`${left}${right}` || "/").replace(/\/{2,}/g, "/");
  return s.length > 1 ? s.replace(/\/+$/, "") : "/";
}

const VALID_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
export type ControllerExcludeRule =
  string | { readonly method?: HttpMethod; readonly path: string };
interface ControllerBaseOptions {
  readonly middleware?: readonly MiddlewareInput[];
  readonly excludes?: readonly ControllerExcludeRule[];
}
export type ControllerOptions =
  | (ControllerBaseOptions & { readonly prefix?: string; readonly path?: never })
  | (ControllerBaseOptions & { readonly path?: string; readonly prefix?: never });
type ControllerDecorator = <T extends abstract new (...args: never[]) => object>(
  t: T,
  _c?: ClassDecoratorContext,
) => T;

const checkMethod = (raw: string, ctx: string): HttpMethod => {
  const u = raw.trim().toUpperCase();
  if (!VALID_METHODS.has(u))
    throw new HttpDefinitionError(
      `Invalid HTTP method "${raw}" in controller excludes rule${ctx}.`,
    );
  return u as HttpMethod;
};
const assertMwArray = (mw: unknown) => {
  if (mw !== undefined && !Array.isArray(mw))
    throw new HttpDefinitionError("Controller middleware must be an array.");
};

function compileExcludes(
  excludes: readonly ControllerExcludeRule[] | undefined,
): readonly CompiledExcludeRule[] {
  if (excludes === undefined) return [];
  if (!Array.isArray(excludes))
    throw new HttpDefinitionError("Controller excludes must be an array.");
  return excludes.map((rule): CompiledExcludeRule => {
    if (typeof rule === "string") {
      const t = rule.trim();
      if (!t)
        throw new HttpDefinitionError(
          "Controller excludes rule must be a non-empty string or { method?, path } object.",
        );
      const m = /^([A-Za-z]+)\s+(\S.*)$/.exec(t);
      if (m)
        return {
          kind: "route",
          method: checkMethod(m[1]!, ` "${rule}"`),
          path: normalizePrefix(m[2]!.trim()),
        };
      return t.startsWith("/")
        ? { kind: "path", path: normalizePrefix(t) }
        : { kind: "handler", handler: t };
    }
    if (rule && typeof rule === "object" && !Array.isArray(rule)) {
      if (typeof rule.path !== "string" || !rule.path.trim()) {
        throw new HttpDefinitionError(
          "Controller excludes object rule requires a non-empty string path.",
        );
      }
      const path = normalizePrefix(rule.path.trim());
      if (rule.method === undefined) return { kind: "path", path };
      if (typeof rule.method !== "string") {
        throw new HttpDefinitionError(
          "Controller excludes object rule method must be a valid HTTP method string.",
        );
      }
      return { kind: "route", method: checkMethod(rule.method, ""), path };
    }
    throw new HttpDefinitionError(
      "Controller excludes rule must be a non-empty string or { method?, path } object.",
    );
  });
}

export function Controller(prefix?: string): ControllerDecorator;
export function Controller(options: ControllerOptions): ControllerDecorator;
export function Controller(
  prefix: string,
  options: Omit<ControllerOptions, "prefix" | "path">,
): ControllerDecorator;
export function Controller(
  prefixOrOptions: string | ControllerOptions = "",
  extra?: Omit<ControllerOptions, "prefix" | "path">,
): ControllerDecorator {
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  let prefix: string;
  let opts: ControllerBaseOptions | undefined;
  if (typeof prefixOrOptions === "string") {
    prefix = prefixOrOptions;
    if (extra !== undefined) {
      if (!isObj(extra))
        throw new HttpDefinitionError("@Controller() options must be a plain object.");
      if ("prefix" in extra || "path" in extra) {
        throw new HttpDefinitionError(
          "@Controller(prefix, options) cannot specify prefix or path in options.",
        );
      }
      opts = extra;
    }
  } else {
    if (!isObj(prefixOrOptions))
      throw new HttpDefinitionError("@Controller() options must be a plain object.");
    if (extra !== undefined)
      throw new HttpDefinitionError("@Controller(options) does not accept a second argument.");
    if (prefixOrOptions.prefix !== undefined && prefixOrOptions.path !== undefined) {
      throw new HttpDefinitionError(
        '@Controller() options cannot specify both "prefix" and "path".',
      );
    }
    const raw = prefixOrOptions.prefix ?? prefixOrOptions.path ?? "";
    if (typeof raw !== "string")
      throw new HttpDefinitionError("@Controller() prefix/path must be a string.");
    prefix = raw;
    opts = prefixOrOptions;
  }
  assertMwArray(opts?.middleware);
  const excludes = compileExcludes(opts?.excludes);
  const mw = opts?.middleware;
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    markController(target, prefix, excludes);
    if (mw?.length) unshiftMw(classMiddleware, target, mw);
    return target;
  };
}

function registerRoute<H>(
  method: HttpMethod,
  path: string,
  schemas: RouteSchemas | undefined,
  sse: boolean,
  value: H,
  ctx: ClassMethodDecoratorContext,
): H {
  if (typeof ctx.name !== "string") {
    throw new HttpDefinitionError(
      `${sse ? "SSE" : "HTTP route"} handlers must use a string method name.`,
    );
  }
  assertRouteSchemas(schemas);
  if (schemas?.path !== undefined && schemas.path !== path) {
    throw new HttpDefinitionError(
      `Route path "${path}" conflicts with schemas.path "${schemas.path}".`,
    );
  }
  markRoute(value as unknown as Function, { method, path, schemas, sse, handlerName: ctx.name });
  return value;
}

function resolveDecoratorArgs(
  label: string,
  pathOrSchemas: string | RouteSchemas = "/",
  maybeSchemas?: RouteSchemas,
): { readonly path: string; readonly schemas: RouteSchemas | undefined } {
  if (typeof pathOrSchemas === "string") {
    return { path: pathOrSchemas, schemas: maybeSchemas };
  }
  if (pathOrSchemas && typeof pathOrSchemas === "object" && !Array.isArray(pathOrSchemas)) {
    if (maybeSchemas !== undefined) {
      throw new HttpDefinitionError(`${label}(schemas) does not accept a second argument.`);
    }
    if (typeof pathOrSchemas.path !== "string") {
      throw new HttpDefinitionError(
        `Single-argument ${label}(schemas) requires a string "path" property.`,
      );
    }
    return { path: pathOrSchemas.path, schemas: pathOrSchemas };
  }
  throw new HttpDefinitionError(
    `${label}() expects a path string or a route schemas object with a "path" property.`,
  );
}

interface VerbDecorator {
  <const S extends RouteSchemas & { readonly path: string }>(
    schemas: S,
  ): <H extends (input: Input<S, S["path"]>) => unknown>(
    value: H,
    ctx: ClassMethodDecoratorContext,
  ) => H;
  <const Path extends string = "/", const S extends RouteSchemas = {}>(
    path?: Path,
    schemas?: S,
  ): <H extends (input: Input<S, Path>) => unknown>(
    value: H,
    ctx: ClassMethodDecoratorContext,
  ) => H;
}

const verb = (method: HttpMethod): VerbDecorator => {
  const label = `@${method[0]}${method.slice(1).toLowerCase()}`;
  return ((pathOrSchemas: string | RouteSchemas = "/", maybeSchemas?: RouteSchemas) => {
    const { path, schemas } = resolveDecoratorArgs(label, pathOrSchemas, maybeSchemas);
    return <H>(value: H, ctx: ClassMethodDecoratorContext): H =>
      registerRoute(method, path, schemas, false, value, ctx);
  }) as VerbDecorator;
};

export const Get = verb("GET");
export const Post = verb("POST");
export const Put = verb("PUT");
export const Patch = verb("PATCH");
export const Delete = verb("DELETE");
export const Head = verb("HEAD");
export const Options = verb("OPTIONS");

type SseResult = SseStream | AsyncIterable<SseEvent> | Response;
export function Sse<const S extends RouteSchemas & { readonly path: string }>(
  schemas: S,
): <H extends (input: Input<S, S["path"]>) => SseResult | Promise<SseResult>>(
  value: H,
  ctx: ClassMethodDecoratorContext,
) => H;
export function Sse<const Path extends string = "/", const S extends RouteSchemas = {}>(
  path?: Path,
  schemas?: S,
): <H extends (input: Input<S, Path>) => SseResult | Promise<SseResult>>(
  value: H,
  ctx: ClassMethodDecoratorContext,
) => H;
export function Sse(pathOrSchemas: string | RouteSchemas = "/", maybeSchemas?: RouteSchemas) {
  const { path, schemas } = resolveDecoratorArgs("@Sse", pathOrSchemas, maybeSchemas);
  return <H extends (input: Input<any, string>) => SseResult | Promise<SseResult>>(
    value: H,
    ctx: ClassMethodDecoratorContext,
  ): H => registerRoute("GET", path, schemas, true, value, ctx);
}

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
  /** 可选控制器名称（用于日志、诊断、`RouteInfo.controller` 与 OpenAPI 默认标签推导）。 */
  readonly name?: string;
  /** 依赖注入列表（支持普通 Token 与 `{ token, optional: true }`），按顺序推导回调参数类型。 */
  readonly inject?: D;
  /** 控制器级局部中间件。 */
  readonly middleware?: readonly MiddlewareInput[];
  /** 端点排除规则（支持处理器名、相对子路径、`"METHOD /path"` 或 `{ method?, path }`）。 */
  readonly excludes?: readonly ControllerExcludeRule[];
  /** 控制器级路由元数据键值对列表。 */
  readonly metadata?: readonly MetadataEntry[];
  /** 复用的类级装饰器（如 `Public()`、`ApiDoc(...)`、`SetMetadata(...)` 等）。 */
  readonly decorators?: readonly ControllerClassDecorator[];
}

export type DefineControllerOptions<D extends readonly ProviderDependency[] = readonly []> =
  | (DefineControllerBaseOptions<D> & { readonly path?: string; readonly prefix?: never })
  | (DefineControllerBaseOptions<D> & { readonly prefix?: string; readonly path?: never });

export interface FunctionalRouteOptions<Path extends string = string> extends RouteSchemas<Path> {
  /** 可选显式处理器名称（用于 `RouteInfo.handler`、`excludes` 与 OpenAPI `operationId`）。 */
  readonly name?: string;
  /** 单路由级局部中间件。 */
  readonly middleware?: readonly MiddlewareInput[];
  /** 单路由级元数据键值对列表。 */
  readonly metadata?: readonly MetadataEntry[];
  /** 复用的方法级装饰器（如 `Public()`、`Roles(...)`、`ApiDoc(...)`、`RateLimit(...)` 等）。 */
  readonly decorators?: readonly RouteMethodDecorator[];
}

export interface RouteVerbMethod {
  (handler: (input: Input<{}, "/">) => RouteResult | Promise<RouteResult>): ControllerRouteBuilder;
  <const S extends FunctionalRouteOptions & { readonly path: string }>(
    options: S,
    handler: (input: Input<S, S["path"]>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string>(
    path: Path,
    handler: (input: Input<{}, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string, const S extends FunctionalRouteOptions>(
    path: Path,
    options: S,
    handler: (input: Input<S, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
}

export interface SseRouteMethod {
  (handler: (input: Input<{}, "/">) => SseResult | Promise<SseResult>): ControllerRouteBuilder;
  <const S extends FunctionalRouteOptions & { readonly path: string }>(
    options: S,
    handler: (input: Input<S, S["path"]>) => SseResult | Promise<SseResult>,
  ): ControllerRouteBuilder;
  <const Path extends string>(
    path: Path,
    handler: (input: Input<{}, Path>) => SseResult | Promise<SseResult>,
  ): ControllerRouteBuilder;
  <const Path extends string, const S extends FunctionalRouteOptions>(
    path: Path,
    options: S,
    handler: (input: Input<S, Path>) => SseResult | Promise<SseResult>,
  ): ControllerRouteBuilder;
}

export interface ExplicitVerbMethod {
  (
    method: HttpMethod,
    handler: (input: Input<{}, "/">) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const S extends FunctionalRouteOptions & { readonly path: string }>(
    method: HttpMethod,
    options: S,
    handler: (input: Input<S, S["path"]>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string>(
    method: HttpMethod,
    path: Path,
    handler: (input: Input<{}, Path>) => RouteResult | Promise<RouteResult>,
  ): ControllerRouteBuilder;
  <const Path extends string, const S extends FunctionalRouteOptions>(
    method: HttpMethod,
    path: Path,
    options: S,
    handler: (input: Input<S, Path>) => RouteResult | Promise<RouteResult>,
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

export type DefinedController = new (...args: never[]) => object;

const ZERO_ARG_CLASS_METADATA = Symbol.for("sunx:zero-arg-class");
const INSTANCE_HANDLERS = Symbol("sunx.http.functionalHandlers");
const DEFINE_CONTROLLER_KEYS = new Set([
  "name",
  "path",
  "prefix",
  "inject",
  "middleware",
  "excludes",
  "metadata",
  "decorators",
]);
const ROUTE_EXTRA_KEYS = new Set(["name", "middleware", "metadata", "decorators"]);

const isPlainObj = (v: unknown): v is Readonly<Record<string, unknown>> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const isValidToken = (v: unknown): v is InjectionToken =>
  typeof v === "function" || (typeof v === "string" && v.length > 0) || typeof v === "symbol";

const isValidDependency = (v: unknown): v is ProviderDependency => {
  if (isValidToken(v)) return true;
  if (!isPlainObj(v)) return false;
  const opt = v as unknown as Partial<OptionalDependency>;
  return opt.optional === true && isValidToken(opt.token);
};

function assertMetadataEntries(entries: unknown, label: string): readonly MetadataEntry[] {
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

function assertDecoratorList<T extends Function>(list: unknown, label: string): readonly T[] {
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every((fn) => typeof fn === "function")) {
    throw new HttpDefinitionError(`${label} decorators must be an array of decorator functions.`);
  }
  return list as readonly T[];
}

function deriveControllerName(prefix: string): string {
  const words = normalizePrefix(prefix)
    .split("/")
    .filter((seg) => seg.length > 0 && !seg.startsWith(":") && seg !== "*")
    .flatMap((seg) => seg.split(/[^A-Za-z0-9]+/))
    .filter((part) => part.length > 0)
    .map((part) => part[0]!.toUpperCase() + part.slice(1));
  if (words.length === 0) return "FunctionalController";
  const base = words.join("");
  return base.endsWith("Controller") ? base : `${base}Controller`;
}

function deriveRouteBaseName(method: HttpMethod, path: string, sse: boolean): string {
  const verbPrefix = sse ? "sse" : method.toLowerCase();
  const segments = normalizePrefix(path)
    .split("/")
    .filter((seg) => seg.length > 0);
  if (segments.length === 0) return verbPrefix;
  const parts = segments.map((seg) => {
    if (seg === "*") return "Wildcard";
    if (seg.startsWith(":")) {
      const param = seg
        .slice(1)
        .split(/[^A-Za-z0-9]+/)
        .filter((p) => p.length > 0)
        .map((p) => p[0]!.toUpperCase() + p.slice(1))
        .join("");
      return `By${param || "Param"}`;
    }
    return seg
      .split(/[^A-Za-z0-9]+/)
      .filter((p) => p.length > 0)
      .map((p) => p[0]!.toUpperCase() + p.slice(1))
      .join("");
  });
  return `${verbPrefix}${parts.join("")}`;
}

function createDryRunProxy(): unknown {
  const emptyIter = function* () {};
  const toPrim = () => "";
  const toNum = () => 0;
  const proxy: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive || prop === "toString") return toPrim;
      if (prop === "valueOf") return toNum;
      if (prop === Symbol.iterator) return emptyIter;
      if (prop === "then") return undefined;
      return proxy;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy as object;
    },
  });
  return proxy;
}

interface RecordedFunctionalRoute {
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

function createRouteBuilder(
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

/**
 * 函数式定义 HTTP 控制器，返回值可直接放入模块 `providers`、`HttpModuleOptions.controllers` 与 `OpenApiModule`。
 *
 * ```ts
 * // 1. 无依赖简写
 * export const HealthController = defineController("/health", (r) => {
 *   r.get("/", () => ({ ok: true }));
 * });
 *
 * // 2. 带依赖注入与 Schema 校验
 * export const CatsController = defineController(
 *   { path: "/cats", inject: [CatsService, LOGGER] },
 *   (r, catsService, logger) => {
 *     r.get("/", () => catsService.findAll());
 *     r.get("/:id", (ctx) => catsService.findOne(ctx.params.id));
 *   },
 * );
 * ```
 */
export function defineController(setup: (r: ControllerRouteBuilder) => void): DefinedController;
export function defineController(
  prefix: string,
  setup: (r: ControllerRouteBuilder) => void,
): DefinedController;
export function defineController<const D extends readonly ProviderDependency[] = readonly []>(
  options: DefineControllerOptions<D>,
  setup: (r: ControllerRouteBuilder, ...dependencies: ResolvedDependencies<D>) => void,
): DefinedController;
export function defineController(
  first:
    | string
    | DefineControllerOptions<readonly ProviderDependency[]>
    | ((r: ControllerRouteBuilder) => void),
  maybeSetup?: (r: ControllerRouteBuilder, ...deps: any[]) => void,
): DefinedController {
  let prefix = "/";
  let explicitControllerName: string | undefined;
  let injectDeps: readonly ProviderDependency[] = [];
  let ctrlMw: readonly MiddlewareInput[] | undefined;
  let excludes: readonly CompiledExcludeRule[] = EMPTY_EX;
  let ctrlMeta: readonly MetadataEntry[] = [];
  let ctrlDecorators: readonly ControllerClassDecorator[] = [];
  let setup: ((r: ControllerRouteBuilder, ...deps: unknown[]) => unknown) | undefined;

  if (typeof first === "function") {
    if (maybeSetup !== undefined) {
      throw new HttpDefinitionError("defineController(setup) does not accept a second argument.");
    }
    setup = first as (r: ControllerRouteBuilder, ...deps: unknown[]) => unknown;
  } else if (typeof first === "string") {
    prefix = first;
    setup = maybeSetup;
  } else if (isPlainObj(first)) {
    for (const key of Object.keys(first)) {
      if (!DEFINE_CONTROLLER_KEYS.has(key)) {
        throw new HttpDefinitionError(`defineController() received unknown option "${key}".`);
      }
    }
    if (first.prefix !== undefined && first.path !== undefined) {
      throw new HttpDefinitionError(
        'defineController() options cannot specify both "prefix" and "path".',
      );
    }
    const rawPrefix = first.path ?? first.prefix ?? "/";
    if (typeof rawPrefix !== "string") {
      throw new HttpDefinitionError("defineController() prefix/path must be a string.");
    }
    prefix = rawPrefix;

    if (first.name !== undefined) {
      if (typeof first.name !== "string" || first.name.trim() === "") {
        throw new HttpDefinitionError("defineController() name must be a non-empty string.");
      }
      explicitControllerName = first.name.trim();
    }

    if (first.inject !== undefined) {
      if (!Array.isArray(first.inject)) {
        throw new HttpDefinitionError("defineController() inject must be an array.");
      }
      for (let i = 0; i < first.inject.length; i++) {
        if (!Object.hasOwn(first.inject, i) || !isValidDependency(first.inject[i])) {
          throw new HttpDefinitionError(
            `defineController() inject[${i}] must be a valid InjectionToken or { token, optional: true }.`,
          );
        }
      }
      injectDeps = Object.freeze([...first.inject]);
    }

    const opts = first as DefineControllerOptions<readonly ProviderDependency[]>;
    assertMwArray(opts.middleware);
    ctrlMw = opts.middleware;
    excludes = compileExcludes(opts.excludes);
    ctrlMeta = assertMetadataEntries(opts.metadata, "defineController()");
    ctrlDecorators = assertDecoratorList<ControllerClassDecorator>(
      opts.decorators,
      "defineController()",
    );
    setup = maybeSetup;
  } else {
    throw new HttpDefinitionError(
      "defineController() expects (setup), (prefix, setup), or (options, setup).",
    );
  }

  if (typeof setup !== "function") {
    throw new HttpDefinitionError(
      'defineController() requires a route builder callback, e.g. defineController("/items", (r) => { r.get("/", () => ...); }). For class controllers, use @Controller().',
    );
  }

  const controllerName = explicitControllerName ?? deriveControllerName(prefix);
  const staticRecords: RecordedFunctionalRoute[] = [];
  const staticBuilder = createRouteBuilder((record) => {
    staticRecords.push(record);
  });
  const placeholders = injectDeps.length === 0 ? [] : injectDeps.map(() => createDryRunProxy());
  const setupResult = setup(staticBuilder, ...placeholders);
  if (
    setupResult !== null &&
    (typeof setupResult === "object" || typeof setupResult === "function") &&
    typeof (setupResult as { then?: unknown }).then === "function"
  ) {
    throw new HttpDefinitionError(
      "defineController() setup callback must be synchronous; put async logic inside route handlers.",
    );
  }
  if (staticRecords.length === 0) {
    throw new HttpDefinitionError(`Controller "${controllerName}" declares no routes.`);
  }

  const runSetup = setup;
  const expectedCount = staticRecords.length;

  let GeneratedController: DefinedController;
  if (injectDeps.length === 0) {
    class ZeroDepFunctionalController {}
    Object.defineProperty(ZeroDepFunctionalController, ZERO_ARG_CLASS_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
    });
    GeneratedController = ZeroDepFunctionalController;
  } else {
    class InjectedFunctionalController {
      static readonly inject = injectDeps;
      readonly [INSTANCE_HANDLERS]: ReadonlyArray<(input?: unknown) => unknown>;

      constructor(...deps: unknown[]) {
        const handlers: Array<(input?: unknown) => unknown> = [];
        const runtimeBuilder = createRouteBuilder((record) => {
          handlers.push(record.fn);
        });
        runSetup(runtimeBuilder, ...deps);
        if (handlers.length !== expectedCount) {
          throw new HttpDefinitionError(
            `Controller "${controllerName}" registered ${handlers.length} route(s) at instantiation, expected ${expectedCount}. Route declarations inside defineController() must be deterministic.`,
          );
        }
        this[INSTANCE_HANDLERS] = handlers;
      }
    }
    GeneratedController = InjectedFunctionalController as unknown as DefinedController;
  }

  Object.defineProperty(GeneratedController, "name", {
    value: controllerName,
    configurable: true,
  });

  markController(GeneratedController, prefix, excludes);

  // 先按装饰器自下而上语义执行类级 decorators，再写入显式 metadata / middleware（显式配置优先）
  if (ctrlDecorators.length > 0) {
    const classCtx = {
      kind: "class",
      name: controllerName,
      addInitializer: () => {},
    } as unknown as ClassDecoratorContext;
    for (let i = ctrlDecorators.length - 1; i >= 0; i--) {
      ctrlDecorators[i]!(GeneratedController, classCtx);
    }
  }
  if (ctrlMeta.length > 0) {
    let map = classMetadata.get(GeneratedController);
    if (!map) classMetadata.set(GeneratedController, (map = new Map()));
    for (const [k, v] of ctrlMeta) map.set(k, v);
  }
  if (ctrlMw?.length) {
    unshiftMw(classMiddleware, GeneratedController, ctrlMw);
  }

  const usedExplicitNames = new Set<string>();
  const usedMethodNames = new Set<string>(["constructor"]);

  for (let i = 0; i < staticRecords.length; i++) {
    const rec = staticRecords[i]!;
    let handlerName: string;
    if (rec.explicitName !== undefined) {
      if (usedExplicitNames.has(rec.explicitName)) {
        throw new HttpDefinitionError(
          `Duplicate route handler name "${rec.explicitName}" in controller "${controllerName}".`,
        );
      }
      usedExplicitNames.add(rec.explicitName);
      if (usedMethodNames.has(rec.explicitName)) {
        // 若与此前自动推导的方法名撞名，保留显式名作为 handlerName，仅使用内部唯一属性键挂载原型
        let suffix = 2;
        while (usedMethodNames.has(`${rec.explicitName}_${suffix}`)) suffix++;
        const propKey = `${rec.explicitName}_${suffix}`;
        usedMethodNames.add(propKey);
        attachFunctionalMethod(
          GeneratedController,
          propKey,
          rec.explicitName,
          rec,
          i,
          injectDeps.length > 0,
        );
        continue;
      }
      handlerName = rec.explicitName;
    } else {
      const fnName =
        rec.fn.name && rec.fn.name !== "anonymous" && rec.fn.name !== "constructor"
          ? rec.fn.name
          : deriveRouteBaseName(rec.method, rec.path, rec.sse);
      let candidate = fnName;
      let suffix = 2;
      while (usedMethodNames.has(candidate)) {
        candidate = `${fnName}_${suffix}`;
        suffix++;
      }
      handlerName = candidate;
    }

    usedMethodNames.add(handlerName);
    attachFunctionalMethod(
      GeneratedController,
      handlerName,
      handlerName,
      rec,
      i,
      injectDeps.length > 0,
    );
  }

  return GeneratedController;
}

function attachFunctionalMethod(
  ctor: DefinedController,
  propKey: string,
  handlerName: string,
  rec: RecordedFunctionalRoute,
  index: number,
  hasInjectedDeps: boolean,
): void {
  const zeroArg = canElideContext(rec.fn);
  let methodFn: Function;

  if (!hasInjectedDeps) {
    const direct = rec.fn;
    methodFn = zeroArg
      ? function () {
          return direct();
        }
      : function (input: unknown) {
          return direct(input);
        };
  } else {
    methodFn = zeroArg
      ? function (this: { readonly [INSTANCE_HANDLERS]: ReadonlyArray<() => unknown> }) {
          return this[INSTANCE_HANDLERS][index]!();
        }
      : function (
          this: { readonly [INSTANCE_HANDLERS]: ReadonlyArray<(inp: unknown) => unknown> },
          input: unknown,
        ) {
          return this[INSTANCE_HANDLERS][index]!(input);
        };
  }

  Object.defineProperty(methodFn, "name", { value: handlerName, configurable: true });
  if (zeroArg) {
    Object.defineProperty(methodFn, ELIDE_CONTEXT_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
    });
  }

  Object.defineProperty(ctor.prototype, propKey, {
    value: methodFn,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  if (rec.decorators.length > 0) {
    const methodCtx = {
      kind: "method",
      name: handlerName,
      static: false,
      private: false,
      access: {
        has: (obj: object) => propKey in obj,
        get: (obj: Record<string, unknown>) => obj[propKey],
      },
      addInitializer: () => {},
    } as unknown as ClassMethodDecoratorContext;
    for (let d = rec.decorators.length - 1; d >= 0; d--) {
      rec.decorators[d]!(methodFn as (...args: any[]) => unknown, methodCtx);
    }
  }

  if (rec.metadata.length > 0) {
    let map = methodMetadata.get(methodFn);
    if (!map) methodMetadata.set(methodFn, (map = new Map()));
    for (const [k, v] of rec.metadata) map.set(k, v);
  }

  if (rec.middleware.length > 0) {
    unshiftMw(methodMiddleware, methodFn, rec.middleware);
  }

  markRoute(methodFn, {
    method: rec.method,
    path: rec.path,
    schemas: rec.schemas,
    sse: rec.sse,
    handlerName,
  });
}

export interface DiscoveredRoute {
  readonly info: RouteInfo;
  readonly handler: (input: unknown) => unknown | Promise<unknown>;
  readonly zeroArgHandler: (() => unknown | Promise<unknown>) | undefined;
  readonly schemas: RouteSchemas | undefined;
  readonly responseHeaders: Bun.HeadersInit | undefined;
  readonly sse: boolean;
  readonly timeoutMs: number | undefined;
  readonly classMiddleware: readonly MiddlewareInput[];
  readonly methodMiddleware: readonly MiddlewareInput[];
}
export interface DiscoverControllerOptions {
  readonly controllerName: string;
  readonly moduleName: string;
  readonly prefix?: string;
}

/** 可选标记：显式声明无参控制器方法不读取 `HttpContext`（兼容 `bun compile --no-compile-function-source`）。 */
export const ELIDE_CONTEXT_METADATA = Symbol.for("sunx:http:elide-context");

const ZERO_ARG_SIG = /^(?:async\s+)?(?:function(?:\s*\*)?\s*[\w$]*|[\w$]+)?\s*\(\s*\)/;
const ARGUMENTS_RE = /\barguments\b/;
export const canElideContext = (fn: Function): boolean => {
  if (Object.getOwnPropertyDescriptor(fn, ELIDE_CONTEXT_METADATA)?.value === true) return true;
  if (fn.length !== 0) return false;
  const src = String(Function.prototype.toString.call(fn));
  if (src.includes("[native code]")) return false;
  return ZERO_ARG_SIG.test(src) && !ARGUMENTS_RE.test(src);
};

export function discoverController(
  controller: object,
  options: DiscoverControllerOptions,
): readonly DiscoveredRoute[] {
  const type = controller.constructor as Function;
  const meta = controllers.get(type);
  if (!meta) {
    throw new HttpDefinitionError(
      `"${options.controllerName}" is registered as a controller but is not decorated with @Controller or created via defineController().`,
    );
  }
  const chain: Function[] = [];
  for (
    let c: Function | null = type;
    typeof c === "function" && c !== Function.prototype && c !== Object;
  ) {
    chain.push(c);
    const parent = Object.getPrototypeOf(c) as Function | null;
    if (!parent || parent === Function.prototype || parent === Object) break;
    c = parent;
  }
  const classMeta = new Map<MetadataKey, unknown>();
  const classMwList: MiddlewareInput[] = [];
  for (const ctor of chain.reverse()) {
    for (const [k, v] of classMetadata.get(ctor) ?? EMPTY_META) classMeta.set(k, v);
    classMwList.push(...(classMiddleware.get(ctor) ?? EMPTY_MW));
  }
  const classMw = Object.freeze(classMwList);
  const prefix = options.prefix ? joinRoutePath(options.prefix, meta.prefix) : meta.prefix;
  const discovered: DiscoveredRoute[] = [];
  const seen = new Set<string>();
  let declared = 0;

  for (
    let proto: object | null = type.prototype as object;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const prop of Object.getOwnPropertyNames(proto)) {
      if (prop === "constructor" || seen.has(prop)) continue;
      seen.add(prop);
      const method = Object.getOwnPropertyDescriptor(proto, prop)?.value;
      if (typeof method !== "function") continue;
      const r = routes.get(method);
      if (!r) continue;
      declared++;
      const rel = normalizePrefix(r.path);
      if (
        meta.excludes.some((x) =>
          x.kind === "handler"
            ? r.handlerName === x.handler
            : x.kind === "path"
              ? rel === x.path
              : x.method === r.method && rel === x.path,
        )
      ) {
        continue;
      }
      const metadata = new Map<MetadataKey, unknown>(classMeta);
      for (const [k, v] of methodMetadata.get(method) ?? EMPTY_META) metadata.set(k, v);
      assertRouteSchemas(r.schemas);
      const rep = inputJsonSchemaReport(r.schemas);
      const info: RouteInfo = Object.freeze({
        method: r.method,
        path: joinRoutePath(prefix, r.path),
        controller: options.controllerName,
        handler: r.handlerName,
        module: options.moduleName,
        metadata: metadata as ReadonlyMetadataMap,
        sse: r.sse,
        ...(rep.jsonSchemas === undefined ? {} : { jsonSchema: rep.jsonSchemas }),
        ...(rep.missing.length === 0 ? {} : { jsonSchemaMissing: rep.missing }),
        ...(r.schemas?.status === undefined ? {} : { status: r.schemas.status }),
        ...(r.schemas?.limits === undefined ? {} : { limits: r.schemas.limits }),
        ...(r.schemas?.response === undefined ? {} : { response: r.schemas.response }),
      });
      const fn = method as (this: object, input?: unknown) => unknown;
      const bound = fn.bind(controller) as (input: unknown) => unknown;
      discovered.push({
        info,
        handler: bound,
        zeroArgHandler: canElideContext(method) ? (bound as unknown as () => unknown) : undefined,
        schemas: r.schemas,
        responseHeaders: r.schemas?.responseHeaders,
        sse: r.sse,
        timeoutMs: r.schemas?.timeoutMs,
        classMiddleware: classMw,
        methodMiddleware: methodMiddleware.get(method) ?? EMPTY_MW,
      });
    }
  }
  if (declared === 0)
    throw new HttpDefinitionError(`Controller "${options.controllerName}" declares no routes.`);
  return discovered;
}

// ---------------------------------------------------------------------------
// Response Helpers & Result Normalization
// ---------------------------------------------------------------------------

const JSON_CT = "application/json; charset=utf-8";
const TEXT_CT = "text/plain; charset=utf-8";
const HTML_CT = "text/html; charset=utf-8";
const NO_CONTENT_INIT: ResponseInit = Object.freeze({ status: 204 });

export function json(value: unknown, init?: ResponseInit): Response {
  if (init === undefined || (init.headers === undefined && init.statusText === undefined)) {
    const body = JSON.stringify(value);
    if (body === undefined) return Response.json(value, init);
    const status = init?.status;
    const res =
      status === undefined || status === 200 ? new Response(body) : new Response(body, { status });
    res.headers.set("content-type", JSON_CT);
    return res;
  }
  return Response.json(value, init);
}

function styled(value: string, ct: string, init?: ResponseInit): Response {
  if (init === undefined || init.headers === undefined) {
    const res =
      init === undefined
        ? new Response(value)
        : new Response(value, { status: init.status, statusText: init.statusText });
    res.headers.set("content-type", ct);
    return res;
  }
  const headers = new Headers(init.headers as Bun.HeadersInit);
  if (!headers.has("content-type")) headers.set("content-type", ct);
  return new Response(value, { ...init, headers });
}

export const text = (value: string, init?: ResponseInit): Response => styled(value, TEXT_CT, init);
export const html = (value: string, init?: ResponseInit): Response => styled(value, HTML_CT, init);
export const redirect = (url: string, status = 302): Response =>
  new Response(null, { status, headers: { location: url } });
export const noContent = (init?: ResponseInit): Response =>
  init === undefined
    ? new Response(null, NO_CONTENT_INIT)
    : new Response(null, { ...init, status: init.status ?? 204 });

const PREPARED = Symbol("sunx.http.preparedHeaders");
export interface PreparedResponseHeaders {
  readonly [PREPARED]: true;
  readonly raw: Headers;
  readonly json: Headers;
  readonly text: Headers;
}
const isPrepared = (v: unknown): v is PreparedResponseHeaders =>
  typeof v === "object" && v !== null && PREPARED in v;

export function prepareResponseHeaders(
  source: Bun.HeadersInit | undefined,
): PreparedResponseHeaders | undefined {
  if (source === undefined) return undefined;
  const raw = new Headers(source);
  const mk = (ct: string) => {
    if (raw.has("content-type")) return raw;
    const h = new Headers(raw);
    h.set("content-type", ct);
    return h;
  };
  return { [PREPARED]: true, raw, json: mk(JSON_CT), text: mk(TEXT_CT) };
}

function withCt(source: Bun.HeadersInit, ct: string): Headers {
  const h = new Headers(source);
  if (!h.has("content-type")) h.set("content-type", ct);
  return h;
}

export function buildSerializedJsonResponse(
  body: string | undefined,
  status: number,
  prepared: PreparedResponseHeaders | undefined,
  raw?: Bun.HeadersInit,
): Response {
  if (body === undefined) {
    throw new HttpError(500, "Route handler returned a non-JSON-serializable value.", {
      expose: false,
    });
  }
  if (!prepared && raw === undefined) {
    const res = status === 200 ? new Response(body) : new Response(body, { status });
    res.headers.set("content-type", JSON_CT);
    return res;
  }
  return new Response(body, {
    status,
    headers: prepared ? prepared.json : withCt(raw!, JSON_CT),
  });
}

export function normalizeResult(
  result: RouteResult,
  responseHeaders?: Bun.HeadersInit | PreparedResponseHeaders,
  explicitStatus?: number,
  defaultStatus = 200,
  responseSerializer?: SyncResponseSerializer,
): Response {
  if (result instanceof Response) return result;
  const prepared = isPrepared(responseHeaders) ? responseHeaders : undefined;
  const raw = prepared ? undefined : (responseHeaders as Bun.HeadersInit | undefined);
  if (result instanceof SseStream) return result.toResponse(prepared ? prepared.raw : raw);
  const status =
    result === null || result === undefined
      ? (explicitStatus ?? 204)
      : (explicitStatus ?? defaultStatus);
  if (result === null || result === undefined || status === 204 || status === 304) {
    const headers = prepared ? prepared.raw : raw === undefined ? undefined : new Headers(raw);
    return headers === undefined
      ? new Response(null, { status })
      : new Response(null, { status, headers });
  }
  if (responseSerializer !== undefined) {
    const serialized = responseSerializer(result, status);
    if (serialized !== null) {
      return buildSerializedJsonResponse(serialized, status, prepared, raw);
    }
  }
  const isStr = typeof result === "string";
  const body = isStr ? result : JSON.stringify(result);
  if (body === undefined) {
    throw new HttpError(500, "Route handler returned a non-JSON-serializable value.", {
      expose: false,
    });
  }
  const ct = isStr ? TEXT_CT : JSON_CT;
  if (!prepared && raw === undefined) {
    const res = status === 200 ? new Response(body) : new Response(body, { status });
    res.headers.set("content-type", ct);
    return res;
  }
  return new Response(body, {
    status,
    headers: prepared ? (isStr ? prepared.text : prepared.json) : withCt(raw!, ct),
  });
}

// ---------------------------------------------------------------------------
// Per-Method Static Map + Segment Trie Route Matcher
// ---------------------------------------------------------------------------

type Routable = { readonly info: Pick<RouteInfo, "method" | "path"> };
interface ParamBinding {
  readonly index: number;
  readonly name: string;
}
const PROTO_SENSITIVE = new Set(["__proto__", "constructor", "prototype"]);

interface CompiledLeaf<T> {
  readonly route: T;
  readonly p0Idx: number;
  readonly p0Name: string;
  readonly p1Idx: number;
  readonly p1Name: string;
  readonly restParams: readonly ParamBinding[] | undefined;
  readonly tailStart: number;
  readonly nullProto: boolean;
}
interface TrieNode<T> {
  onlyKey: string | undefined;
  onlyChild: TrieNode<T> | undefined;
  onlySegs: number;
  statics: Map<string, TrieNode<T>> | undefined;
  param: TrieNode<T> | undefined;
  wild: TrieNode<T> | undefined;
  leaf: CompiledLeaf<T> | undefined;
  tailLeaf: CompiledLeaf<T> | undefined;
}
export interface RouteMatch<T> {
  readonly route: T;
  readonly params?: Record<string, string>;
}
export interface CompiledRouteMatcher<T> {
  readonly staticByMethod: Record<string, Map<string, RouteMatch<T>>>;
  readonly dynamicByMethod: Record<string, TrieNode<T>>;
}

export const EMPTY_ROUTE_MATCHER: CompiledRouteMatcher<never> = Object.freeze({
  staticByMethod: Object.freeze(Object.create(null)),
  dynamicByMethod: Object.freeze(Object.create(null)),
});

const mkNode = <T>(): TrieNode<T> => ({
  onlyKey: undefined,
  onlyChild: undefined,
  onlySegs: 1,
  statics: undefined,
  param: undefined,
  wild: undefined,
  leaf: undefined,
  tailLeaf: undefined,
});

const CANON_URL = new URL("http://localhost");

/**
 * Canonicalizes a route path identically to WHATWG `URL.pathname`, bypassing C++ `URL` parsing
 * when the path already consists solely of safe non-dot ASCII route characters.
 */
export function canonicalRoutePath(p: string): string {
  const len = p.length;
  if (len > 0 && p.charCodeAt(0) === 47) {
    let fast = true;
    for (let i = 1; i < len; i++) {
      const c = p.charCodeAt(i);
      const ok =
        (c >= 97 && c <= 122) ||
        (c >= 65 && c <= 90) ||
        (c >= 47 && c <= 58) ||
        c === 45 ||
        c === 95 ||
        c === 42 ||
        c === 64;
      if (!ok) {
        fast = false;
        break;
      }
    }
    if (fast) return p;
  }
  CANON_URL.pathname = p;
  return CANON_URL.pathname;
}

function decodeSeg(value: string): string {
  if (value.indexOf("%") === -1) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isPureSingleStatic<T>(node: TrieNode<T>): boolean {
  return (
    node.onlyKey !== undefined &&
    node.statics === undefined &&
    node.param === undefined &&
    node.wild === undefined &&
    node.leaf === undefined &&
    node.tailLeaf === undefined
  );
}

function compressTrie<T>(node: TrieNode<T>): void {
  while (isPureSingleStatic(node) && isPureSingleStatic(node.onlyChild!)) {
    const child = node.onlyChild!;
    node.onlyKey = `${node.onlyKey!}/${child.onlyKey!}`;
    node.onlyChild = child.onlyChild;
    node.onlySegs += child.onlySegs;
  }
  if (node.onlyChild !== undefined) compressTrie(node.onlyChild);
  if (node.statics !== undefined) {
    for (const child of node.statics.values()) compressTrie(child);
  }
  if (node.param !== undefined) compressTrie(node.param);
  if (node.wild !== undefined) compressTrie(node.wild);
}

export function compileRouteMatcher<T extends Routable>(
  routesList: readonly T[],
): CompiledRouteMatcher<T> {
  const staticByMethod = Object.create(null) as Record<string, Map<string, RouteMatch<T>>>;
  const dynamicByMethod = Object.create(null) as Record<string, TrieNode<T>>;
  for (const route of routesList) {
    const { method } = route.info;
    const path = canonicalRoutePath(route.info.path);
    if (!path.includes(":") && !path.includes("*")) {
      (staticByMethod[method] ??= new Map()).set(path, { route });
      continue;
    }
    const segs = path === "/" ? [] : path.slice(1).split("/");
    const tail = segs[segs.length - 1] === "*";
    const limit = tail ? segs.length - 1 : segs.length;
    let node = (dynamicByMethod[method] ??= mkNode<T>());
    let p0Idx = -1;
    let p0Name = "";
    let p1Idx = -1;
    let p1Name = "";
    let restParams: ParamBinding[] | undefined;
    let paramCount = 0;
    let nullProto = tail;
    for (let i = 0; i < limit; i++) {
      const seg = segs[i]!;
      if (seg === "*" || seg.startsWith(":")) {
        const name = seg === "*" ? "*" : seg.slice(1);
        if (PROTO_SENSITIVE.has(name)) nullProto = true;
        if (paramCount === 0) {
          p0Idx = i;
          p0Name = name;
        } else if (paramCount === 1) {
          p1Idx = i;
          p1Name = name;
        } else {
          (restParams ??= []).push({ index: i, name });
        }
        paramCount++;
        node = seg === "*" ? (node.wild ??= mkNode<T>()) : (node.param ??= mkNode<T>());
      } else if (node.statics === undefined && node.onlyKey === undefined) {
        node.onlyKey = seg;
        node = node.onlyChild = mkNode<T>();
      } else if (node.onlyKey === seg) {
        node = node.onlyChild!;
      } else {
        let map = node.statics;
        if (!map) {
          map = new Map([[node.onlyKey!, node.onlyChild!]]);
          node.statics = map;
          node.onlyKey = node.onlyChild = undefined;
        }
        let next = map.get(seg);
        if (!next) map.set(seg, (next = mkNode<T>()));
        node = next;
      }
    }
    const leaf: CompiledLeaf<T> = {
      route,
      p0Idx,
      p0Name,
      p1Idx,
      p1Name,
      restParams,
      tailStart: tail ? limit : -1,
      nullProto,
    };
    if (tail) node.tailLeaf ??= leaf;
    else node.leaf ??= leaf;
  }
  for (const method of Object.keys(dynamicByMethod)) {
    compressTrie(dynamicByMethod[method]!);
  }
  return { staticByMethod, dynamicByMethod };
}

let scratch = new Int32Array(128);

function ensureScratch(pos: number): Int32Array {
  if (pos < scratch.length) return scratch;
  let cap = scratch.length;
  while (cap <= pos) cap <<= 1;
  const grown = new Int32Array(cap);
  grown.set(scratch);
  scratch = grown;
  return grown;
}

function searchTrieLazy<T>(
  node: TrieNode<T>,
  path: string,
  len: number,
  pos: number,
  depth: number,
): CompiledLeaf<T> | undefined {
  if (pos > len) return node.leaf;

  const onlyKey = node.onlyKey;
  if (onlyKey !== undefined && node.param === undefined && node.wild === undefined) {
    const kLen = onlyKey.length;
    const after = pos + kLen;
    if (after <= len && path.startsWith(onlyKey, pos)) {
      if (after === len) {
        const hit = node.onlyChild!.leaf;
        if (hit !== undefined) return hit;
      } else if (path.charCodeAt(after) === 47) {
        const hit = searchTrieLazy(node.onlyChild!, path, len, after + 1, depth + node.onlySegs);
        if (hit !== undefined) return hit;
      }
    }
    if (node.tailLeaf === undefined) return undefined;
    const buf = ensureScratch(depth * 2 + 1);
    buf[depth * 2] = pos;
    return node.tailLeaf;
  }

  const slash = path.indexOf("/", pos);
  const segEnd = slash === -1 ? len : slash;
  const nextPos = slash === -1 ? len + 1 : slash + 1;
  const off = depth * 2;
  const buf = off + 1 < scratch.length ? scratch : ensureScratch(off + 1);
  buf[off] = pos;
  buf[off + 1] = segEnd;

  if (onlyKey !== undefined) {
    if (node.onlySegs === 1) {
      if (segEnd - pos === onlyKey.length && path.startsWith(onlyKey, pos)) {
        const hit = searchTrieLazy(node.onlyChild!, path, len, nextPos, depth + 1);
        if (hit !== undefined) return hit;
      }
    } else {
      const after = pos + onlyKey.length;
      if (after <= len && path.startsWith(onlyKey, pos)) {
        if (after === len) {
          const hit = node.onlyChild!.leaf;
          if (hit !== undefined) return hit;
        } else if (path.charCodeAt(after) === 47) {
          const hit = searchTrieLazy(node.onlyChild!, path, len, after + 1, depth + node.onlySegs);
          if (hit !== undefined) return hit;
        }
      }
    }
  } else if (node.statics !== undefined) {
    const child = node.statics.get(path.slice(pos, segEnd));
    if (child !== undefined) {
      const hit = searchTrieLazy(child, path, len, nextPos, depth + 1);
      if (hit !== undefined) return hit;
    }
  }
  if (node.param !== undefined && segEnd > pos) {
    const hit = searchTrieLazy(node.param, path, len, nextPos, depth + 1);
    if (hit !== undefined) return hit;
  }
  if (node.wild !== undefined) {
    const hit = searchTrieLazy(node.wild, path, len, nextPos, depth + 1);
    if (hit !== undefined) return hit;
  }
  return node.tailLeaf;
}

function buildLeafParams<T>(
  leaf: CompiledLeaf<T>,
  path: string,
  offsets: Int32Array,
): Record<string, string> {
  const { p0Idx, p1Idx, restParams, tailStart, nullProto } = leaf;
  if (!nullProto && tailStart === -1 && restParams === undefined) {
    if (p0Idx === -1) return {};
    const i0 = p0Idx * 2;
    const v0 = decodeSeg(path.slice(offsets[i0]!, offsets[i0 + 1]!));
    if (p1Idx === -1) return { [leaf.p0Name]: v0 };
    const i1 = p1Idx * 2;
    const v1 = decodeSeg(path.slice(offsets[i1]!, offsets[i1 + 1]!));
    return { [leaf.p0Name]: v0, [leaf.p1Name]: v1 };
  }
  const params = (nullProto ? Object.create(null) : {}) as Record<string, string>;
  if (p0Idx !== -1) {
    const i0 = p0Idx * 2;
    params[leaf.p0Name] = decodeSeg(path.slice(offsets[i0]!, offsets[i0 + 1]!));
    if (p1Idx !== -1) {
      const i1 = p1Idx * 2;
      params[leaf.p1Name] = decodeSeg(path.slice(offsets[i1]!, offsets[i1 + 1]!));
      if (restParams !== undefined) {
        for (let i = 0; i < restParams.length; i++) {
          const b = restParams[i]!;
          const idx = b.index * 2;
          params[b.name] = decodeSeg(path.slice(offsets[idx]!, offsets[idx + 1]!));
        }
      }
    }
  }
  if (tailStart !== -1) {
    const tailPos = offsets[tailStart * 2]!;
    if (tailPos >= path.length) {
      params["*"] = "";
    } else {
      const rawTail = path.slice(tailPos);
      if (rawTail.indexOf("%") === -1) {
        params["*"] = rawTail;
      } else {
        const parts = rawTail.split("/");
        let tail = decodeSeg(parts[0]!);
        for (let i = 1; i < parts.length; i++) tail += "/" + decodeSeg(parts[i]!);
        params["*"] = tail;
      }
    }
  }
  return params;
}

export let lastMatchedParams: Record<string, string> | undefined;

/**
 * Zero-wrapper internal route lookup for `HttpServer.#dispatch`: returns the matched route
 * directly and exposes extracted `params` (if any) via `lastMatchedParams`.
 */
export function matchRouteFast<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): T | undefined {
  const exact = matcher.staticByMethod[method]?.get(path);
  if (exact !== undefined) {
    lastMatchedParams = undefined;
    return exact.route;
  }
  const root = matcher.dynamicByMethod[method];
  if (root === undefined) return undefined;
  if (path === "/") {
    const leaf = root.leaf ?? root.tailLeaf;
    if (leaf === undefined) return undefined;
    if (leaf.tailStart !== -1) {
      const p = Object.create(null) as Record<string, string>;
      p["*"] = "";
      lastMatchedParams = p;
    } else {
      lastMatchedParams = {};
    }
    return leaf.route;
  }
  const leaf = searchTrieLazy(root, path, path.length, 1, 0);
  if (leaf === undefined) return undefined;
  lastMatchedParams = buildLeafParams(leaf, path, scratch);
  return leaf.route;
}

export function matchCompiledRoute<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): RouteMatch<T> | undefined {
  const exact = matcher.staticByMethod[method]?.get(path);
  if (exact !== undefined) return exact;
  const root = matcher.dynamicByMethod[method];
  if (root === undefined) return undefined;
  if (path === "/") {
    const leaf = root.leaf ?? root.tailLeaf;
    if (leaf === undefined) return undefined;
    if (leaf.tailStart !== -1) {
      const p = Object.create(null) as Record<string, string>;
      p["*"] = "";
      return { route: leaf.route, params: p };
    }
    return { route: leaf.route, params: {} };
  }
  const leaf = searchTrieLazy(root, path, path.length, 1, 0);
  if (leaf === undefined) return undefined;
  return { route: leaf.route, params: buildLeafParams(leaf, path, scratch) };
}
