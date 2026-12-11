import { HttpDefinitionError } from "../error/errors.ts";
import type { MiddlewareInput } from "../module/options.ts";
import type { HttpMethod, HttpMiddleware, MetadataKey, RouteInfo } from "../types.ts";
import type { RouteSchemas } from "../validation/schema.ts";

/** 编译后的单条 Controller 端点排除规则。 */
export type CompiledExcludeRule =
  | { readonly kind: "handler"; readonly handler: string }
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "route"; readonly method: HttpMethod; readonly path: string };

/** `@Controller` / `defineController` 写入的控制器元数据。 */
export interface ControllerMetadata {
  readonly prefix: string;
  readonly excludes: readonly CompiledExcludeRule[];
}

/** 单条 HTTP / SSE 路由方法的装饰器元数据。 */
export interface RouteMetadata {
  readonly method: HttpMethod;
  readonly path: string;
  /** 装饰器第二个参数：输入 Schema、成功状态、响应头与超时。 */
  readonly schemas: RouteSchemas | undefined;
  readonly sse: boolean;
  readonly handlerName: string;
}

/** 支持的 WebSocket Gateway 生命周期事件种类。 */
export type GatewayHandlerKind = "open" | "message" | "close" | "ping" | "pong" | "upgrade";

/** `@WebSocket` 写入的挂载路径元数据。 */
export interface GatewayMetadata {
  readonly path: string;
}

// 使用 WeakMap 绑定类与方法元数据，避免在用户类上定义额外属性并允许类被 GC 回收。
const controllers = new WeakMap<Function, ControllerMetadata>();
const routes = new WeakMap<Function, RouteMetadata>();
const gateways = new WeakMap<Function, GatewayMetadata>();
const gatewayHandlers = new WeakMap<Function, GatewayHandlerKind>();
const classMetadata = new WeakMap<Function, Map<MetadataKey, unknown>>();
const methodMetadata = new WeakMap<Function, Map<MetadataKey, unknown>>();
const classMiddleware = new WeakMap<Function, MiddlewareInput[]>();
const methodMiddleware = new WeakMap<Function, MiddlewareInput[]>();
const EMPTY_MIDDLEWARE: readonly MiddlewareInput[] = Object.freeze([]);

type RouteValidator = (route: RouteInfo, middleware: readonly HttpMiddleware[]) => void;
const routeValidators = new WeakMap<MetadataKey, RouteValidator>();

/** 扩展可选配路由编译期检查；只检查带有该键的路由。 */
export function createMetadataKey<T = unknown>(
  description = "sunx.http.metadata",
  validate?: RouteValidator,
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

const EMPTY_EXCLUDES: readonly CompiledExcludeRule[] = Object.freeze([]);

export function markController(
  target: Function,
  prefix: string,
  excludes: readonly CompiledExcludeRule[] = EMPTY_EXCLUDES,
): void {
  controllers.set(target, {
    prefix: normalizePrefix(prefix),
    excludes: excludes.length === 0 ? EMPTY_EXCLUDES : Object.freeze([...excludes]),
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

export function markGateway(target: Function, path: string): void {
  gateways.set(target, { path: normalizePrefix(path) });
}

export function markGatewayHandler(target: Function, kind: GatewayHandlerKind): void {
  if (gatewayHandlers.has(target)) {
    throw new HttpDefinitionError(`Handler "${target.name}" declares more than one gateway event.`);
  }
  gatewayHandlers.set(target, kind);
}

export function getGatewayHandlerMetadata(target: Function): GatewayHandlerKind | undefined {
  return gatewayHandlers.get(target);
}

export function getControllerMetadata(target: Function): ControllerMetadata | undefined {
  return controllers.get(target);
}

export function getRouteMetadata(target: Function): RouteMetadata | undefined {
  return routes.get(target);
}

export function getGatewayMetadata(target: Function): GatewayMetadata | undefined {
  return gateways.get(target);
}

export function getClassMetadata(target: Function): ReadonlyMap<MetadataKey, unknown> {
  return classMetadata.get(target) ?? new Map();
}

export function getMethodMetadata(target: Function): ReadonlyMap<MetadataKey, unknown> {
  return methodMetadata.get(target) ?? new Map();
}

export function addClassMetadata(target: Function, key: MetadataKey, value: unknown): void {
  let map = classMetadata.get(target);
  if (!map) classMetadata.set(target, (map = new Map()));
  map.set(key, value);
}

export function addMethodMetadata(target: Function, key: MetadataKey, value: unknown): void {
  let map = methodMetadata.get(target);
  if (!map) methodMetadata.set(target, (map = new Map()));
  map.set(key, value);
}

export function getClassMiddleware(target: Function): readonly MiddlewareInput[] {
  return classMiddleware.get(target) ?? EMPTY_MIDDLEWARE;
}

export function getMethodMiddleware(target: Function): readonly MiddlewareInput[] {
  return methodMiddleware.get(target) ?? EMPTY_MIDDLEWARE;
}

/** 将装饰器中间件按视觉从上到下顺序写入（TC39 装饰器自底向上求值，因此头插保持声明顺序）。 */
export function addClassMiddleware(
  target: Function,
  middlewares: readonly MiddlewareInput[],
): void {
  if (middlewares.length === 0) return;
  let list = classMiddleware.get(target);
  if (!list) classMiddleware.set(target, (list = []));
  list.unshift(...middlewares);
}

export function addMethodMiddleware(
  target: Function,
  middlewares: readonly MiddlewareInput[],
): void {
  if (middlewares.length === 0) return;
  let list = methodMiddleware.get(target);
  if (!list) methodMiddleware.set(target, (list = []));
  list.unshift(...middlewares);
}

/**
 * 类或方法装饰器：为 Controller 全体路由或单条路由挂载局部中间件；
 * 不关闭全应用自动发现，按「全局 → Controller → 方法」顺序执行。
 */
export function UseMiddleware(...middlewares: readonly MiddlewareInput[]) {
  return <Target>(
    target: Target,
    context: ClassDecoratorContext | ClassMethodDecoratorContext,
  ): Target => {
    if (context.kind === "class") {
      addClassMiddleware(target as unknown as Function, middlewares);
    } else if (context.kind === "method") {
      addMethodMiddleware(target as unknown as Function, middlewares);
    } else {
      throw new HttpDefinitionError(
        "@UseMiddleware can only decorate a controller class or route method.",
      );
    }
    return target;
  };
}

/**
 * 类或方法装饰器；方法元数据覆盖类元数据。用于认证角色、OpenAPI 等外部扩展。
 */
export function SetMetadata<T>(key: MetadataKey<T>, value: T) {
  return <Target>(
    target: Target,
    context: ClassDecoratorContext | ClassMethodDecoratorContext,
  ): Target => {
    if (context.kind === "class") addClassMetadata(target as unknown as Function, key, value);
    else if (context.kind === "method")
      addMethodMetadata(target as unknown as Function, key, value);
    else
      throw new HttpDefinitionError(
        "@SetMetadata can only decorate a controller class or route method.",
      );
    return target;
  };
}

/** 归一化路由前缀：补齐前导 `/`，折叠连续 `/`，并移除非根路径的尾部 `/`。 */
export function normalizePrefix(prefix: string): string {
  if (prefix === "" || prefix === "/") return "/";
  const withLeading = prefix.startsWith("/") ? prefix : `/${prefix}`;
  const collapsed = withLeading.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
}

/** 合并 Controller/Gateway 前缀与路由子路径，折叠重复斜杠并保留根路径 `/`。 */
export function joinRoutePath(prefix: string, path: string): string {
  const normalizedPrefix = normalizePrefix(prefix);
  const left = normalizedPrefix === "/" ? "" : normalizedPrefix;
  const right = path === "" || path === "/" ? "" : path.startsWith("/") ? path : `/${path}`;
  const joined = `${left}${right}` || "/";
  const normalized = joined.replace(/\/{2,}/g, "/");
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : "/";
}
