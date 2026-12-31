// @sunxjs/transform-ignore
import type { BunRequest, Server } from "bun";
import type { ApplicationLifecycle, Logger, ModuleInput, ModuleRegistry } from "@sunxjs/core";
import type { CompiledTrustedProxies, RequestContext } from "../context/index.ts";
import { HttpDefinitionError, HttpShutdownTimeoutError } from "../errors/index.ts";
import { extractPathname } from "../middleware/index.ts";
import type { HttpModuleOptions, MiddlewareInput } from "../module.ts";
import {
  compileRouteMatcher,
  lastMatchedParams,
  matchRouteFast,
  type CompiledRouteMatcher,
} from "../routing/matcher.ts";
import type { SessionManager } from "../session/index.ts";
import { StreamRegistry, type TrackedStream } from "../sse/runtime.ts";
import type { HttpMethod, RegisteredMiddleware as HttpMiddleware, RouteInfo } from "../types.ts";
import type { ResponseSchemaMode } from "../validation/types.ts";
import type { WebSocketPubSubAdapter } from "../ws/pubsub.ts";
import type { WebSocketRuntime } from "../ws/runtime.ts";
import type { GatewayRuntime, GatewaySocketData } from "../ws/types.ts";
import { compileHttpServer } from "./compiler.ts";
import { HttpDispatcher } from "./dispatch.ts";
import { nativeRoutes } from "./native-routes.ts";
import { parseHttpServerOptions } from "./options.ts";
import { DEFAULT_SHARED_LOW_WATER, PoolRegistry } from "./pool-registry.ts";
import { RequestSettlement } from "./settlement.ts";
import { RequestTracker } from "./tracker.ts";
import {
  ATTACH_HTTP_APP,
  TELEMETRY_ATTACH,
  TELEMETRY_KIND,
  TELEMETRY_SOURCE,
  type BunRouteHandler,
  type HttpServerSettings,
  type HttpServerState,
  type InjectRequestOptions,
  type RouteInspection,
  type RouteRuntime,
} from "./types.ts";
import { checkPort, toInjectRequest } from "./utils.ts";
import { isBoolean, isFunc, isPromise } from "@sunxjs/core/internal";

function toPubSubPayload(data: string | ArrayBufferView | ArrayBuffer): string | Uint8Array {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
}

/**
 * Bun-native HTTP & WebSocket server hosting `@sunxjs/http` routes, middleware, SSE, and gateways.
 *
 * Delegates option validation (`./options.ts`), boot/route compilation (`./compiler.ts`, `./route-compiler.ts`),
 * hot-path route dispatch (`./dispatch.ts`), pooled async/timeout settlement (`./settlement.ts`),
 * request tracking (`./tracker.ts`), SSE tracking (`../sse/runtime.ts`), and WebSocket lifecycle (`../ws/runtime.ts`).
 */
export class HttpServer {
  readonly #options: HttpModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #logger: Logger;
  readonly #ownerModule: ModuleInput | undefined;
  readonly #prefix: string | undefined;
  readonly #trustedProxies: CompiledTrustedProxies;
  readonly #timeout: number;
  readonly #responseMode: ResponseSchemaMode;
  #logRoutes: boolean;
  #banner: boolean;
  readonly #drainDelay: number;
  readonly #shutdownTimeout: number;
  readonly #tracker = new RequestTracker<RequestContext>();
  readonly #pools: PoolRegistry;
  readonly #sessionManager: SessionManager;
  readonly #wsPubSub: WebSocketPubSubAdapter | undefined;
  readonly #nodeId = crypto.randomUUID();
  #wsPubSubUnsubscribe: (() => void | Promise<void>) | undefined;
  readonly #settle: RequestSettlement;
  readonly #dispatcher: HttpDispatcher;
  #websocket: WebSocketRuntime | undefined;
  #streams: StreamRegistry | undefined;
  readonly #extraMiddleware: MiddlewareInput[] = [];
  readonly #telemetryMiddleware: HttpMiddleware[] = [];
  #telemetrySources: Set<unknown> | undefined;
  readonly #serverRef: { current: Server<GatewaySocketData> | undefined } = { current: undefined };
  #server: Server<GatewaySocketData> | undefined;
  #state: HttpServerState = "idle";
  #starting: Promise<void> | undefined;
  #compiling: Promise<void> | undefined;
  #compiled = false;
  #drainRequested = false;
  #routes: readonly RouteInfo[] = [];
  #runtimes: readonly RouteRuntime[] = [];
  #gatewayRuntimes: readonly GatewayRuntime[] = [];
  #nativeRouteTable: Record<string, Record<string, BunRouteHandler | Response>> | undefined =
    undefined;
  #staticNativeRoutes:
    | Array<{
        readonly path: string;
        readonly method: HttpMethod;
        readonly handler: BunRouteHandler;
        readonly route: RouteRuntime;
      }>
    | undefined = undefined;
  #routeMatcher: CompiledRouteMatcher<RouteRuntime> | undefined = undefined;
  #lastStaticUrl: string | undefined = undefined;
  #lastStaticMethod: string | undefined = undefined;
  #lastStaticPath: string | undefined = undefined;
  #lastStaticRoute: RouteRuntime | undefined = undefined;
  #shutdown: Promise<void> | undefined;
  #disposal: Promise<void> | undefined;
  #url: string | undefined;
  #port: number | undefined;
  #requestedPort: number;
  #app: unknown = undefined;
  #closeApp: (() => Promise<void>) | undefined = undefined;

  constructor(
    options: HttpModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    ownerModule?: ModuleInput,
    private readonly lifecycle?: ApplicationLifecycle,
  ) {
    const parsed = parseHttpServerOptions(options);
    this.#options = options;
    this.#modules = modules;
    this.#logger = logger;
    this.#ownerModule = ownerModule;
    this.#requestedPort = parsed.requestedPort;
    this.#prefix = parsed.prefix;
    this.#trustedProxies = parsed.trustedProxies;
    this.#timeout = parsed.timeout;
    this.#responseMode = parsed.responseMode;
    this.#logRoutes = parsed.logRoutes;
    this.#banner = parsed.banner;
    this.#drainDelay = parsed.drainDelay;
    this.#shutdownTimeout = parsed.shutdownTimeout;
    this.#sessionManager = parsed.sessionManager;
    this.#wsPubSub = parsed.wsPubSub;
    this.#pools = new PoolRegistry(parsed.pool);
    this.#pools.register((keep) => this.#tracker.shrinkFreePool(keep), DEFAULT_SHARED_LOW_WATER);
    this.#settle = new RequestSettlement(logger, this.#tracker, (stream, ctx, headers) =>
      this.#trackStream(stream, ctx, headers),
    );
    this.#pools.register((keep) => this.#settle.shrinkFreePool(keep), DEFAULT_SHARED_LOW_WATER);
    this.#dispatcher = new HttpDispatcher(
      options,
      this.#trustedProxies,
      this.#timeout,
      this.#tracker,
      this.#pools,
      this.#sessionManager,
      this.#settle,
      this.#serverRef,
    );
  }

  get [TELEMETRY_KIND](): string {
    return "http";
  }
  get app(): unknown {
    return this.#app;
  }
  /** @internal Used by `HttpFactory.create()` to attach app handle & idempotent `close()`. */
  [ATTACH_HTTP_APP](app: unknown, close: () => Promise<void>): void {
    this.#app = app;
    this.#closeApp = close;
  }
  close(): Promise<void> {
    return this.#closeApp !== undefined ? this.#closeApp() : this.dispose();
  }

  get requestedPort(): number {
    return this.#requestedPort;
  }
  get logRoutes(): boolean {
    return this.#logRoutes;
  }
  get banner(): boolean {
    return this.#banner;
  }
  get state(): HttpServerState {
    return this.#state;
  }
  get draining(): boolean {
    return this.#state === "draining";
  }
  get url(): string | undefined {
    return this.#url;
  }
  get port(): number | undefined {
    return this.#port;
  }
  get prefix(): string | undefined {
    return this.#prefix;
  }
  get routes(): readonly RouteInfo[] {
    return this.#routes;
  }
  get gatewayPaths(): readonly string[] {
    return this.#gatewayRuntimes.map((g) => g.path);
  }
  get activeRequests(): number {
    return this.#tracker.size;
  }

  /** Manually trims all shared and per-route freelist pools to `lowWater` (or configured default). */
  shrinkPools(lowWater?: number): void {
    this.#pools.shrinkAll(lowWater);
  }

  /** Returns diagnostic inspection metadata (including dispatch tier) for all compiled routes. */
  inspectRoutes(): readonly RouteInspection[] {
    return this.#runtimes.map((rt) => ({
      method: rt.info.method,
      path: rt.info.path,
      controller: rt.info.controller,
      handler: rt.info.handler,
      sse: rt.info.sse,
      tier:
        rt.staticEntry !== undefined
          ? "static"
          : rt.fast
            ? rt.invokeZero !== undefined
              ? "tier1"
              : "tier2"
            : "tier3",
      middlewareCount: rt.middlewares?.length ?? 0,
      timeout: rt.timeout,
      hasValidation: rt.info.jsonSchema !== undefined || rt.info.response !== undefined,
    }));
  }

  use(...middlewares: readonly MiddlewareInput[]): this {
    if (this.#state !== "idle" || this.#compiled || this.#compiling !== undefined) {
      throw new HttpDefinitionError(
        `Cannot register middleware after routes have been compiled or in state "${this.#state}".`,
      );
    }
    this.#extraMiddleware.push(...middlewares);
    return this;
  }

  /** @internal Used by `@sunxjs/observability` to attach outermost telemetry middleware pre-compile. */
  [TELEMETRY_ATTACH](middleware: HttpMiddleware): void {
    if (this.#state !== "idle" || this.#compiled || this.#compiling !== undefined) {
      throw new HttpDefinitionError(
        `Cannot attach telemetry middleware after routes have been compiled or in state "${this.#state}".`,
      );
    }
    if (!middleware || !isFunc(middleware.handle)) {
      throw new HttpDefinitionError("Telemetry middleware must implement handle().");
    }
    const source = (middleware as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = (this.#telemetrySources ??= new Set());
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#telemetryMiddleware.includes(middleware)) {
      return;
    }
    this.#telemetryMiddleware.push(middleware);
  }

  /** Compiles routes, middlewares, and gateways without binding a TCP port (idempotent). */
  async bootstrap(): Promise<void> {
    if (this.#state === "stopped") {
      throw new HttpDefinitionError('Cannot bootstrap HTTP server in state "stopped".');
    }
    await this.#ensureCompiled();
  }

  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number {
    const localCount = this.#server ? this.#server.publish(topic, data as never, compress) : 0;
    if (this.#wsPubSub !== undefined && this.#server !== undefined) {
      const payload = toPubSubPayload(data);
      void Promise.resolve(
        this.#wsPubSub.publish({
          origin: this.#nodeId,
          topic,
          payload,
          ...(compress === undefined ? {} : { compress }),
        }),
      ).catch((cause) => {
        this.#logger.error("WebSocket pub/sub publish failed", cause, {
          event: "http.ws.pubsubPublishFailed",
          topic,
        });
      });
    }
    return localCount;
  }

  /** Publishes locally and awaits cross-process WebSocket pub/sub fan-out. */
  async publishAll(
    topic: string,
    data: string | ArrayBufferView | ArrayBuffer,
    compress?: boolean,
  ): Promise<number> {
    const localCount = this.#server ? this.#server.publish(topic, data as never, compress) : 0;
    if (this.#wsPubSub !== undefined && this.#server !== undefined) {
      const payload = toPubSubPayload(data);
      await this.#wsPubSub.publish({
        origin: this.#nodeId,
        topic,
        payload,
        ...(compress === undefined ? {} : { compress }),
      });
    }
    return localCount;
  }

  /** Dispatches an in-process request (`app.inject()` / unit tests), mirroring live TCP behavior. */
  fetch(input: Request | string | InjectRequestOptions): Promise<Response> {
    if (this.#state === "stopped")
      return Promise.reject(new HttpDefinitionError('Cannot handle request in state "stopped".'));
    if (this.#compiled && input instanceof Request) {
      const m = input.method;
      if (m.length !== 4 || m === "POST" || m.toUpperCase() !== "HEAD") {
        try {
          const res = this.#dispatch(input as BunRequest, undefined, undefined, m);
          return isPromise(res) ? res : Promise.resolve(res);
        } catch (err) {
          return Promise.reject(err);
        }
      }
    }
    return this.#fetchSlow(input);
  }

  async #fetchSlow(input: Request | string | InjectRequestOptions): Promise<Response> {
    await this.#ensureCompiled();
    if (this.#state === "stopped")
      throw new HttpDefinitionError('Cannot handle request in state "stopped".');
    const { request, remoteAddress } = toInjectRequest(input);
    const res = await this.#dispatch(request as BunRequest, undefined, remoteAddress);
    if (request.method.toUpperCase() !== "HEAD" || !res.body) return res;
    void res.body.cancel().catch(() => undefined);
    return new Response(null, res);
  }

  readonly #observerFailed = (cause: unknown): void => {
    try {
      this.#logger.error("HTTP onSettled hook failed", cause, { event: "http.onSettled.failed" });
    } catch {
      // A custom logger must not turn an observer failure into a request failure.
    }
  };

  // Observe the final dispatch result, not the middleware chain: timeout and error mapping sit outside it.
  #observe<T extends Response | undefined>(
    request: Request,
    route: string | undefined,
    run: () => T | Promise<T>,
    matchedUrl?: string,
    matchedPath?: string,
  ): T | Promise<T> {
    const started = performance.now();
    const { signal, method, url } = request;
    const notify = this.#options.onSettled!;
    let done = false;
    const finish = (response?: Response) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      try {
        const result: unknown = notify(
          Object.freeze({
            method,
            path:
              matchedPath !== undefined && url === matchedUrl ? matchedPath : extractPathname(url),
            route,
            status: response?.status ?? null,
            aborted: signal.aborted,
            durationMs: performance.now() - started,
            requestId: response?.headers.get("x-request-id") ?? undefined,
          }),
        );
        if (isPromise(result)) void result.catch(this.#observerFailed);
      } catch (cause) {
        this.#observerFailed(cause);
      }
    };
    const abort = () => finish();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      const result = run();
      if (result instanceof Promise) void result.then(finish, () => finish());
      else finish(result);
      return result;
    } catch (cause) {
      finish();
      throw cause;
    }
  }

  /** Segment Trie fallback dispatcher for non-native routes, HEAD-to-GET fallback, and `fetch()`. */
  #dispatch(
    request: BunRequest,
    server?: Server<GatewaySocketData>,
    remoteAddress?: string,
    knownMethod?: string,
  ): Response | Promise<Response> {
    const matcher = (this.#routeMatcher ??= compileRouteMatcher(this.#runtimes));
    const methodIn = knownMethod ?? request.method;
    const url = request.url;
    let method = methodIn;
    let path: string;
    let route: RouteRuntime | undefined;
    let params: Record<string, string> | undefined;
    if (
      this.#lastStaticRoute !== undefined &&
      url === this.#lastStaticUrl &&
      methodIn === this.#lastStaticMethod
    ) {
      route = this.#lastStaticRoute;
      path = this.#lastStaticPath!;
      params = undefined;
    } else {
      path = extractPathname(url);
      route = matchRouteFast(matcher, method, path);
      let methodExact = true;
      if (route === undefined) {
        const upper = method.toUpperCase();
        if (upper !== method) {
          method = upper;
          methodExact = false;
          route = matchRouteFast(matcher, method, path);
        }
      }
      if (route === undefined && method === "HEAD") route = matchRouteFast(matcher, "GET", path);
      params = lastMatchedParams;
      if (route !== undefined && methodExact && params === undefined) {
        this.#lastStaticUrl = url;
        this.#lastStaticMethod = methodIn;
        this.#lastStaticPath = path;
        this.#lastStaticRoute = route;
      } else if (route === undefined || params !== undefined) {
        this.#lastStaticRoute = undefined;
      }
    }
    if (this.#options.onSettled) {
      return this.#observe(
        request,
        route?.info.path,
        () =>
          this.#dispatchResolved(
            request,
            method as HttpMethod,
            path,
            route,
            params,
            server,
            remoteAddress,
          ),
        url,
        path,
      );
    }
    return this.#dispatchResolved(
      request,
      method as HttpMethod,
      path,
      route,
      params,
      server,
      remoteAddress,
    );
  }

  #dispatchResolved(
    request: BunRequest,
    method: HttpMethod,
    path: string,
    route: RouteRuntime | undefined,
    params: Record<string, string> | undefined,
    server?: Server<GatewaySocketData>,
    remoteAddress?: string,
  ): Response | Promise<Response> {
    if (route === undefined)
      return this.#dispatcher.handleUnmatched(request, method, path, server, remoteAddress);
    let injectedParams = false;
    if (params !== undefined && (server === undefined || !("params" in request))) {
      try {
        (request as { params?: Record<string, string> }).params = params;
        injectedParams = true;
      } catch {
        /* native-route requests expose a read-only `params`; ctx.params uses `params` */
      }
    }
    return this.#dispatcher.handleRoute(
      route,
      request,
      method,
      path,
      // When `request.params` is readable, let RequestContext read it directly instead of
      // allocating a ContextBag override for the same object.
      injectedParams ? undefined : params,
      server,
      remoteAddress,
    );
  }

  setPort(port: number): void {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot change the HTTP port in state "${this.#state}".`);
    checkPort(port);
    this.#requestedPort = port;
  }

  setLogRoutes(enabled: boolean): void {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot change logRoutes in state "${this.#state}".`);
    if (!isBoolean(enabled)) throw new HttpDefinitionError("logRoutes must be a boolean.");
    this.#logRoutes = enabled;
  }

  setBanner(enabled: boolean): void {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot change banner in state "${this.#state}".`);
    if (!isBoolean(enabled)) throw new HttpDefinitionError("banner must be a boolean.");
    this.#banner = enabled;
  }

  onApplicationBootstrap(): void {
    if (!this.lifecycle) return;
    // The listener may bind before other providers finish their asynchronous Ready hooks.
    this.#dispatcher.gated = true;
    this.lifecycle.onReady(() => {
      if (this.#state !== "starting" || this.#drainRequested) return;
      this.#state = "listening";
      this.#dispatcher.gated = false;
      this.#activateStaticNativeRoutes();
    });
    this.lifecycle.signal.addEventListener(
      "abort",
      () => {
        this.#dispatcher.gated = true;
      },
      { once: true },
    );
  }

  async onApplicationReady(): Promise<void> {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot start HTTP server in state "${this.#state}".`);
    this.#state = "starting";
    const startP = this.#start();
    const settled = startP.then(
      () => undefined,
      () => undefined,
    );
    this.#starting = settled;
    try {
      await startP;
      if (!this.#dispatcher.gated) this.#state = "listening";
    } catch (cause) {
      this.#state = "stopped";
      throw cause;
    } finally {
      if (this.#starting === settled) this.#starting = undefined;
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.#beginDrain();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  dispose(): Promise<void> {
    return (this.#disposal ??= this.#dispose());
  }

  async #dispose(): Promise<void> {
    const errors: unknown[] = [];
    // A previous shutdown hook reports its own drain failure to Core.
    const pending = this.#shutdown;
    try {
      await (pending ?? this.#beginDrain());
    } catch (cause) {
      if (!pending) errors.push(cause);
    }
    const server = this.#server;
    if (server) await this.#forceStop(server);
    try {
      await this.#teardown(new Error("HTTP server disposed"), "server disposed", true);
    } catch (cause) {
      errors.push(cause);
    }
    // The session store belongs to the application, not to the transport drain.
    try {
      await this.#sessionManager.dispose();
    } catch (cause) {
      errors.push(cause);
    }
    if (errors.length) throw new AggregateError(errors, "Errors while disposing HTTP resources.");
  }

  drain(): Promise<void> {
    // An explicit drain of an unused server is a no-op; shutdown is always terminal.
    if (this.#state === "idle" && !this.#tracker.size && !this.#streams?.busy)
      return Promise.resolve();
    return this.#beginDrain();
  }

  #beginDrain(): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    if (this.#state === "stopped") return Promise.resolve();
    this.#drainRequested = true;
    this.#dispatcher.gated = true;
    this.#tracker.draining = true;
    this.#state = "draining";
    this.#deactivateStaticNativeRoutes();
    // Publish the shared promise before a stream close callback can re-enter drain/dispose.
    return (this.#shutdown = (this.#starting ?? Promise.resolve()).then(() =>
      this.#drainInternal(),
    ));
  }

  async #teardown(
    reason: Error,
    socketReason: string,
    includePendingCleanups: boolean,
  ): Promise<void> {
    if (this.#tracker.disposed) return;
    this.#pools.clearAll();
    this.#streams?.closeAll(reason);
    const contexts = this.#tracker.active();
    this.#tracker.disposed = true;
    this.#tracker.clear();
    const unsub = this.#wsPubSubUnsubscribe;
    this.#wsPubSubUnsubscribe = undefined;
    const results = await Promise.allSettled([
      unsub ? Promise.resolve().then(() => unsub()) : Promise.resolve(),
      this.#websocket?.dispose(socketReason, includePendingCleanups),
      ...contexts.map(async (c) => c.dispose()),
    ]);
    this.#websocket = undefined;
    this.#server = this.#serverRef.current = this.#url = this.#port = undefined;
    this.#dispatcher.gated = false;
    this.#state = "stopped";
    const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    if (errors.length) throw new AggregateError(errors, "HTTP context cleanup failed.");
  }

  #ensureCompiled(): Promise<void> {
    if (this.#compiled) return Promise.resolve();
    if (this.#compiling) return this.#compiling;
    const task = this.#compile().then(
      () => {
        this.#compiled = true;
      },
      (err) => {
        if (this.#compiling === task) this.#compiling = undefined;
        throw err;
      },
    );
    return (this.#compiling = task);
  }

  async #compile(): Promise<void> {
    const result = await compileHttpServer({
      options: this.#options,
      modules: this.#modules,
      logger: this.#logger,
      ownerModule: this.#ownerModule,
      prefix: this.#prefix,
      trustedProxies: this.#trustedProxies,
      timeout: this.#timeout,
      responseMode: this.#responseMode,
      extraMiddleware: this.#extraMiddleware,
      telemetryMiddleware: this.#telemetryMiddleware,
      serverRef: this.#serverRef,
      tracker: this.#tracker,
      pools: this.#pools,
      sessionManager: this.#sessionManager,
      currentErrorFilter: this.#settle.errorFilter,
      mapError: this.#settle.mapError,
      trackStream: this.#settle._trackStream,
    });
    this.#settle.setErrorFilter(result.errorFilter);
    this.#dispatcher.drainAllowedPaths = result.drainAllowedPaths;
    this.#dispatcher.fallbackModuleRef = result.fallbackModuleRef;
    this.#dispatcher.unmatchedBodyLimit = result.unmatchedBodyLimit;
    this.#dispatcher.unmatchedChain = result.unmatchedChain;
    this.#routes = result.routes;
    this.#runtimes = result.runtimes;
    this.#gatewayRuntimes = result.gatewayRuntimes;
    this.#routeMatcher = undefined;
    this.#lastStaticRoute = undefined;
  }

  #trackStream(
    stream: TrackedStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ): Response {
    return (this.#streams ??= new StreamRegistry(this.#logger)).track(stream, ctx, headers);
  }

  async #start(): Promise<void> {
    const startedAt = performance.now();
    await this.#ensureCompiled();
    const table: Record<string, Record<string, BunRouteHandler | Response>> = Object.create(null);
    const staticEntries: Array<{
      readonly path: string;
      readonly method: HttpMethod;
      readonly handler: BunRouteHandler;
      readonly route: RouteRuntime;
    }> = [];
    let hasTable = false;
    for (const { path, method, route } of nativeRoutes(this.#runtimes)) {
      const handler = this.#dispatcher.buildNativeHandler(route, method);
      if (route.staticEntry !== undefined && this.#options.onSettled === undefined) {
        staticEntries.push({ path, method, handler, route });
        const entry = route.staticEntry;
        (table[path] ??= {})[method] = this.#dispatcher.gated
          ? handler
          : new Response(method === "HEAD" || entry.body.byteLength === 0 ? null : entry.body, {
              status: entry.status,
              headers: entry.headers,
            });
      } else {
        (table[path] ??= {})[method] = this.#options.onSettled
          ? (req, srv) => this.#observe(req, route.info.path, () => handler(req, srv))
          : handler;
      }
      hasTable = true;
    }
    this.#nativeRouteTable = hasTable ? table : undefined;
    this.#staticNativeRoutes = staticEntries.length > 0 ? staticEntries : undefined;
    if (this.#gatewayRuntimes.length > 0) {
      const { WebSocketRuntime } = await import("../ws/runtime.ts");
      this.#websocket = new WebSocketRuntime(
        {
          logger: this.#logger,
          trustedProxies: this.#trustedProxies,
          isAcceptingUpgrades: () => this.#state === "listening" && !this.#dispatcher.gated,
        },
        this.#gatewayRuntimes,
      );
      for (const [id, gateway] of this.#gatewayRuntimes.entries()) {
        (table[gateway.path] ??= {}).GET = this.#websocket.upgradeHandler(id);
        hasTable = true;
      }
    }
    const s: HttpServerSettings = this.#options.server ?? {};
    const options = {
      port: this.#requestedPort,
      ...(s.hostname === undefined ? {} : { hostname: s.hostname }),
      ...(s.reusePort === undefined ? {} : { reusePort: s.reusePort }),
      ...(s.tls === undefined ? {} : { tls: s.tls }),
      ...(s.idleTimeout === undefined ? {} : { idleTimeout: s.idleTimeout }),
      ...(s.maxRequestBodySize === undefined ? {} : { maxRequestBodySize: s.maxRequestBodySize }),
      ...(s.development === undefined ? {} : { development: s.development }),
      ...(hasTable ? { routes: table } : {}),
      fetch: this.#dispatch.bind(this),
    };
    this.#server = Bun.serve<GatewaySocketData>(
      this.#websocket
        ? ({ ...options, websocket: this.#websocket.handler } as never)
        : (options as never),
    );
    this.#serverRef.current = this.#server;
    this.#url = this.#server.url.href;
    this.#port = this.#server.port;
    if (this.#wsPubSub !== undefined) {
      this.#wsPubSubUnsubscribe = await this.#wsPubSub.subscribe((msg) => {
        if (msg.origin === this.#nodeId || !this.#server) return;
        this.#server.publish(msg.topic, msg.payload as never, msg.compress);
      });
    }
    this.#pools.startIdleShrink(() => this.#tracker.size === 0);
    if (this.#logRoutes) {
      for (const r of this.#routes) {
        const verb = r.sse ? "SSE" : r.method;
        this.#logger.info(`Mapped ${verb} ${r.path} -> ${r.controller}.${r.handler}`, {
          event: "http.route.registered",
          method: r.method,
          path: r.path,
          controller: r.controller,
          handler: r.handler,
          ...(r.sse ? { sse: true } : {}),
        });
      }
      for (const gw of this.#gatewayRuntimes) {
        this.#logger.info(`Mapped WS ${gw.path} -> ${gw.name}`, {
          event: "http.gateway.registered",
          path: gw.path,
          gateway: gw.name,
        });
      }
    }
    if (this.#dispatcher.gated && this.lifecycle) {
      this.lifecycle.onReady(() => {
        if (this.#state === "listening") this.#announceListening(startedAt);
      });
    } else if (!this.#drainRequested) this.#announceListening(startedAt);
  }

  #activateStaticNativeRoutes(): void {
    const server = this.#server;
    const table = this.#nativeRouteTable;
    const entries = this.#staticNativeRoutes;
    if (!server || !table || !entries || this.#drainRequested) return;
    for (const item of entries) {
      const entry = item.route.staticEntry!;
      (table[item.path] ??= {})[item.method] = new Response(
        item.method === "HEAD" || entry.body.byteLength === 0 ? null : entry.body,
        { status: entry.status, headers: entry.headers },
      );
    }
    server.reload({
      routes: table as never,
      fetch: this.#dispatch.bind(this) as never,
      ...(this.#websocket ? { websocket: this.#websocket.handler } : {}),
    } as never);
  }

  #deactivateStaticNativeRoutes(): void {
    const server = this.#server;
    const table = this.#nativeRouteTable;
    const entries = this.#staticNativeRoutes;
    if (!server || !table || !entries) return;
    for (const item of entries) {
      (table[item.path] ??= {})[item.method] = item.handler;
    }
    server.reload({
      routes: table as never,
      fetch: this.#dispatch.bind(this) as never,
      ...(this.#websocket ? { websocket: this.#websocket.handler } : {}),
    } as never);
  }

  #announceListening(startedAt: number): void {
    this.#logger.info(`Sunx HTTP server listening on ${this.#url}`, {
      event: "http.server.listening",
      url: this.#url,
      routes: this.#routes.length,
      gateways: this.#gatewayRuntimes.length,
    });
    if (this.#banner) {
      this.#printBanner(Math.max(0, Math.round(performance.now() - startedAt)));
    }
  }

  #printBanner(readyMs: number): void {
    if (typeof process === "undefined" || !process.stdout?.write) return;
    const useColors =
      Boolean(process.stdout.isTTY) && (!process.env?.NO_COLOR || process.env.NO_COLOR === "");
    const c = (code: string, text: string) => (useColors ? `${code}${text}\x1b[0m` : text);
    const arrow = c("\x1b[32m", "➜");
    const env = process.env?.NODE_ENV || "development";
    const wsPart = this.#gatewayRuntimes.length > 0 ? ` · ${this.#gatewayRuntimes.length} WS` : "";
    const lines = [
      "",
      `  ${c("\x1b[1m\x1b[33m", "Sunx")}  ${c("\x1b[2m", `ready in ${readyMs} ms`)}`,
      "",
      `  ${arrow}  ${c("\x1b[1m", "Local:")}   ${c("\x1b[36m", this.#url ?? "")}`,
      `  ${arrow}  ${c("\x1b[1m", "Bun:")}     ${Bun.version}`,
      `  ${arrow}  ${c("\x1b[1m", "Routes:")}  ${this.#routes.length} HTTP${wsPart}`,
      `  ${arrow}  ${c("\x1b[1m", "Env:")}     ${env}`,
      "",
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  async #drainInternal(): Promise<void> {
    const timeout = this.#shutdownTimeout;
    const deadline = Date.now() + timeout;
    const server = this.#server;
    if (server && this.#drainDelay > 0)
      await new Promise((r) => setTimeout(r, Math.min(this.#drainDelay, timeout)));
    let timedOut = false;
    const stopping = server?.stop(false);
    if (this.#tracker.size > 0 && !(await this.#waitUntil(this.#tracker.waitForIdle(), deadline)))
      timedOut = true;
    this.#streams?.closeAll(new Error("HTTP server shutting down"));
    if (!timedOut && this.#streams?.busy) {
      timedOut = !(await this.#waitUntil(this.#streams.waitForCleanups(), deadline));
    }
    this.#websocket?.closeAll("server shutting down");
    if (stopping && !(await this.#waitUntil(stopping, deadline))) timedOut = true;
    if (!timedOut && this.#websocket) {
      if (!(await this.#waitUntil(this.#websocket.waitForCleanups(), deadline))) timedOut = true;
    }
    if (timedOut) {
      const err = new HttpShutdownTimeoutError("graceful shutdown", timeout);
      this.#tracker.abortAll(err);
      if (server) await this.#forceStop(server);
      try {
        await this.#teardown(err, "server shutting down", false);
      } catch (cause) {
        this.#logger.error("HTTP cleanup after shutdown timeout failed", cause, {
          event: "http.server.cleanupFailed",
        });
      }
      throw err;
    }
    this.#server = this.#serverRef.current = this.#url = this.#port = undefined;
    this.#state = "stopped";
  }

  async #forceStop(server: Server<GatewaySocketData>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        server.stop(true),
        new Promise<void>((r) => {
          timer = setTimeout(r, 100);
          timer.unref?.();
        }),
      ]);
    } catch (c) {
      this.#logger.error("HTTP server force stop failed", c, {
        event: "http.server.forceStopFailed",
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #waitUntil(p: Promise<unknown>, deadline: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race<boolean>([
      p.then(() => true),
      new Promise<boolean>((r) => {
        // In inject-only apps this deadline may be the last live event-loop handle.
        timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now()));
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }
}
