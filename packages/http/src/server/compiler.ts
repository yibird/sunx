// @sunxjs/transform-ignore
import type { Server } from "bun";
import { findClassProviderModules, indexClassProviderModules } from "@sunxjs/core";
import {
  isArray,
  isFunc,
  isNonEmptyString,
  isNumber,
  isObject,
  isString,
  isSymbol,
  moduleLabel,
} from "@sunxjs/core/internal";
import type {
  ClassProviderDescriptor,
  InjectionToken,
  Logger,
  ModuleInput,
  ModuleRef,
  ModuleRegistry,
} from "@sunxjs/core";
import type { CompiledTrustedProxies, RequestContext } from "../context/index.ts";
import { getControllerMetadata, validateRouteMiddleware } from "../decorators/index.ts";
import {
  ErrorFilter,
  HttpDefinitionError,
  HttpError,
  isErrorFilterClass,
} from "../errors/index.ts";
import {
  appliesToRequest,
  appliesToRoute,
  composeMiddleware,
  usesBodyLimit,
  type MiddlewareHandler,
} from "../middleware/index.ts";
import type {
  ControllerEntry,
  HttpModuleOptions,
  MiddlewareEntry,
  MiddlewareInput,
} from "../module.ts";
import { discoverController } from "../routing/discovery.ts";
import { normalizePrefix } from "../routing/path.ts";
import type { SessionManager } from "../session/index.ts";
import type { TrackedStream } from "../sse/runtime.ts";
import type {
  HttpContext,
  RegisteredMiddleware as HttpMiddleware,
  RegisteredMiddlewareFn,
  RouteInfo,
} from "../types.ts";
import type { ResponseSchemaMode } from "../validation/types.ts";
import { getGatewayMetadata } from "../ws/decorator.ts";
import type { GatewayEntry, GatewayRuntime, GatewaySocketData } from "../ws/types.ts";
import {
  buildRouteRuntime,
  compileStaticRouteEntry,
  loadValidationHelpers,
  type LazyValidationHelpers,
} from "./route-compiler.ts";
import type { RequestTracker } from "./tracker.ts";
import type { PoolRegistry } from "./pool-registry.ts";
import {
  AUTO_MIDDLEWARE,
  TELEMETRY_SOURCE,
  type AutoMiddlewareMeta,
  type RouteRuntime,
} from "./types.ts";
import { isEsClass, structuralPath, tokenName } from "./utils.ts";

/** Dependencies supplied by `HttpServer` during one-time boot compilation. */
export interface ServerCompileDeps {
  readonly options: HttpModuleOptions;
  readonly modules: ModuleRegistry;
  readonly logger: Logger;
  readonly ownerModule: ModuleInput | undefined;
  readonly prefix: string | undefined;
  readonly trustedProxies: CompiledTrustedProxies;
  readonly timeout: number;
  readonly responseMode: ResponseSchemaMode;
  readonly extraMiddleware: readonly MiddlewareInput[];
  readonly telemetryMiddleware: readonly HttpMiddleware[];
  readonly serverRef: { current: Server<GatewaySocketData> | undefined };
  readonly tracker: RequestTracker<RequestContext>;
  readonly pools: PoolRegistry;
  readonly sessionManager: SessionManager;
  readonly currentErrorFilter: ErrorFilter | undefined;
  readonly mapError: (error: unknown, ctx: HttpContext) => Response | Promise<Response>;
  readonly trackStream: (
    stream: TrackedStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ) => Response;
}

/** Immutable compiled runtime snapshot installed atomically on `HttpServer`. */
export interface ServerCompileResult {
  readonly errorFilter: ErrorFilter;
  readonly drainAllowedPaths: Set<string> | undefined;
  readonly fallbackModuleRef: ModuleRef | undefined;
  readonly unmatchedBodyLimit: boolean;
  readonly unmatchedChain: MiddlewareHandler | undefined;
  readonly routes: readonly RouteInfo[];
  readonly runtimes: readonly RouteRuntime[];
  readonly gatewayRuntimes: readonly GatewayRuntime[];
}

/**
 * Resolves the configured `onError` `ErrorFilter` class from the DI container, or lazily creates
 * the default `ErrorFilter` when none is supplied.
 */
export async function resolveErrorFilter(
  deps: ServerCompileDeps,
  cps: readonly ClassProviderDescriptor[],
): Promise<ErrorFilter> {
  const h = deps.options.onError;
  if (h === undefined) return deps.currentErrorFilter ?? new ErrorFilter(deps.logger);
  if (!isErrorFilterClass(h))
    throw new HttpDefinitionError(
      "onError must be an ErrorFilter class registered as a class Provider.",
    );
  const mods = findClassProviderModules(cps, h, { matchConstructor: true });
  const label = h.name || "<anonymous>";
  if (!mods.length)
    throw new HttpDefinitionError(
      `onError filter "${label}" must be registered as a class Provider in an imported module.`,
    );
  if (mods.length > 1)
    throw new HttpDefinitionError(
      `Ambiguous module for onError filter "${label}": declared in ${mods.map(moduleLabel).join(", ")}. Register it in exactly one module.`,
    );
  const desc =
    cps.find((c) => c.module === mods[0] && c.token === h) ??
    cps.find((c) => c.module === mods[0] && c.ctor === h)!;
  const inst = await deps.modules.module(desc.module).resolve(desc.token);
  if (!(inst instanceof ErrorFilter))
    throw new HttpDefinitionError(
      `onError filter "${label}" must resolve to an ErrorFilter instance.`,
    );
  return inst;
}

/**
 * Resolves a list of middleware declarations (instances, plain functions, DI tokens, or
 * `{ middleware, module? }` descriptors) into executable `HttpMiddleware` objects.
 */
export async function resolveMiddleware(
  modRef: (d: ModuleInput) => ModuleRef,
  resolveMod: (t: InjectionToken, e: ModuleInput | undefined, r: string) => ModuleInput,
  classModules: ReadonlyMap<InjectionToken, readonly ModuleInput[]>,
  inputs: readonly MiddlewareInput[] | undefined,
): Promise<HttpMiddleware[]> {
  if (!inputs?.length) return [];
  const out: HttpMiddleware[] = [];
  for (const inp of inputs) {
    if (isObject(inp) && isFunc((inp as Partial<HttpMiddleware>).handle)) {
      out.push(inp as HttpMiddleware);
      continue;
    }
    if (isFunc(inp)) {
      const proto = (inp as { prototype?: { handle?: unknown } }).prototype;
      if (
        !(proto && isFunc(proto.handle)) &&
        !classModules.has(inp as InjectionToken) &&
        !isEsClass(inp)
      ) {
        const fn = inp as RegisteredMiddlewareFn;
        const metadata = {
          name: fn.name,
          pathPrefix: fn.pathPrefix,
          matchMethods: fn.matchMethods,
          matchPaths: fn.matchPaths,
          drainExemptPaths: fn.drainExemptPaths,
          captureTransportBodyLength: fn.captureTransportBodyLength,
        };
        out.push(
          fn.sync
            ? { ...metadata, sync: true, handle: fn }
            : { ...metadata, sync: fn.sync, handle: fn },
        );
        continue;
      }
    }
    let token: InjectionToken<HttpMiddleware>, explicit: ModuleInput | undefined;
    if (isObject(inp) && "middleware" in inp) {
      token = (inp as MiddlewareEntry).middleware;
      explicit = (inp as MiddlewareEntry).module;
    } else if (isFunc(inp) || isString(inp) || isSymbol(inp)) {
      token = inp as InjectionToken<HttpMiddleware>;
    } else {
      throw new HttpDefinitionError(
        "Middleware entry must be an HttpMiddleware object, function, DI token, or { middleware, module? }.",
      );
    }
    const inst = await modRef(resolveMod(token, explicit, "middleware")).resolve(token);
    if (!inst || !isFunc((inst as HttpMiddleware).handle)) {
      throw new HttpDefinitionError(`Middleware "${tokenName(token)}" must implement handle().`);
    }
    out.push(inst as HttpMiddleware);
  }
  return out;
}

/**
 * Discovers controllers, gateways, and middlewares across configured modules, validates structural
 * route/gateway uniqueness, and compiles the Segment Trie matcher and per-route runtimes.
 */
export async function compileHttpServer(deps: ServerCompileDeps): Promise<ServerCompileResult> {
  const refs = new Map<ModuleInput, ModuleRef>();
  const modRef = (def: ModuleInput): ModuleRef => {
    let r = refs.get(def);
    if (!r) refs.set(def, (r = deps.modules.module(def)));
    return r;
  };
  for (const mod of deps.options.modules ?? []) {
    try {
      modRef(mod);
    } catch (cause) {
      throw new HttpDefinitionError(
        `HttpModuleOptions.modules contains "${moduleLabel(mod)}", which is not part of the application graph. Import it in the root module or add it to HttpModuleOptions.imports.`,
        { cause },
      );
    }
  }
  const classProviders = deps.modules.classProviders();
  const errorFilter = await resolveErrorFilter(deps, classProviders);
  const classModules = indexClassProviderModules(classProviders);
  const resolveMod = (
    token: InjectionToken,
    explicit: ModuleInput | undefined,
    role: string,
  ): ModuleInput => {
    if (explicit !== undefined) return explicit;
    const list = classModules.get(token);
    if (!list?.length) {
      throw new HttpDefinitionError(
        `Cannot infer module for ${role} "${tokenName(token)}"; declare it as a class Provider or pass an explicit module.`,
      );
    }
    if (list.length > 1) {
      throw new HttpDefinitionError(
        `Ambiguous module for ${role} "${tokenName(token)}": declared in ${list.map(moduleLabel).join(", ")}. Pass an explicit module.`,
      );
    }
    return list[0]!;
  };

  const controllers: ControllerEntry[] = (deps.options.controllers ?? []).map((x) =>
    isObject(x) && "controller" in x ? x : { controller: x },
  );
  const gatewayEntries: GatewayEntry[] = (deps.options.gateways ?? []).map((x) =>
    isObject(x) && "gateway" in x ? x : { gateway: x },
  );
  const scanAll =
    deps.options.modules === undefined &&
    deps.options.controllers === undefined &&
    deps.options.gateways === undefined;
  const discMods = scanAll ? undefined : new Set(deps.options.modules ?? []);
  if (scanAll || discMods!.size > 0) {
    const seenC = new Set(controllers.map((e) => e.controller));
    const seenG = new Set(gatewayEntries.map((e) => e.gateway));
    for (const d of classProviders) {
      if (discMods !== undefined && !discMods.has(d.module)) continue;
      const tok = d.token as InjectionToken<object>;
      if (!seenC.has(tok) && getControllerMetadata(d.ctor)) {
        seenC.add(tok);
        controllers.push(scanAll ? { controller: tok } : { controller: tok, module: d.module });
      }
      if (!seenG.has(tok) && getGatewayMetadata(d.ctor)) {
        seenG.add(tok);
        gatewayEntries.push(scanAll ? { gateway: tok } : { gateway: tok, module: d.module });
      }
    }
  }

  const mwFor = (list: readonly MiddlewareInput[] | undefined) =>
    resolveMiddleware(modRef, resolveMod, classModules, list);
  const explicitGlobalInputs = [...(deps.options.middleware ?? []), ...deps.extraMiddleware];
  const explicitGlobalMw = await mwFor(explicitGlobalInputs);
  const explicitSet = new Set<HttpMiddleware>(explicitGlobalMw);
  const explicitSources = new Set<unknown>();
  for (const mw of explicitGlobalMw) {
    const source = (mw as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) explicitSources.add(source);
  }
  const dedupedTelemetryMw = deps.telemetryMiddleware.filter((mw) => {
    if (explicitSet.has(mw)) return false;
    const source = (mw as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    return source === undefined || !explicitSources.has(source);
  });
  const explicitTokens = new Set<InjectionToken>();
  for (const inp of explicitGlobalInputs) {
    if (isFunc(inp) || isString(inp) || isSymbol(inp)) {
      explicitTokens.add(inp as InjectionToken);
    } else if (inp && typeof inp === "object" && "middleware" in inp) {
      explicitTokens.add((inp as MiddlewareEntry).middleware);
    }
  }
  const autoCandidates: Array<{ readonly mw: HttpMiddleware; readonly order: number }> = [];
  for (const d of classProviders) {
    const classMeta = Object.getOwnPropertyDescriptor(d.ctor, AUTO_MIDDLEWARE)?.value as
      Partial<AutoMiddlewareMeta> | undefined;
    if (!classMeta || typeof classMeta !== "object" || classMeta.enabled !== true) continue;
    if (explicitTokens.has(d.token) || explicitTokens.has(d.ctor as InjectionToken)) continue;
    const inst = await modRef(d.module).resolve(d.token);
    if (!inst || !isFunc((inst as HttpMiddleware).handle)) continue;
    const mwInst = inst as HttpMiddleware;
    if (explicitSet.has(mwInst)) continue;
    const instMeta = Object.getOwnPropertyDescriptor(mwInst, AUTO_MIDDLEWARE)?.value as
      Partial<AutoMiddlewareMeta> | undefined;
    if (instMeta?.enabled === false) continue;
    explicitSet.add(mwInst);
    const order = isNumber(instMeta?.order)
      ? instMeta.order
      : isNumber(classMeta.order)
        ? classMeta.order
        : 1000;
    autoCandidates.push({ mw: mwInst, order });
  }
  autoCandidates.sort((a, b) => a.order - b.order);
  const sessionHook = deps.sessionManager.lifecycleHook;
  const globalMw = [
    ...dedupedTelemetryMw,
    ...(sessionHook ? [sessionHook] : []),
    ...explicitGlobalMw,
    ...autoCandidates.map((c) => c.mw),
  ];
  let drainAllowedPaths: Set<string> | undefined;
  for (const mw of globalMw) {
    const exempt = mw.drainExemptPaths;
    if (isArray(exempt)) {
      for (const p of exempt) {
        if (isString(p) && p) {
          (drainAllowedPaths ??= new Set()).add(normalizePrefix(p));
        }
      }
    }
  }

  const runtimes: RouteRuntime[] = [];
  const routeKeys = new Map<string, RouteInfo>();
  const routeStruct = gatewayEntries.length ? new Set<string>() : undefined;
  let validationHelpers: LazyValidationHelpers | undefined;
  for (const entry of controllers) {
    const ref = modRef(resolveMod(entry.controller, entry.module, "controller"));
    const ctrl = await ref.resolve(entry.controller);
    if (!ctrl || typeof ctrl !== "object")
      throw new HttpDefinitionError("Controller must resolve to an object.");
    const entryMw = await mwFor(entry.middleware);
    const name = tokenName(entry.controller);
    const discovered = discoverController(ctrl, {
      controllerName: name,
      moduleName: ref.name,
      prefix: deps.prefix,
    });
    const classMw = discovered[0]?.classMiddleware.length
      ? await mwFor(discovered[0].classMiddleware)
      : [];
    const baseMw = [...globalMw, ...entryMw, ...classMw];
    for (const route of discovered) {
      const sp = structuralPath(route.info.path);
      const sk = `${route.info.method} ${sp}`;
      const dup = routeKeys.get(sk);
      if (dup) {
        const ex = `${route.info.method} ${route.info.path}`;
        const owners = `${dup.controller}.${dup.handler} (${dup.module}) and ${name}.${route.info.handler} (${route.info.module})`;
        throw new HttpDefinitionError(
          dup.path === route.info.path
            ? `Route collision: ${ex} is declared by ${owners}. Check for duplicate registration.`
            : `Route collision: ${ex} conflicts with ${dup.method} ${dup.path} (declared by ${owners}). Parameter names do not distinguish routes.`,
        );
      }
      routeKeys.set(sk, route.info);
      routeStruct?.add(sp);
      const routeMw = route.methodMiddleware.length
        ? [...baseMw, ...(await mwFor(route.methodMiddleware))]
        : baseMw;
      validateRouteMiddleware(route.info, routeMw);
      // Reuse the original list unless at least one middleware is excluded.
      let matched: HttpMiddleware[] | undefined;
      for (let i = 0; i < routeMw.length; i++) {
        const m = routeMw[i]!;
        if (!appliesToRoute(m, route.info.method, route.info.path, route.info))
          matched ??= routeMw.slice(0, i);
        else matched?.push(m);
      }
      if (route.schemas !== undefined && validationHelpers === undefined) {
        validationHelpers = await loadValidationHelpers();
      }
      const runtime = buildRouteRuntime(
        deps,
        ref,
        route,
        matched ?? routeMw,
        route.timeout,
        validationHelpers,
      );
      if (
        route.schemas?.static === true &&
        runtime.fast &&
        runtime.directZero &&
        deps.options.onSettled === undefined
      ) {
        runtime.staticEntry = await compileStaticRouteEntry(route, runtime);
      }
      runtimes.push(runtime);
    }
  }

  const gateways: GatewayRuntime[] = [];
  if (gatewayEntries.length > 0) {
    const { discoverGateway } = await import("../ws/discovery.ts");
    const gwPaths = new Set<string>();
    for (const entry of gatewayEntries) {
      const ref = modRef(resolveMod(entry.gateway, entry.module, "gateway"));
      const inst = await ref.resolve(entry.gateway);
      if (!inst || typeof inst !== "object")
        throw new HttpDefinitionError("Gateway must resolve to an object.");
      const gw = discoverGateway(inst, tokenName(entry.gateway), ref, ref.name);
      const sp = structuralPath(gw.path);
      if (gwPaths.has(sp)) throw new HttpDefinitionError(`Gateway path collision: ${gw.path}.`);
      if (routeStruct?.has(sp))
        throw new HttpDefinitionError(`Gateway path ${gw.path} conflicts with an HTTP route.`);
      gwPaths.add(sp);
      gateways.push(gw);
    }
  }

  let fb: ModuleRef | undefined;
  if (deps.ownerModule !== undefined) {
    try {
      fb = modRef(deps.ownerModule);
    } catch {
      /* standalone */
    }
  }
  const fallbackModuleRef = fb ?? refs.values().next().value;
  const unmatchedBodyLimit = usesBodyLimit(globalMw);
  // Honor pathPrefix / matchPaths / matchMethods on unmatched requests (e.g. /graphql, /rpc, proxy)
  // so route-scoped middlewares (like webhooks) never intercept unrelated unmatched paths.
  const unmatchedMw = globalMw.map((mw): HttpMiddleware => {
    if (
      !isNonEmptyString(mw.pathPrefix) &&
      mw.matchPaths === undefined &&
      mw.matchMethods === undefined
    ) {
      return mw;
    }
    return {
      handle(ctx, next) {
        if (!appliesToRequest(mw, ctx.method, ctx.path)) return next();
        return mw.handle(ctx, next);
      },
    };
  });
  const unmatchedChain =
    unmatchedMw.length === 0 && deps.options.onError === undefined
      ? undefined
      : composeMiddleware(
          unmatchedMw,
          (ctx) => deps.mapError(new HttpError(404, "Not Found"), ctx),
          {
            maxSize: deps.pools.maxPerRoute,
            registry: deps.pools,
          },
        );
  return {
    errorFilter,
    drainAllowedPaths,
    fallbackModuleRef,
    unmatchedBodyLimit,
    unmatchedChain,
    routes: Object.freeze(runtimes.map((r) => r.info)),
    runtimes,
    gatewayRuntimes: gateways,
  };
}
