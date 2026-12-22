// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors.ts";
import type { MiddlewareInput } from "../module.ts";
import { normalizePrefix } from "../routing/path.ts";
import type { HttpMethod, HttpMiddleware, MetadataKey, RouteInfo } from "../types.ts";
import type { RouteSchemas } from "../validation/index.ts";

export type CompiledFilterRule =
  | { readonly kind: "handler"; readonly handler: string }
  | { readonly kind: "path"; readonly path: string };
export type CompiledExcludeRule = CompiledFilterRule;

export interface ControllerMetadata {
  readonly prefix: string;
  readonly includes: readonly CompiledFilterRule[];
  readonly excludes: readonly CompiledFilterRule[];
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

export type ControllerFilterRule = string;
export type ControllerIncludeRule = ControllerFilterRule;
export type ControllerExcludeRule = ControllerFilterRule;

export interface ControllerBaseOptions {
  readonly middleware?: readonly MiddlewareInput[];
  readonly includes?: readonly ControllerIncludeRule[];
  readonly excludes?: readonly ControllerExcludeRule[];
}

export type ControllerOptions =
  | (ControllerBaseOptions & { readonly prefix?: string; readonly path?: never })
  | (ControllerBaseOptions & { readonly path?: string; readonly prefix?: never });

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

export const EMPTY_MW: readonly MiddlewareInput[] = Object.freeze([]);
export const EMPTY_RULES: readonly CompiledFilterRule[] = Object.freeze([]);
export const EMPTY_META = new Map<MetadataKey, unknown>();
export const DESCRIBE_CONTROLLER_METADATA = Symbol.for("sunx:http:describe-controller");

let controllerDescriber:
  ((ctor: Function, moduleName?: string) => readonly RouteInfo[]) | undefined;

export function registerControllerDescriber(
  fn: (ctor: Function, moduleName?: string) => readonly RouteInfo[],
): void {
  controllerDescriber = fn;
}

function describeMarkedController(this: Function, moduleName?: string): readonly RouteInfo[] {
  if (!controllerDescriber) return Object.freeze([]);
  return controllerDescriber(this, moduleName);
}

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
  excludes: readonly CompiledFilterRule[] = EMPTY_RULES,
  includes: readonly CompiledFilterRule[] = EMPTY_RULES,
): void {
  controllers.set(target, {
    prefix: normalizePrefix(prefix),
    includes: includes.length === 0 ? EMPTY_RULES : Object.freeze([...includes]),
    excludes: excludes.length === 0 ? EMPTY_RULES : Object.freeze([...excludes]),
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

export const getControllerMetadata = (t: Function): ControllerMetadata | undefined =>
  controllers.get(t);
export const getRouteMetadata = (t: Function): RouteMetadata | undefined => routes.get(t);
export const getGatewayMetadata = (t: Function): GatewayMetadata | undefined => gateways.get(t);
export const getGatewayHandlerMetadata = (t: Function): GatewayHandlerKind | undefined =>
  gatewayHandlers.get(t);

export const getClassMetadata = (t: Function): ReadonlyMap<MetadataKey, unknown> =>
  classMetadata.get(t) ?? EMPTY_META;
export const getMethodMetadata = (t: Function): ReadonlyMap<MetadataKey, unknown> =>
  methodMetadata.get(t) ?? EMPTY_META;

export function setClassMetadataEntry(target: Function, key: MetadataKey, value: unknown): void {
  let map = classMetadata.get(target);
  if (!map) classMetadata.set(target, (map = new Map()));
  map.set(key, value);
}

export function setMethodMetadataEntry(target: Function, key: MetadataKey, value: unknown): void {
  let map = methodMetadata.get(target);
  if (!map) methodMetadata.set(target, (map = new Map()));
  map.set(key, value);
}

export const getClassMiddleware = (t: Function): readonly MiddlewareInput[] =>
  classMiddleware.get(t) ?? EMPTY_MW;
export const getMethodMiddleware = (t: Function): readonly MiddlewareInput[] =>
  methodMiddleware.get(t) ?? EMPTY_MW;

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

export function unshiftClassMiddleware(target: Function, list: readonly MiddlewareInput[]): void {
  unshiftMw(classMiddleware, target, list);
}

export function unshiftMethodMiddleware(target: Function, list: readonly MiddlewareInput[]): void {
  unshiftMw(methodMiddleware, target, list);
}

export const assertMwArray = (mw: unknown): void => {
  if (mw !== undefined && !Array.isArray(mw)) {
    throw new HttpDefinitionError("Controller middleware must be an array.");
  }
};

export function compileFilterRules(
  rules: readonly ControllerFilterRule[] | undefined,
  field: "includes" | "excludes",
): readonly CompiledFilterRule[] {
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) throw new HttpDefinitionError(`Controller ${field} must be an array.`);
  return rules.map((rule): CompiledFilterRule => {
    if (typeof rule !== "string") {
      throw new HttpDefinitionError(
        `Controller ${field} rule must be a non-empty handler name or "/path" string.`,
      );
    }
    const t = rule.trim();
    if (!t) {
      throw new HttpDefinitionError(
        `Controller ${field} rule must be a non-empty handler name or "/path" string.`,
      );
    }
    if (/\s/.test(t)) {
      throw new HttpDefinitionError(
        `Invalid controller ${field} rule "${rule}": "METHOD /path" rules are not supported; use a handler name or "/path" instead.`,
      );
    }
    if (t.startsWith("/")) {
      return { kind: "path", path: normalizePrefix(t) };
    }
    if (t.includes("/")) {
      throw new HttpDefinitionError(
        `Invalid controller ${field} path rule "${rule}": relative path rules must start with "/".`,
      );
    }
    return { kind: "handler", handler: t };
  });
}
