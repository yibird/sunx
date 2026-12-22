import type { ModuleInput } from "@sunxjs/core";
import { HttpDefinitionError, type RouteInfo } from "@sunxjs/http";
import { OpenApiDefinitionError } from "../errors.ts";
import { isOpenApiDocsRoute } from "../metadata.ts";
import { joinRoutePrefix, normalizeRoutePrefix } from "../options/mount.ts";
import type { OpenApiControllerEntry } from "../options/types.ts";
import { canonicalPathTemplate, pathTemplate } from "./paths.ts";

export const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof (value as { then?: unknown }).then === "function";

/** 提取模块可读名称，兼容普通模块对象、`@Module` 类与 `DynamicModule`。 */
const moduleLabelOf = (input: ModuleInput | undefined): string => {
  if (typeof input === "function") return input.name || "<anonymous>";
  if (input && typeof input === "object") {
    const own = (input as { readonly name?: unknown }).name;
    if (typeof own === "string" && own.length > 0) return own;
    const base = (input as { readonly module?: unknown }).module;
    if (base !== undefined) return moduleLabelOf(base as ModuleInput);
  }
  return "<anonymous>";
};

const DESCRIBE_CONTROLLER_METADATA = Symbol.for("sunx:http:describe-controller");

/** 通过 `@sunxjs/http` 内部符号只读读取 Controller 路由表，不执行构造函数且无需公开 `describeController`。 */
export const readControllerRoutes = (
  controller: unknown,
  moduleName?: string,
): readonly RouteInfo[] => {
  if (typeof controller !== "function" || typeof controller.prototype !== "object") {
    throw new HttpDefinitionError(
      `Expected a controller class or defineController() result; "${String(controller)}" is not a controller.`,
    );
  }
  const describe = (controller as unknown as Record<symbol, unknown>)[DESCRIBE_CONTROLLER_METADATA];
  if (typeof describe !== "function") {
    const name = controller.name || "<anonymous>";
    throw new HttpDefinitionError(
      `"${name}" is registered as a controller but is not decorated with @Controller or created via defineController().`,
    );
  }
  return (describe as (this: Function, moduleName?: string) => readonly RouteInfo[]).call(
    controller,
    moduleName,
  );
};

/**
 * 读取全部 Controller 的路由描述，并在进入文档生成前拒绝完全重复或等价模板冲突的 `method + path`
 * （如 `GET /users/:id` 与 `GET /users/:userId`）。自动跳过 OpenAPI 内置文档路由；
 * 传入 `prefix` 时按 `@sunxjs/http` 相同语义为路径补齐前缀。不实例化 Controller，不要求模块在应用图中。
 */
export const collectRouteInfos = (
  controllers: readonly OpenApiControllerEntry[],
  prefix?: string,
): readonly RouteInfo[] => {
  if (!Array.isArray(controllers)) {
    throw new OpenApiDefinitionError("controllers must be an array.");
  }
  const normalizedPrefix = normalizeRoutePrefix(prefix);
  const routes: RouteInfo[] = [];
  const seen = new Map<string, RouteInfo>();
  const seenCanonical = new Map<string, RouteInfo>();

  for (const entry of controllers) {
    const moduleName = moduleLabelOf(entry.module);
    for (const rawRoute of readControllerRoutes(entry.controller, moduleName)) {
      if (isOpenApiDocsRoute(rawRoute)) continue;
      const route: RouteInfo =
        normalizedPrefix === undefined
          ? rawRoute
          : Object.freeze({
              ...rawRoute,
              path: joinRoutePrefix(normalizedPrefix, rawRoute.path),
            });
      const key = `${route.method} ${route.path}`;
      const existing = seen.get(key);
      if (existing !== undefined) {
        throw new OpenApiDefinitionError(
          `Route collision: ${key} is declared by ${existing.controller}.${existing.handler} ` +
            `and ${route.controller}.${route.handler}.`,
        );
      }

      const canonical = `${route.method} ${canonicalPathTemplate(pathTemplate(route.path))}`;
      const existingCanonical = seenCanonical.get(canonical);
      if (existingCanonical !== undefined) {
        throw new OpenApiDefinitionError(
          `Route collision: ${route.method} ${route.path} conflicts with equivalent templated route ` +
            `${existingCanonical.method} ${existingCanonical.path} (${existingCanonical.controller}.${existingCanonical.handler} ` +
            `and ${route.controller}.${route.handler}).`,
        );
      }

      seen.set(key, route);
      seenCanonical.set(canonical, route);
      routes.push(route);
    }
  }

  return Object.freeze(routes);
};
