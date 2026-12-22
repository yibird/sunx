// @sunxjs/transform-ignore
import {
  getClassMetadata,
  getClassMiddleware,
  getControllerMetadata,
  getMethodMetadata,
  getMethodMiddleware,
  getRouteMetadata,
  registerControllerDescriber,
} from "../decorators/metadata.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import type { MiddlewareInput } from "../module.ts";
import type { MetadataKey, ReadonlyMetadataMap, RouteInfo } from "../types.ts";
import { assertRouteSchemas, inputJsonSchemaReport } from "../validation/index.ts";
import { joinRoutePath, normalizePrefix } from "./path.ts";
import type { DiscoverControllerOptions, DiscoveredRoute } from "./types.ts";

/** 可选标记：显式声明无参控制器方法不读取 `HttpContext`（兼容 `bun compile --no-compile-function-source`）。 */
export const ELIDE_CONTEXT_METADATA = Symbol.for("sunx:http:elide-context");

const ZERO_ARG_SIG = /^(?:async\s+)?(?:function(?:\s*\*)?\s*[\w$]*|\*?\s*[\w$]+)?\s*\(\s*\)/;
const COMPUTED_PREFIX = /^(?:async\s+)?\*?\s*\[/;
const EMPTY_PARENS_PREFIX = /^\s*\(\s*\)/;
const ARGUMENTS_RE = /\barguments\b/;

function skipBalancedBracket(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src.charCodeAt(i);
    if (ch === 34 || ch === 39 || ch === 96) {
      for (i++; i < src.length; i++) {
        const c = src.charCodeAt(i);
        if (c === 92) {
          i++;
          continue;
        }
        if (c === ch) break;
      }
      continue;
    }
    if (ch === 91) depth++;
    else if (ch === 93 && --depth === 0) return i + 1;
  }
  return -1;
}

function hasZeroArgSignature(src: string): boolean {
  if (ZERO_ARG_SIG.test(src)) return true;
  if (!COMPUTED_PREFIX.test(src)) return false;
  const bracketIdx = src.indexOf("[");
  const after = skipBalancedBracket(src, bracketIdx);
  return after !== -1 && EMPTY_PARENS_PREFIX.test(src.slice(after));
}

export const canElideContext = (fn: Function): boolean => {
  if (Object.getOwnPropertyDescriptor(fn, ELIDE_CONTEXT_METADATA)?.value === true) return true;
  if (fn.length !== 0) return false;
  const src = String(Function.prototype.toString.call(fn));
  if (src.includes("[native code]")) return false;
  return hasZeroArgSignature(src) && !ARGUMENTS_RE.test(src);
};

export function discoverController(
  controller: object,
  options: DiscoverControllerOptions,
): readonly DiscoveredRoute[] {
  const type = controller.constructor as Function;
  const meta = getControllerMetadata(type);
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
    for (const [k, v] of getClassMetadata(ctor)) classMeta.set(k, v);
    classMwList.push(...getClassMiddleware(ctor));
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
      const r = getRouteMetadata(method);
      if (!r) continue;
      declared++;
      if (meta.includes.length > 0 || meta.excludes.length > 0) {
        const rel = normalizePrefix(r.path);
        if (
          meta.includes.length > 0 &&
          !meta.includes.some((x) =>
            x.kind === "handler" ? r.handlerName === x.handler : rel === x.path,
          )
        ) {
          continue;
        }
        if (
          meta.excludes.length > 0 &&
          meta.excludes.some((x) =>
            x.kind === "handler" ? r.handlerName === x.handler : rel === x.path,
          )
        ) {
          continue;
        }
      }
      const metadata = new Map<MetadataKey, unknown>(classMeta);
      for (const [k, v] of getMethodMetadata(method)) metadata.set(k, v);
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
        methodMiddleware: getMethodMiddleware(method),
      });
    }
  }
  if (declared === 0) {
    throw new HttpDefinitionError(`Controller "${options.controllerName}" declares no routes.`);
  }
  return discovered;
}

registerControllerDescriber((ctor: Function, moduleName?: string) =>
  Object.freeze(
    discoverController(Object.create(ctor.prototype) as object, {
      controllerName: ctor.name || "<anonymous>",
      moduleName: moduleName ?? "<anonymous>",
    }).map((r) => r.info),
  ),
);
