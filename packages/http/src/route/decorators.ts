import { HttpDefinitionError } from "../error/errors.ts";
import type { MiddlewareInput } from "../module/options.ts";
import type { SseStream } from "../sse/stream.ts";
import type { SseEvent } from "../sse/types.ts";
import type { HttpMethod } from "../types.ts";
import { assertRouteSchemas, type RouteSchemas } from "../validation/schema.ts";
import type { Input } from "./input.ts";
import {
  addClassMiddleware,
  addMethodMiddleware,
  markController,
  markRoute,
  normalizePrefix,
  type CompiledExcludeRule,
} from "./metadata.ts";

export { createMetadataKey, SetMetadata, UseMiddleware } from "./metadata.ts";
export type { MetadataKey } from "../types.ts";

const VALID_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * 排除 Controller 单条端点的匹配规则：
 * - 处理器方法名（如 `"remove"`）；
 * - 相对子路径（以 `/` 开头，如 `"/debug"`、`"/legacy/:id"`），排除该子路径下全部 HTTP 方法；
 * - `"METHOD /path"` 形式（如 `"DELETE /:id"`、`"POST /debug"`）；
 * - `{ method?, path }` 对象形式（如 `{ method: "DELETE", path: "/:id" }`）。
 */
export type ControllerExcludeRule =
  | string
  | {
      /** 可选 HTTP 方法（大小写不敏感）；省略时匹配该子路径下的全部方法。 */
      readonly method?: HttpMethod;
      /** 相对当前 Controller 前缀的子路径（如 `"/:id"`、`"/debug"`）；自动归一化。 */
      readonly path: string;
    };

interface ControllerBaseOptions {
  /** 作用于当前 Controller 全部路由的局部中间件（等价于类级 `@UseMiddleware`）。 */
  readonly middleware?: readonly MiddlewareInput[];
  /** 需要排除的端点列表（不会注册为 HTTP 路由，也不会出现在 `describeController()` / OpenAPI 中）。 */
  readonly excludes?: readonly ControllerExcludeRule[];
}

/** `@Controller()` 类装饰器配置项；`prefix` 与 `path` 互斥。 */
export type ControllerOptions =
  | (ControllerBaseOptions & {
      /** Controller 路由前缀（如 `"/users"`，默认 `"/"`；不可与 `path` 同时指定）。 */
      readonly prefix?: string;
      readonly path?: never;
    })
  | (ControllerBaseOptions & {
      /** `prefix` 的等价别名，便于与 `defineController({ path })` 对齐（不可与 `prefix` 同时指定）。 */
      readonly path?: string;
      readonly prefix?: never;
    });

type ControllerDecorator = <T extends abstract new (...args: never[]) => object>(
  target: T,
  _context?: ClassDecoratorContext,
) => T;

/** 解析并校验 `excludes` 规则列表。 */
function compileExcludeRules(
  excludes: readonly ControllerExcludeRule[] | undefined,
): readonly CompiledExcludeRule[] {
  if (excludes === undefined) return [];
  if (!Array.isArray(excludes)) {
    throw new HttpDefinitionError("Controller excludes must be an array.");
  }
  const compiled: CompiledExcludeRule[] = [];
  for (const rule of excludes) {
    if (typeof rule === "string") {
      const trimmed = rule.trim();
      if (trimmed.length === 0) {
        throw new HttpDefinitionError(
          "Controller excludes rule must be a non-empty string or { method?, path } object.",
        );
      }
      const methodMatch = /^([A-Za-z]+)\s+(\S.*)$/.exec(trimmed);
      if (methodMatch) {
        const method = methodMatch[1]!.toUpperCase();
        if (!VALID_HTTP_METHODS.has(method)) {
          throw new HttpDefinitionError(
            `Invalid HTTP method "${methodMatch[1]}" in controller excludes rule "${rule}".`,
          );
        }
        compiled.push({
          kind: "route",
          method: method as HttpMethod,
          path: normalizePrefix(methodMatch[2]!.trim()),
        });
      } else if (trimmed.startsWith("/")) {
        compiled.push({ kind: "path", path: normalizePrefix(trimmed) });
      } else {
        compiled.push({ kind: "handler", handler: trimmed });
      }
      continue;
    }

    if (rule !== null && typeof rule === "object" && !Array.isArray(rule)) {
      if (typeof rule.path !== "string" || rule.path.trim().length === 0) {
        throw new HttpDefinitionError(
          "Controller excludes object rule requires a non-empty string path.",
        );
      }
      const normalizedPath = normalizePrefix(rule.path.trim());
      if (rule.method !== undefined) {
        if (typeof rule.method !== "string") {
          throw new HttpDefinitionError(
            "Controller excludes object rule method must be a valid HTTP method string.",
          );
        }
        const method = rule.method.trim().toUpperCase();
        if (!VALID_HTTP_METHODS.has(method)) {
          throw new HttpDefinitionError(
            `Invalid HTTP method "${rule.method}" in controller excludes rule.`,
          );
        }
        compiled.push({ kind: "route", method: method as HttpMethod, path: normalizedPath });
      } else {
        compiled.push({ kind: "path", path: normalizedPath });
      }
      continue;
    }

    throw new HttpDefinitionError(
      "Controller excludes rule must be a non-empty string or { method?, path } object.",
    );
  }
  return compiled;
}

function assertControllerOptionsObject(value: unknown): asserts value is ControllerOptions {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpDefinitionError("@Controller() options must be a plain object.");
  }
}

function assertMiddlewareList(
  middleware: unknown,
): asserts middleware is readonly MiddlewareInput[] | undefined {
  if (middleware !== undefined && !Array.isArray(middleware)) {
    throw new HttpDefinitionError("Controller middleware must be an array.");
  }
}

/**
 * Controller 路由类装饰器；支持前缀字符串、配置对象或 `(prefix, options)` 组合。
 * `users` 与 `/users` 等价。
 */
export function Controller(prefix?: string): ControllerDecorator;
export function Controller(options: ControllerOptions): ControllerDecorator;
export function Controller(
  prefix: string,
  options: Omit<ControllerOptions, "prefix" | "path">,
): ControllerDecorator;
export function Controller(
  prefixOrOptions: string | ControllerOptions = "",
  extraOptions?: Omit<ControllerOptions, "prefix" | "path">,
): ControllerDecorator {
  let prefix: string;
  let middleware: readonly MiddlewareInput[] | undefined;
  let excludes: readonly CompiledExcludeRule[];

  if (typeof prefixOrOptions === "string") {
    prefix = prefixOrOptions;
    if (extraOptions !== undefined) {
      assertControllerOptionsObject(extraOptions);
      if ("prefix" in extraOptions || "path" in extraOptions) {
        throw new HttpDefinitionError(
          "@Controller(prefix, options) cannot specify prefix or path in options.",
        );
      }
      assertMiddlewareList(extraOptions.middleware);
      middleware = extraOptions.middleware;
      excludes = compileExcludeRules(extraOptions.excludes);
    } else {
      excludes = [];
    }
  } else {
    assertControllerOptionsObject(prefixOrOptions);
    if (extraOptions !== undefined) {
      throw new HttpDefinitionError("@Controller(options) does not accept a second argument.");
    }
    if (prefixOrOptions.prefix !== undefined && prefixOrOptions.path !== undefined) {
      throw new HttpDefinitionError(
        '@Controller() options cannot specify both "prefix" and "path".',
      );
    }
    const rawPrefix = prefixOrOptions.prefix ?? prefixOrOptions.path ?? "";
    if (typeof rawPrefix !== "string") {
      throw new HttpDefinitionError("@Controller() prefix/path must be a string.");
    }
    assertMiddlewareList(prefixOrOptions.middleware);
    prefix = rawPrefix;
    middleware = prefixOrOptions.middleware;
    excludes = compileExcludeRules(prefixOrOptions.excludes);
  }

  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    markController(target, prefix, excludes);
    if (middleware && middleware.length > 0) {
      addClassMiddleware(target, middleware);
    }
    return target;
  };
}

type RouteDecorator<S extends RouteSchemas, Path extends string> = <
  H extends (input: Input<S, Path>) => unknown,
>(
  value: H,
  context: ClassMethodDecoratorContext,
) => H;

/** 创建按 HTTP 方法划分的路由方法装饰器工厂。 */
const verb =
  (method: HttpMethod) =>
  <const Path extends string = "/", const S extends RouteSchemas = {}>(
    path: Path = "/" as Path,
    schemas?: S,
  ): RouteDecorator<S, Path> =>
  <H extends (input: Input<S, Path>) => unknown>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => {
    if (typeof context.name !== "string")
      throw new HttpDefinitionError("HTTP route handlers must use a string method name.");
    assertRouteSchemas(schemas);
    markRoute(value as unknown as Function, {
      method,
      path,
      schemas,
      sse: false,
      handlerName: context.name,
    });
    return value;
  };

/** 声明 `GET` 路由。 */
export const Get = verb("GET");
/** 声明 `POST` 路由（默认成功状态码 201）。 */
export const Post = verb("POST");
/** 声明 `PUT` 路由。 */
export const Put = verb("PUT");
/** 声明 `PATCH` 路由。 */
export const Patch = verb("PATCH");
/** 声明 `DELETE` 路由。 */
export const Delete = verb("DELETE");
/** 声明 `HEAD` 路由。 */
export const Head = verb("HEAD");
/** 声明 `OPTIONS` 路由。 */
export const Options = verb("OPTIONS");

type SseHandlerResult = SseStream | AsyncIterable<SseEvent> | Response;

type SseDecorator<S extends RouteSchemas, Path extends string> = <
  H extends (input: Input<S, Path>) => SseHandlerResult | Promise<SseHandlerResult>,
>(
  value: H,
  context: ClassMethodDecoratorContext,
) => H;

/** SSE 路由；成功状态固定 200，返回 AsyncIterable、SseStream 或 Response。 */
export function Sse<const Path extends string = "/", const S extends RouteSchemas = {}>(
  path: Path = "/" as Path,
  schemas?: S,
): SseDecorator<S, Path> {
  return <H extends (input: Input<S, Path>) => SseHandlerResult | Promise<SseHandlerResult>>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => {
    if (typeof context.name !== "string")
      throw new HttpDefinitionError("SSE handlers must use a string method name.");
    assertRouteSchemas(schemas);
    markRoute(value as unknown as Function, {
      method: "GET",
      path,
      schemas,
      sse: true,
      handlerName: context.name,
    });
    return value;
  };
}

/** `defineController()` 中单条显式路由声明。 */
export interface ExplicitRoute {
  readonly method: HttpMethod;
  /** 与装饰器第二个参数相同的路由声明。 */
  readonly schemas?: RouteSchemas;
  readonly path: string;
  readonly handler: string;
  readonly sse?: boolean;
  /** 仅作用于该路由方法的局部中间件。 */
  readonly middleware?: readonly MiddlewareInput[];
}

/** `defineController()` 的 Controller 级显式定义。 */
export interface ExplicitControllerDefinition {
  readonly path: string;
  readonly routes: readonly ExplicitRoute[];
  /** 作用于当前 Controller 全部路由的局部中间件。 */
  readonly middleware?: readonly MiddlewareInput[];
  /** 需要排除的端点列表（按处理器方法名、相对子路径、`"METHOD /path"` 或 `{ method?, path }` 匹配）。 */
  readonly excludes?: readonly ControllerExcludeRule[];
}

/** 安全沿原型链按属性描述符读取处理器方法，避免触发原型 getter。 */
function readPrototypeMethod(prototype: object, name: string): Function | undefined {
  let current: object | null = prototype;
  while (current !== null && current !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) return typeof descriptor.value === "function" ? descriptor.value : undefined;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

/**
 * 不使用路由方法装饰器时的等价写法；既可作为类装饰器使用，也可直接调用 `defineController(def)(MyController)`。
 * 写入与 `@Controller` / `@Get` 等完全相同的路由元数据。
 */
export function defineController(definition: ExplicitControllerDefinition) {
  const excludes = compileExcludeRules(definition.excludes);
  assertMiddlewareList(definition.middleware);
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    markController(target, definition.path, excludes);
    if (definition.middleware && definition.middleware.length > 0) {
      addClassMiddleware(target, definition.middleware);
    }
    for (const route of definition.routes) {
      assertRouteSchemas(route.schemas);
      const handler = readPrototypeMethod(target.prototype as object, route.handler);
      if (typeof handler !== "function") {
        throw new HttpDefinitionError(
          `Controller "${target.name}" has no handler method "${route.handler}".`,
        );
      }
      if (route.middleware && route.middleware.length > 0) {
        addMethodMiddleware(handler, route.middleware);
      }
      markRoute(handler, {
        method: route.method,
        path: route.path,
        schemas: route.schemas,
        sse: route.sse ?? false,
        handlerName: route.handler,
      });
    }
    return target;
  };
}
