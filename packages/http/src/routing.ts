// @sunxjs/transform-ignore
import type { InjectionToken } from "@sunxjs/core";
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
export function markController(
  target: Function,
  prefix: string,
  excludes: readonly CompiledExcludeRule[] = EMPTY_EX,
): void {
  controllers.set(target, {
    prefix: normalizePrefix(prefix),
    excludes: excludes.length === 0 ? EMPTY_EX : Object.freeze([...excludes]),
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

export interface ExplicitRoute {
  readonly method: HttpMethod;
  readonly schemas?: RouteSchemas;
  readonly path: string;
  readonly handler: string;
  readonly sse?: boolean;
  readonly middleware?: readonly MiddlewareInput[];
}
export interface ExplicitControllerDefinition {
  readonly path: string;
  readonly routes: readonly ExplicitRoute[];
  readonly middleware?: readonly MiddlewareInput[];
  readonly excludes?: readonly ControllerExcludeRule[];
}

export function defineController(def: ExplicitControllerDefinition) {
  const excludes = compileExcludes(def.excludes);
  assertMwArray(def.middleware);
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    markController(target, def.path, excludes);
    if (def.middleware?.length) unshiftMw(classMiddleware, target, def.middleware);
    for (const r of def.routes) {
      assertRouteSchemas(r.schemas);
      let proto: object | null = target.prototype as object;
      let handler: Function | undefined;
      while (proto && proto !== Object.prototype) {
        const desc = Object.getOwnPropertyDescriptor(proto, r.handler);
        if (desc) {
          handler = typeof desc.value === "function" ? desc.value : undefined;
          break;
        }
        proto = Object.getPrototypeOf(proto) as object | null;
      }
      if (!handler)
        throw new HttpDefinitionError(
          `Controller "${target.name}" has no handler method "${r.handler}".`,
        );
      if (r.middleware?.length) unshiftMw(methodMiddleware, handler, r.middleware);
      markRoute(handler, {
        method: r.method,
        path: r.path,
        schemas: r.schemas,
        sse: r.sse ?? false,
        handlerName: r.handler,
      });
    }
    return target;
  };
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
      `"${options.controllerName}" is registered as a controller but is not decorated with @Controller/defineController.`,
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

export interface DescribeControllerOptions {
  readonly moduleName?: string;
}
export function describeController(
  controller: InjectionToken<object>,
  options: DescribeControllerOptions = {},
): readonly RouteInfo[] {
  if (typeof controller !== "function" || typeof controller.prototype !== "object") {
    throw new HttpDefinitionError(
      `describeController() requires a controller class token; "${String(controller)}" is not a class.`,
    );
  }
  return Object.freeze(
    discoverController(Object.create(controller.prototype) as object, {
      controllerName: controller.name || "<anonymous>",
      moduleName: options.moduleName ?? "<anonymous>",
    }).map((r) => r.info),
  );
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
interface CompiledLeaf<T> {
  readonly route: T;
  readonly params: readonly ParamBinding[];
  readonly single: ParamBinding | undefined;
  readonly tailStart: number;
}
interface TrieNode<T> {
  onlyKey: string | undefined;
  onlyChild: TrieNode<T> | undefined;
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

const mkNode = <T>(): TrieNode<T> => ({
  onlyKey: undefined,
  onlyChild: undefined,
  statics: undefined,
  param: undefined,
  wild: undefined,
  leaf: undefined,
  tailLeaf: undefined,
});

function decodeSeg(value: string): string {
  if (value.indexOf("%") === -1) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function compileRouteMatcher<T extends Routable>(
  routesList: readonly T[],
): CompiledRouteMatcher<T> {
  const staticByMethod = Object.create(null) as Record<string, Map<string, RouteMatch<T>>>;
  const dynamicByMethod = Object.create(null) as Record<string, TrieNode<T>>;
  for (const route of routesList) {
    const { method } = route.info;
    const url = new URL("http://localhost");
    url.pathname = route.info.path;
    const path = url.pathname;
    if (!path.includes(":") && !path.includes("*")) {
      (staticByMethod[method] ??= new Map()).set(path, { route });
      continue;
    }
    const segs = path === "/" ? [] : path.slice(1).split("/");
    const tail = segs[segs.length - 1] === "*";
    const limit = tail ? segs.length - 1 : segs.length;
    let node = (dynamicByMethod[method] ??= mkNode<T>());
    const params: ParamBinding[] = [];
    for (let i = 0; i < limit; i++) {
      const seg = segs[i]!;
      if (seg === "*") {
        params.push({ index: i, name: "*" });
        node = node.wild ??= mkNode<T>();
      } else if (seg.startsWith(":")) {
        params.push({ index: i, name: seg.slice(1) });
        node = node.param ??= mkNode<T>();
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
      params,
      single: !tail && params.length === 1 ? params[0] : undefined,
      tailStart: tail ? limit : -1,
    };
    if (tail) node.tailLeaf ??= leaf;
    else node.leaf ??= leaf;
  }
  return { staticByMethod, dynamicByMethod };
}

const SCRATCH = new Int32Array(128);
let activeOffsets: Int32Array | number[] = SCRATCH;

function sliceSegments(path: string): number {
  activeOffsets = SCRATCH;
  if (path === "/") return 0;
  let count = 0;
  let start = 1;
  while (true) {
    let end = path.indexOf("/", start);
    if (end === -1) end = path.length;
    const pos = count * 2;
    if (pos >= activeOffsets.length) activeOffsets = Array.from(activeOffsets);
    activeOffsets[pos] = start;
    activeOffsets[pos + 1] = end;
    count++;
    if (end === path.length) return count;
    start = end + 1;
  }
}

function searchTrie<T>(
  node: TrieNode<T>,
  path: string,
  offsets: Int32Array | number[],
  count: number,
  depth: number,
): CompiledLeaf<T> | undefined {
  if (depth === count) return node.leaf ?? (count === 0 ? node.tailLeaf : undefined);
  const s = offsets[depth * 2]!;
  const e = offsets[depth * 2 + 1]!;
  if (node.onlyKey !== undefined) {
    const k = node.onlyKey;
    if (e - s === k.length && path.startsWith(k, s)) {
      const hit = searchTrie(node.onlyChild!, path, offsets, count, depth + 1);
      if (hit !== undefined) return hit;
    }
  } else if (node.statics !== undefined) {
    const child = node.statics.get(path.slice(s, e));
    if (child !== undefined) {
      const hit = searchTrie(child, path, offsets, count, depth + 1);
      if (hit !== undefined) return hit;
    }
  }
  if (node.param !== undefined && e > s) {
    const hit = searchTrie(node.param, path, offsets, count, depth + 1);
    if (hit !== undefined) return hit;
  }
  if (node.wild !== undefined) {
    const hit = searchTrie(node.wild, path, offsets, count, depth + 1);
    if (hit !== undefined) return hit;
  }
  return node.tailLeaf;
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
  const count = sliceSegments(path);
  const offsets = activeOffsets;
  const leaf = searchTrie(root, path, offsets, count, 0);
  if (leaf === undefined) return undefined;
  const params = Object.create(null) as Record<string, string>;
  if (leaf.single !== undefined) {
    const idx = leaf.single.index * 2;
    params[leaf.single.name] = decodeSeg(path.slice(offsets[idx]!, offsets[idx + 1]!));
    return { route: leaf.route, params };
  }
  for (let i = 0; i < leaf.params.length; i++) {
    const b = leaf.params[i]!;
    params[b.name] = decodeSeg(path.slice(offsets[b.index * 2]!, offsets[b.index * 2 + 1]!));
  }
  if (leaf.tailStart !== -1) {
    if (leaf.tailStart >= count) {
      params["*"] = "";
    } else {
      let tail = decodeSeg(
        path.slice(offsets[leaf.tailStart * 2]!, offsets[leaf.tailStart * 2 + 1]!),
      );
      for (let i = leaf.tailStart + 1; i < count; i++) {
        tail += "/" + decodeSeg(path.slice(offsets[i * 2]!, offsets[i * 2 + 1]!));
      }
      params["*"] = tail;
    }
  }
  return { route: leaf.route, params };
}
