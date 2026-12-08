import { HttpDefinitionError } from "../error/errors.ts";
import type { MiddlewareInput } from "../module/options.ts";
import {
  assertRouteSchemas,
  inputJsonSchemaReport,
  type RouteSchemas,
} from "../validation/schema.ts";
import type { MetadataKey, ReadonlyMetadataMap, RouteInfo } from "../types.ts";
import {
  getClassMetadata,
  getClassMiddleware,
  getControllerMetadata,
  getMethodMetadata,
  getMethodMiddleware,
  getRouteMetadata,
  joinRoutePath,
  normalizePrefix,
  type CompiledExcludeRule,
  type RouteMetadata,
} from "./metadata.ts";

/** 从 Controller 实例扫描出的单条路由编译前描述。 */
export interface DiscoveredRoute {
  readonly info: RouteInfo;
  readonly handler: (input: unknown) => unknown | Promise<unknown>;
  readonly schemas: RouteSchemas | undefined;
  readonly responseHeaders: Bun.HeadersInit | undefined;
  readonly sse: boolean;
  readonly timeoutMs: number | undefined;
  /** 类级 `@UseMiddleware` 声明（同 Controller 内共享引用）。 */
  readonly classMiddleware: readonly MiddlewareInput[];
  /** 方法级 `@UseMiddleware` 声明。 */
  readonly methodMiddleware: readonly MiddlewareInput[];
}

/** `discoverController()` 用于填充诊断路由元数据的命名信息。 */
export interface DiscoverControllerOptions {
  readonly controllerName: string;
  readonly moduleName: string;
  /** 可选全局 API 前缀（如 `"/api/v1"`）。 */
  readonly prefix?: string;
}

function isRouteExcluded(route: RouteMetadata, excludes: readonly CompiledExcludeRule[]): boolean {
  if (excludes.length === 0) return false;
  const relativePath = normalizePrefix(route.path);
  for (const rule of excludes) {
    if (rule.kind === "handler") {
      if (route.handlerName === rule.handler) return true;
    } else if (rule.kind === "path") {
      if (relativePath === rule.path) return true;
    } else if (rule.method === route.method && relativePath === rule.path) {
      return true;
    }
  }
  return false;
}

/** 按基类到子类的顺序收集继承链，便于合并类级元数据与类级中间件。 */
function collectClassChain(type: Function): readonly Function[] {
  const chain: Function[] = [];
  let current: Function | null = type;
  while (typeof current === "function" && current !== Function.prototype && current !== Object) {
    chain.push(current);
    const parent = Object.getPrototypeOf(current) as Function | null;
    if (!parent || parent === Function.prototype || parent === Object) break;
    current = parent;
  }
  chain.reverse();
  return chain;
}

/** 读取 Controller 元数据并生成稳定路由定义；支持继承链路由发现与 `excludes` 端点排除，handler 保留原 this 绑定。 */
export function discoverController(
  controller: object,
  options: DiscoverControllerOptions,
): readonly DiscoveredRoute[] {
  const type = controller.constructor as Function;
  const controllerMeta = getControllerMetadata(type);
  if (!controllerMeta) {
    throw new HttpDefinitionError(
      `"${options.controllerName}" is registered as a controller but is not decorated with @Controller/defineController.`,
    );
  }
  const classChain = collectClassChain(type);
  const classMeta = new Map<MetadataKey, unknown>();
  const classMiddlewareList: MiddlewareInput[] = [];
  for (const ctor of classChain) {
    for (const [key, value] of getClassMetadata(ctor)) classMeta.set(key, value);
    classMiddlewareList.push(...getClassMiddleware(ctor));
  }
  const classMiddleware: readonly MiddlewareInput[] = Object.freeze(classMiddlewareList);
  const effectivePrefix = options.prefix
    ? joinRoutePath(options.prefix, controllerMeta.prefix)
    : controllerMeta.prefix;
  const routes: DiscoveredRoute[] = [];
  const seen = new Set<string>();
  let declaredCount = 0;

  let currentProto: object | null = type.prototype as object;
  while (currentProto !== null && currentProto !== Object.prototype) {
    for (const property of Object.getOwnPropertyNames(currentProto)) {
      if (property === "constructor" || seen.has(property)) continue;
      seen.add(property);
      // 通过属性描述符读取，避免触发原型 getter 产生副作用或访问未初始化实例状态。
      const method = Object.getOwnPropertyDescriptor(currentProto, property)?.value;
      if (typeof method !== "function") continue;
      const route = getRouteMetadata(method);
      if (!route) continue;
      declaredCount++;
      if (isRouteExcluded(route, controllerMeta.excludes)) continue;
      const metadata = new Map<MetadataKey, unknown>(classMeta);
      for (const [key, value] of getMethodMetadata(method)) metadata.set(key, value);
      assertRouteSchemas(route.schemas);
      const path = joinRoutePath(effectivePrefix, route.path);
      const schemaReport = inputJsonSchemaReport(route.schemas);
      const info: RouteInfo = Object.freeze({
        method: route.method,
        path,
        controller: options.controllerName,
        handler: route.handlerName,
        module: options.moduleName,
        metadata: metadata as ReadonlyMetadataMap,
        sse: route.sse,
        ...(schemaReport.jsonSchemas === undefined ? {} : { jsonSchema: schemaReport.jsonSchemas }),
        ...(schemaReport.missing.length === 0 ? {} : { jsonSchemaMissing: schemaReport.missing }),
        ...(route.schemas?.status === undefined ? {} : { status: route.schemas.status }),
      });
      routes.push({
        info,
        handler: (input: unknown) =>
          (method as (this: object, input: unknown) => unknown).call(controller, input),
        schemas: route.schemas,
        responseHeaders: route.schemas?.responseHeaders,
        sse: route.sse,
        timeoutMs: route.schemas?.timeoutMs,
        classMiddleware,
        methodMiddleware: getMethodMiddleware(method),
      });
    }
    currentProto = Object.getPrototypeOf(currentProto) as object | null;
  }

  if (declaredCount === 0) {
    throw new HttpDefinitionError(`Controller "${options.controllerName}" declares no routes.`);
  }
  return routes;
}
