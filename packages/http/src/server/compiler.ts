// @sunxjs/transform-ignore
import type { Server } from "bun";
import { findClassProviderModules, indexClassProviderModules } from "@sunxjs/core";
import type {
  ClassProviderDescriptor,
  InjectionToken,
  Logger,
  ModuleInput,
  ModuleRef,
  ModuleRegistry,
} from "@sunxjs/core";
import {
  createHandlerInput,
  createRouteContextTemplate,
  RequestContext,
  type CompiledTrustedProxies,
} from "../context.ts";
import {
  defaultStatusFor,
  ErrorFilter,
  HttpDefinitionError,
  HttpError,
  isErrorFilterClass,
} from "../errors.ts";
import {
  appliesToRoute,
  composeMiddleware,
  HEALTH_LIVENESS_PATH,
  usesBodyLimit,
  type HealthCheckMiddleware,
  type MiddlewareHandler,
} from "../middleware/index.ts";
import type {
  ControllerEntry,
  GatewayEntry,
  HttpModuleOptions,
  MiddlewareEntry,
  MiddlewareInput,
} from "../module.ts";
import {
  discoverGateway,
  SseStream,
  type GatewayRuntime,
  type GatewaySocketData,
} from "../realtime.ts";
import {
  buildSerializedJsonResponse,
  compileRouteMatcher,
  discoverController,
  getControllerMetadata,
  getGatewayMetadata,
  normalizePrefix,
  normalizeResult,
  prepareResponseHeaders,
  validateRouteMiddleware,
  type CompiledRouteMatcher,
  type DiscoveredRoute,
} from "../routing.ts";
import type { HttpContext, HttpMiddleware, HttpMiddlewareFn, RouteInfo } from "../types.ts";
import {
  assertRouteSchemas,
  compileResponseProcessor,
  compileRouteValidator,
  type ResponseSchemaMode,
  type RouteInput,
} from "../validation/index.ts";
import { isEsClass, isThenable, moduleLabel, structuralPath, tokenName } from "./helpers.ts";
import type { RequestTracker } from "./tracker.ts";
import {
  AUTO_MIDDLEWARE,
  RouteRuntimeRecord,
  TELEMETRY_SOURCE,
  type AutoMiddlewareMeta,
  type RouteRuntime,
} from "./types.ts";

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
  readonly currentErrorFilter: ErrorFilter | undefined;
  readonly mapError: (error: unknown, ctx: HttpContext) => Promise<Response>;
  readonly prepareSse: (
    res: unknown,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ) => unknown;
  readonly trackSse: (
    stream: SseStream,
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
  readonly routeMatcher: CompiledRouteMatcher<RouteRuntime>;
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
 * Plain `HttpMiddlewareFn` functions keep their original reference without an extra wrapper arrow.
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
    if (
      typeof inp === "object" &&
      inp !== null &&
      typeof (inp as Partial<HttpMiddleware>).handle === "function"
    ) {
      out.push(inp as HttpMiddleware);
      continue;
    }
    if (typeof inp === "function") {
      const proto = (inp as { prototype?: { handle?: unknown } }).prototype;
      if (
        !(proto && typeof proto.handle === "function") &&
        !classModules.has(inp as InjectionToken) &&
        !isEsClass(inp)
      ) {
        const fn = inp as HttpMiddlewareFn;
        out.push(
          fn.pathPrefix !== undefined ? { pathPrefix: fn.pathPrefix, handle: fn } : { handle: fn },
        );
        continue;
      }
    }
    let token: InjectionToken<HttpMiddleware>, explicit: ModuleInput | undefined;
    if (typeof inp === "object" && inp !== null && "middleware" in inp) {
      token = (inp as MiddlewareEntry).middleware;
      explicit = (inp as MiddlewareEntry).module;
    } else if (typeof inp === "function" || typeof inp === "string" || typeof inp === "symbol") {
      token = inp as InjectionToken<HttpMiddleware>;
    } else {
      throw new HttpDefinitionError(
        "Middleware entry must be an HttpMiddleware object, function, DI token, or { middleware, module? }.",
      );
    }
    const inst = await modRef(resolveMod(token, explicit, "middleware")).resolve(token);
    if (!inst || typeof (inst as HttpMiddleware).handle !== "function") {
      throw new HttpDefinitionError(`Middleware "${tokenName(token)}" must implement handle().`);
    }
    out.push(inst as HttpMiddleware);
  }
  return out;
}

/**
 * Compiles one discovered controller route into its monomorphic `RouteRuntimeRecord`.
 *
 * Dispatch tier selection:
 * - **Tier 1 (`invokeZero`)**: no middleware, not SSE, no input schema, no async response
 *   validator, and handler ignores `ctx`. Runs even when `timeout > 0` because sync hits never
 *   allocate a context or timer.
 * - **Tier 2 (`fast`)**: no middleware, not SSE, no async response validator (may include sync or
 *   async input schemas via `effectiveInvoke`). Skips `composeMiddleware` and `RequestTracker`
 *   on synchronous hits.
 * - **Tier 3 (`chain`)**: routes with middleware, SSE, or runtime response validation.
 *
 * Async settlement helpers (`catchRespond`, `settleThenableRespond`, `invokeAfterAsyncValidate`)
 * are extracted outside the hot arrow bodies so JSC does not allocate dead lexical environments on
 * synchronous requests.
 */
export function buildRouteRuntime(
  deps: ServerCompileDeps,
  moduleRef: ModuleRef,
  route: DiscoveredRoute,
  mw: readonly HttpMiddleware[],
  timeoutMs: number | undefined,
): RouteRuntime {
  const timeout = route.sse ? 0 : (timeoutMs ?? deps.timeout);
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new HttpDefinitionError("Route timeout must be a non-negative number.");
  const schemas = route.schemas;
  assertRouteSchemas(schemas);
  const hasInputSchema = !!(
    schemas &&
    (schemas.params || schemas.query || schemas.headers || schemas.body)
  );
  const isSse = route.sse;
  const handlerFn = route.handler;
  const zeroArgFn = route.zeroArgHandler;
  const status = route.info.status;
  const defaultStatus = isSse ? 200 : defaultStatusFor(route.info.method);
  const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
  const effectiveResponseMode = schemas?.responseMode ?? deps.responseMode;
  const compiledResponse = compileResponseProcessor(
    schemas?.response,
    effectiveResponseMode,
    status,
    defaultStatus,
    isSse,
  );
  const syncResponseSerializer = compiledResponse?.syncSerializer;
  const asyncResponseProcessor = compiledResponse?.processAndSerialize;
  const compiledValidator = hasInputSchema && schemas ? compileRouteValidator(schemas) : undefined;
  const fast = mw.length === 0 && !isSse && asyncResponseProcessor === undefined;
  let effectiveInvoke: (input: HttpContext) => unknown = handlerFn;
  if (fast && compiledValidator !== undefined) {
    if (zeroArgFn !== undefined) {
      const settleZero = (validated: PromiseLike<RouteInput>): Promise<unknown> =>
        Promise.resolve(validated).then(() => zeroArgFn());
      effectiveInvoke = (ctx) => {
        const validated = compiledValidator(ctx);
        return isThenable(validated) ? settleZero(validated) : zeroArgFn();
      };
    } else {
      const settleInput = (
        validated: PromiseLike<RouteInput>,
        ctx: RequestContext,
      ): Promise<unknown> =>
        Promise.resolve(validated).then((inp) => handlerFn(createHandlerInput(ctx, inp)));
      effectiveInvoke = (ctx) => {
        const validated = compiledValidator(ctx);
        return isThenable(validated)
          ? settleInput(validated, ctx as RequestContext)
          : handlerFn(createHandlerInput(ctx as RequestContext, validated));
      };
    }
  }
  let chain: MiddlewareHandler | undefined;
  if (!fast) {
    const respond = (ctx: HttpContext, res: unknown): Response | Promise<Response> => {
      if (!isSse && res instanceof Response) return res;
      const out = isSse
        ? deps.prepareSse(res, ctx as RequestContext, preparedHeaders?.raw)
        : res instanceof SseStream
          ? deps.trackSse(res, ctx as RequestContext, preparedHeaders?.raw)
          : res;
      if (
        asyncResponseProcessor !== undefined &&
        !(out instanceof Response) &&
        !(out instanceof SseStream)
      ) {
        const resolvedStatus =
          out === null || out === undefined ? (status ?? 204) : (status ?? defaultStatus);
        if (resolvedStatus !== 204 && resolvedStatus !== 304) {
          const serialized = asyncResponseProcessor(out, resolvedStatus, ctx);
          if (isThenable(serialized)) {
            return Promise.resolve(serialized).then((body) =>
              body === null
                ? normalizeResult(out as never, preparedHeaders, status, defaultStatus)
                : buildSerializedJsonResponse(body, resolvedStatus, preparedHeaders),
            );
          }
          if (serialized !== null) {
            return buildSerializedJsonResponse(serialized, resolvedStatus, preparedHeaders);
          }
        }
      }
      return normalizeResult(
        out as never,
        preparedHeaders,
        status,
        defaultStatus,
        syncResponseSerializer,
      );
    };
    const catchRespond = (out: Promise<Response>, ctx: HttpContext): Promise<Response> =>
      out.catch((e) => deps.mapError(e, ctx));
    const finishRespond = (ctx: HttpContext, val: unknown): Response | Promise<Response> => {
      try {
        const out = respond(ctx, val);
        return out instanceof Promise ? catchRespond(out, ctx) : out;
      } catch (e) {
        return deps.mapError(e, ctx);
      }
    };
    const settleThenableRespond = (
      res: PromiseLike<unknown>,
      ctx: HttpContext,
    ): Promise<Response> =>
      Promise.resolve(res).then(
        (v) => finishRespond(ctx, v),
        (e) => deps.mapError(e, ctx),
      );
    if (!hasInputSchema && !isSse) {
      if (zeroArgFn !== undefined) {
        chain = composeMiddleware(mw, (ctx) => {
          try {
            const res = zeroArgFn();
            if (res instanceof Response) return res;
            return isThenable(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
          } catch (e) {
            return deps.mapError(e, ctx);
          }
        });
      } else {
        chain = composeMiddleware(mw, (ctx) => {
          try {
            const res = handlerFn(ctx);
            if (res instanceof Response) return res;
            return isThenable(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
          } catch (e) {
            return deps.mapError(e, ctx);
          }
        });
      }
    } else {
      const invokeAfterAsyncValidate = (
        validated: PromiseLike<RouteInput>,
        ctx: HttpContext,
      ): Promise<unknown> =>
        Promise.resolve(validated).then((inp) =>
          handlerFn(createHandlerInput(ctx as RequestContext, inp)),
        );
      chain = composeMiddleware(mw, (ctx) => {
        try {
          let res: unknown;
          if (compiledValidator !== undefined) {
            const validated = compiledValidator(ctx);
            res = isThenable(validated)
              ? invokeAfterAsyncValidate(validated, ctx)
              : handlerFn(createHandlerInput(ctx as RequestContext, validated));
          } else {
            res = handlerFn(ctx);
          }
          return isThenable(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
        } catch (e) {
          return deps.mapError(e, ctx);
        }
      });
    }
  }
  const liveTpl = createRouteContextTemplate(
    route.info,
    route.info.method,
    route.info.path,
    moduleRef,
    deps.serverRef,
    deps.trustedProxies,
    route.info.method === "GET",
    deps.tracker,
  );
  return new RouteRuntimeRecord(
    route.info,
    timeout,
    moduleRef,
    preparedHeaders,
    status,
    defaultStatus,
    syncResponseSerializer,
    chain,
    effectiveInvoke,
    fast && !hasInputSchema ? zeroArgFn : undefined,
    fast,
    !fast && usesBodyLimit(mw),
    liveTpl,
  );
}

/**
 * Discovers controllers, gateways, and middlewares across configured modules, validates structural
 * route/gateway uniqueness, and compiles the Segment Trie matcher and per-route runtimes.
 *
 * Middleware execution order (outside-in):
 * `telemetry -> explicit global -> auto-mounted (sorted by order) -> controller entry -> @Controller -> @Route`.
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
    typeof x === "object" && x !== null ? x : { controller: x },
  );
  const gatewayEntries: GatewayEntry[] = (deps.options.gateways ?? []).map((x) =>
    typeof x === "object" && x !== null ? x : { gateway: x },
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
    if (typeof inp === "function" || typeof inp === "string" || typeof inp === "symbol") {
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
    if (!inst || typeof (inst as HttpMiddleware).handle !== "function") continue;
    const mwInst = inst as HttpMiddleware;
    if (explicitSet.has(mwInst)) continue;
    const instMeta = Object.getOwnPropertyDescriptor(mwInst, AUTO_MIDDLEWARE)?.value as
      Partial<AutoMiddlewareMeta> | undefined;
    if (instMeta?.enabled === false) continue;
    explicitSet.add(mwInst);
    const order =
      typeof instMeta?.order === "number"
        ? instMeta.order
        : typeof classMeta.order === "number"
          ? classMeta.order
          : 1000;
    autoCandidates.push({ mw: mwInst, order });
  }
  autoCandidates.sort((a, b) => a.order - b.order);
  const globalMw = [...dedupedTelemetryMw, ...explicitGlobalMw, ...autoCandidates.map((c) => c.mw)];
  let drainAllowedPaths: Set<string> | undefined;
  for (const mw of globalMw) {
    const lp = (mw as HealthCheckMiddleware)[HEALTH_LIVENESS_PATH];
    if (typeof lp === "string" && lp) (drainAllowedPaths ??= new Set()).add(normalizePrefix(lp));
  }

  const runtimes: RouteRuntime[] = [];
  const routeKeys = new Map<string, RouteInfo>();
  const routeStruct = new Set<string>();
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
        throw new HttpDefinitionError(
          dup.path === route.info.path
            ? `Route collision: ${ex} is declared by ${dup.controller}.${dup.handler} and ${name}.${route.info.handler}.`
            : `Route collision: ${ex} conflicts with ${dup.method} ${dup.path} (declared by ${dup.controller}.${dup.handler} and ${name}.${route.info.handler}).`,
        );
      }
      routeKeys.set(sk, route.info);
      routeStruct.add(sp);
      const routeMw = route.methodMiddleware.length
        ? [...baseMw, ...(await mwFor(route.methodMiddleware))]
        : baseMw;
      validateRouteMiddleware(route.info, routeMw);
      runtimes.push(
        buildRouteRuntime(
          deps,
          ref,
          route,
          routeMw.filter((m) => appliesToRoute(m, route.info.method, route.info.path)),
          route.timeoutMs,
        ),
      );
    }
  }

  const gateways: GatewayRuntime[] = [];
  const gwPaths = new Set<string>();
  for (const entry of gatewayEntries) {
    const ref = modRef(resolveMod(entry.gateway, entry.module, "gateway"));
    const inst = await ref.resolve(entry.gateway);
    if (!inst || typeof inst !== "object")
      throw new HttpDefinitionError("Gateway must resolve to an object.");
    const gw = discoverGateway(inst, tokenName(entry.gateway), ref, ref.name);
    const sp = structuralPath(gw.path);
    if (gwPaths.has(sp)) throw new HttpDefinitionError(`Gateway path collision: ${gw.path}.`);
    if (routeStruct.has(sp))
      throw new HttpDefinitionError(`Gateway path ${gw.path} conflicts with an HTTP route.`);
    gwPaths.add(sp);
    gateways.push(gw);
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
  const unmatchedChain =
    globalMw.length === 0 && deps.options.onError === undefined
      ? undefined
      : composeMiddleware(globalMw, (ctx) => deps.mapError(new HttpError(404, "Not Found"), ctx));
  return {
    errorFilter,
    drainAllowedPaths,
    fallbackModuleRef,
    unmatchedBodyLimit,
    unmatchedChain,
    routes: Object.freeze(runtimes.map((r) => r.info)),
    runtimes: Object.freeze(runtimes),
    gatewayRuntimes: Object.freeze(gateways),
    routeMatcher: compileRouteMatcher(runtimes),
  };
}
