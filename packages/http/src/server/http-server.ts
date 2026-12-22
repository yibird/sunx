// @sunxjs/transform-ignore
import type { BunRequest, Server, ServerWebSocket } from "bun";
import type { Logger, ModuleInput, ModuleRef, ModuleRegistry } from "@sunxjs/core";
import {
  compileTrustedProxies,
  createRouteContextTemplate,
  RequestContext,
  type CompiledTrustedProxies,
  type RouteContextTemplate,
} from "../context.ts";
import {
  ErrorFilter,
  HttpDefinitionError,
  HttpError,
  HttpShutdownTimeoutError,
} from "../errors.ts";
import { extractPathname, type MiddlewareHandler } from "../middleware/index.ts";
import { assertOptionKeys, type HttpModuleOptions, type MiddlewareInput } from "../module.ts";
import { SseStream, type GatewayRuntime, type GatewaySocketData } from "../realtime.ts";
import {
  EMPTY_ROUTE_MATCHER,
  lastMatchedParams,
  matchRouteFast,
  normalizePrefix,
  normalizeResult,
  type CompiledRouteMatcher,
} from "../routing.ts";
import type { HttpContext, HttpMethod, HttpMiddleware, RouteInfo } from "../types.ts";
import type { ResponseSchemaMode } from "../validation/index.ts";
import { compileHttpServer } from "./compiler.ts";
import {
  checkPort,
  fallback500,
  isAsyncIterable,
  isThenable,
  notFound,
  toInjectRequest,
  unavailable,
  unmatchedInfo,
} from "./utils.ts";
import { nativeRoutes } from "./native-routes.ts";
import { MAX_FREE, RequestTracker } from "./tracker.ts";
import {
  ATTACH_HTTP_APP,
  TELEMETRY_ATTACH,
  TELEMETRY_KIND,
  TELEMETRY_SOURCE,
  type AsyncSettleSlot,
  type BunRouteHandler,
  type HttpServerSettings,
  type HttpServerState,
  type InjectRequestOptions,
  type RouteRuntime,
  type WheelSlot,
} from "./types.ts";
import {
  closeTrackedSockets,
  createWebSocketHandler,
  handleGatewayUpgrade,
  type TrackedSocketContext,
  type WebSocketRuntimeHost,
} from "./websocket.ts";

/**
 * Static Promise executor shared by all timed request wrappers (`#settleFastWithTimeout`,
 * `#settleChainWithTimeout`, `#withTimeout`). Avoids allocating per-request executor closures
 * and lexical environments while still executing synchronously inside `new Promise(...)`.
 */
let pendingTimedResolve: ((res: Response) => void) | undefined;
function captureTimedResolve(resolve: (res: Response) => void): void {
  pendingTimedResolve = resolve;
}

/**
 * Bun-native HTTP & WebSocket server hosting `@sunxjs/http` routes, middleware, SSE, and gateways.
 *
 * Responsibilities kept directly in this class:
 * - **Lifecycle management**: `bootstrap`, `onApplicationReady`, `drain`, `dispose`, `#start`.
 * - **Hot-path dispatch**: `fetch`, `#dispatch`, `#nativeHandler` (Tier 1/2/3), `#handleRoute`.
 * - **Pooled async/timeout settlement**: `AsyncSettleSlot` freelist for untimed requests and
 *   pre-bound `WheelSlot` callbacks for timed requests.
 *
 * Boot compilation, request tracking, native-route eligibility analysis, pure helpers, and
 * WebSocket lifecycle handling live in dedicated sibling modules under `./server/`.
 */
export class HttpServer {
  readonly #options: HttpModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #logger: Logger;
  readonly #ownerModule: ModuleInput | undefined;
  readonly #prefix: string | undefined;
  readonly #trustedProxies: CompiledTrustedProxies;
  #errorFilter: ErrorFilter | undefined;
  readonly #timeout: number;
  readonly #responseMode: ResponseSchemaMode;
  #logRoutes: boolean;
  readonly #drainDelay: number;
  readonly #shutdownTimeout: number;
  readonly #tracker = new RequestTracker<RequestContext>();
  #socketContexts: Map<ServerWebSocket<GatewaySocketData>, TrackedSocketContext> | undefined;
  #pendingSocketCleanups: Set<Promise<void>> | undefined;
  #streams: Map<SseStream, RequestContext> | undefined;
  readonly #extraMiddleware: MiddlewareInput[] = [];
  readonly #telemetryMiddleware: HttpMiddleware[] = [];
  #telemetrySources: Set<unknown> | undefined;
  #drainAllowedPaths: Set<string> | undefined;
  readonly #serverRef: { current: Server<GatewaySocketData> | undefined } = { current: undefined };
  #server: Server<GatewaySocketData> | undefined;
  #state: HttpServerState = "idle";
  #draining = false;
  #starting: Promise<void> | undefined;
  #compiling: Promise<void> | undefined;
  #compiled = false;
  #drainRequested = false;
  #routes: readonly RouteInfo[] = [];
  #runtimes: readonly RouteRuntime[] = [];
  #gatewayRuntimes: readonly GatewayRuntime[] = [];
  #routeMatcher: CompiledRouteMatcher<RouteRuntime> = EMPTY_ROUTE_MATCHER;
  #unmatchedChain: MiddlewareHandler | undefined;
  #unmatchedBodyLimit = false;
  #fallbackModuleRef: ModuleRef | undefined;
  #shutdown: Promise<void> | undefined;
  #url: string | undefined;
  #port: number | undefined;
  #requestedPort: number;
  #app: unknown = undefined;
  #closeApp: (() => Promise<void>) | undefined = undefined;
  #freeSettle: AsyncSettleSlot | undefined = undefined;
  #freeSettleSize = 0;

  constructor(
    options: HttpModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    ownerModule?: ModuleInput,
  ) {
    assertOptionKeys("HttpModule", options, [
      "imports",
      "prefix",
      "controllers",
      "gateways",
      "middleware",
      "modules",
      "server",
      "shutdown",
      "onError",
      "timeout",
      "responseMode",
      "logRoutes",
    ]);
    if (options.server !== undefined) {
      assertOptionKeys("HttpModule.server", options.server, [
        "port",
        "hostname",
        "reusePort",
        "tls",
        "idleTimeout",
        "maxRequestBodySize",
        "development",
        "trustedProxies",
      ]);
    }
    if (options.shutdown !== undefined) {
      assertOptionKeys("HttpModule.shutdown", options.shutdown, [
        "drainDelay",
        "timeout",
        "allowDuringDrain",
      ]);
    }
    const timeout = options.timeout ?? 30_000;
    const shutdownTimeout = options.shutdown?.timeout ?? 10_000;
    const drainDelay = options.shutdown?.drainDelay ?? 0;
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new HttpDefinitionError("timeout must be a non-negative number.");
    if (!Number.isFinite(shutdownTimeout) || shutdownTimeout <= 0)
      throw new HttpDefinitionError("shutdown.timeout must be a positive number.");
    if (!Number.isFinite(drainDelay) || drainDelay < 0)
      throw new HttpDefinitionError("shutdown.drainDelay must be a non-negative number.");
    if (
      options.shutdown?.allowDuringDrain !== undefined &&
      typeof options.shutdown.allowDuringDrain !== "function"
    ) {
      throw new HttpDefinitionError("shutdown.allowDuringDrain must be a function.");
    }
    if (options.server?.port !== undefined) checkPort(options.server.port);
    if (options.server?.reusePort !== undefined && typeof options.server.reusePort !== "boolean") {
      throw new HttpDefinitionError("HttpModule.server.reusePort must be a boolean.");
    }
    if (options.prefix !== undefined && typeof options.prefix !== "string") {
      throw new HttpDefinitionError("HttpModuleOptions.prefix must be a string.");
    }
    const responseMode = options.responseMode ?? "strip";
    if (responseMode !== "strip" && responseMode !== "validate" && responseMode !== "none") {
      throw new HttpDefinitionError(
        'HttpModuleOptions.responseMode must be "strip", "validate", or "none".',
      );
    }
    if (options.logRoutes !== undefined && typeof options.logRoutes !== "boolean") {
      throw new HttpDefinitionError("HttpModuleOptions.logRoutes must be a boolean.");
    }
    const normPrefix = options.prefix ? normalizePrefix(options.prefix) : undefined;
    this.#options = options;
    this.#modules = modules;
    this.#logger = logger;
    this.#ownerModule = ownerModule;
    this.#requestedPort = options.server?.port ?? 3000;
    this.#prefix = normPrefix === "/" ? undefined : normPrefix;
    this.#trustedProxies = compileTrustedProxies(options.server?.trustedProxies);
    this.#timeout = timeout;
    this.#responseMode = responseMode;
    this.#logRoutes = options.logRoutes ?? true;
    this.#drainDelay = drainDelay;
    this.#shutdownTimeout = shutdownTimeout;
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
    if (!middleware || typeof middleware.handle !== "function") {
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
    return this.#server ? this.#server.publish(topic, data as never, compress) : 0;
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
          return res instanceof Promise ? res : Promise.resolve(res);
        } catch (err) {
          return Promise.reject(err);
        }
      }
    }
    return this.#fetchSlow(input);
  }

  async #fetchSlow(input: Request | string | InjectRequestOptions): Promise<Response> {
    await this.#ensureCompiled();
    const { request, remoteAddress } = toInjectRequest(input);
    const res = await this.#dispatch(request as BunRequest, undefined, remoteAddress);
    if (request.method.toUpperCase() !== "HEAD" || !res.body) return res;
    void res.body.cancel().catch(() => undefined);
    return new Response(null, res);
  }

  /** Segment Trie fallback dispatcher for non-native routes, HEAD-to-GET fallback, and `fetch()`. */
  #dispatch(
    request: BunRequest,
    server?: Server<GatewaySocketData>,
    remoteAddress?: string,
    knownMethod?: string,
  ): Response | Promise<Response> {
    const path = extractPathname(request.url);
    let method = knownMethod ?? request.method;
    let route = matchRouteFast(this.#routeMatcher, method, path);
    if (route === undefined) {
      const upper = method.toUpperCase();
      if (upper !== method) {
        method = upper;
        route = matchRouteFast(this.#routeMatcher, method, path);
      }
    }
    if (route === undefined && method === "HEAD")
      route = matchRouteFast(this.#routeMatcher, "GET", path);
    if (route === undefined)
      return this.#handleUnmatched(request, method as HttpMethod, path, server, remoteAddress);
    const params = lastMatchedParams;
    if (params !== undefined) {
      try {
        (request as { params?: Record<string, string> }).params = params;
      } catch {
        /* native-route requests expose a read-only `params`; ctx.params uses `params` */
      }
    }
    return this.#handleRoute(
      route,
      request,
      method as HttpMethod,
      path,
      params,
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
    if (typeof enabled !== "boolean") throw new HttpDefinitionError("logRoutes must be a boolean.");
    this.#logRoutes = enabled;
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
      this.#state = this.#drainRequested ? "draining" : "listening";
      this.#draining = this.#drainRequested;
    } catch (cause) {
      this.#state = "stopped";
      throw cause;
    } finally {
      if (this.#starting === settled) this.#starting = undefined;
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.drain();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  async dispose(): Promise<void> {
    if (this.#shutdown) await this.#shutdown.catch(() => undefined);
    else if (this.#starting) await this.#starting;
    const server = this.#server;
    this.#server = this.#serverRef.current = undefined;
    if (server) await this.#forceStop(server);
    await this.#teardown(new Error("HTTP server disposed"), "server disposed", true);
  }

  drain(): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    if (this.#state === "idle" || this.#state === "stopped") return Promise.resolve();
    this.#drainRequested = true;
    this.#draining = true;
    this.#tracker.draining = true;
    this.#state = "draining";
    const pendingStart = this.#starting;
    return (this.#shutdown = (async () => {
      if (pendingStart) await pendingStart;
      await this.#drainInternal();
    })());
  }

  async #teardown(
    reason: Error,
    socketReason: string,
    includePendingCleanups: boolean,
  ): Promise<void> {
    if (this.#streams?.size) {
      for (const [stream, ctx] of [...this.#streams]) {
        ctx.abort(reason);
        stream.close();
      }
      this.#streams.clear();
    }
    if (includePendingCleanups) closeTrackedSockets(this.#socketContexts, socketReason);
    const contexts = [
      ...(this.#socketContexts ? this.#socketContexts.values() : []),
      ...this.#tracker.active(),
    ];
    const cleanups =
      includePendingCleanups && this.#pendingSocketCleanups ? [...this.#pendingSocketCleanups] : [];
    this.#socketContexts?.clear();
    this.#tracker.disposed = true;
    this.#tracker.clear();
    this.#pendingSocketCleanups?.clear();
    await Promise.allSettled([...contexts.map((c) => Promise.resolve(c.dispose())), ...cleanups]);
    this.#server = this.#serverRef.current = this.#url = this.#port = undefined;
    this.#draining = false;
    this.#state = "stopped";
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
      currentErrorFilter: this.#errorFilter,
      mapError: (err, ctx) => this.#mapError(err, ctx),
      prepareSse: (res, ctx, headers) => this.#prepareSse(res, ctx, headers),
      trackSse: (stream, ctx, headers) => this.#trackSse(stream, ctx, headers),
    });
    this.#errorFilter = result.errorFilter;
    this.#drainAllowedPaths = result.drainAllowedPaths;
    this.#fallbackModuleRef = result.fallbackModuleRef;
    this.#unmatchedBodyLimit = result.unmatchedBodyLimit;
    this.#unmatchedChain = result.unmatchedChain;
    this.#routes = result.routes;
    this.#runtimes = result.runtimes;
    this.#gatewayRuntimes = result.gatewayRuntimes;
    this.#routeMatcher = result.routeMatcher;
  }

  #wsHost(): WebSocketRuntimeHost {
    return {
      logger: this.#logger,
      trustedProxies: this.#trustedProxies,
      gatewayRuntimes: this.#gatewayRuntimes,
      isAcceptingUpgrades: () => this.#state === "listening" && !this.#tracker.draining,
      ensureSocketMaps: () => ({
        sockets: (this.#socketContexts ??= new Map<
          ServerWebSocket<GatewaySocketData>,
          TrackedSocketContext
        >()),
        cleanups: (this.#pendingSocketCleanups ??= new Set<Promise<void>>()),
      }),
    };
  }

  async #start(): Promise<void> {
    await this.#ensureCompiled();
    const tableMap = new Map<string, Map<string, BunRouteHandler>>();
    for (const { path, method, route } of nativeRoutes(this.#runtimes)) {
      let byMethod = tableMap.get(path);
      if (byMethod === undefined) {
        byMethod = new Map();
        tableMap.set(path, byMethod);
      }
      byMethod.set(method, this.#nativeHandler(route, method));
    }
    const wsHost = this.#gatewayRuntimes.length > 0 ? this.#wsHost() : undefined;
    for (let gwId = 0; gwId < this.#gatewayRuntimes.length; gwId++) {
      const gw = this.#gatewayRuntimes[gwId]!;
      let byMethod = tableMap.get(gw.path);
      if (byMethod === undefined) {
        byMethod = new Map();
        tableMap.set(gw.path, byMethod);
      }
      byMethod.set("GET", (req, srv) => handleGatewayUpgrade(wsHost!, gw, gwId, req, srv));
    }
    const hasTable = tableMap.size > 0;
    const table: Record<string, Record<string, BunRouteHandler>> | undefined = hasTable
      ? Object.fromEntries(Array.from(tableMap, ([p, methods]) => [p, Object.fromEntries(methods)]))
      : undefined;
    const s: HttpServerSettings = this.#options.server ?? {};
    this.#server = Bun.serve<GatewaySocketData>({
      port: this.#requestedPort,
      ...(s.hostname === undefined ? {} : { hostname: s.hostname }),
      ...(s.reusePort === undefined ? {} : { reusePort: s.reusePort }),
      ...(s.tls === undefined ? {} : { tls: s.tls }),
      ...(s.idleTimeout === undefined ? {} : { idleTimeout: s.idleTimeout }),
      ...(s.maxRequestBodySize === undefined ? {} : { maxRequestBodySize: s.maxRequestBodySize }),
      ...(s.development === undefined ? {} : { development: s.development }),
      ...(table !== undefined ? { routes: table as never } : {}),
      ...(wsHost !== undefined ? { websocket: createWebSocketHandler(wsHost) as never } : {}),
      fetch: this.#dispatch.bind(this) as never,
    });
    this.#serverRef.current = this.#server;
    this.#url = this.#server.url.href;
    this.#port = this.#server.port;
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
    this.#logger.info(`Sunx HTTP server listening on ${this.#url}`, {
      event: "http.server.listening",
      url: this.#url,
      routes: this.#routes.length,
      gateways: this.#gatewayRuntimes.length,
    });
  }

  #failNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    err: unknown,
  ): Response | Promise<Response> {
    return this.#beginFail(
      this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined),
      route.timeoutMs,
      false,
      err,
    );
  }

  #finishNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    res: unknown,
  ): Response | Promise<Response> {
    if (!isThenable(res) && !(res instanceof SseStream)) {
      try {
        return normalizeResult(
          res as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this.#failNativeZero(route, req, srv, err);
      }
    }
    const ctx = this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined);
    if (res instanceof Promise) {
      this.#tracker.beginFast(ctx);
      return route.timeoutMs > 0
        ? this.#settleFastWithTimeout(res, route, ctx, route.timeoutMs)
        : this.#settleFast(res, route, ctx);
    }
    return isThenable(res)
      ? this.#startAsyncFast(route, ctx, res, false)
      : this.#finishSync(route, ctx, res, false);
  }

  #finishNativeFast(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
  ): Response | Promise<Response> {
    if (res instanceof Promise) {
      this.#tracker.beginFast(ctx);
      return route.timeoutMs > 0
        ? this.#settleFastWithTimeout(res, route, ctx, route.timeoutMs)
        : this.#settleFast(res, route, ctx);
    }
    if (!isThenable(res) && !(res instanceof SseStream) && ctx.fastClose()) {
      try {
        return normalizeResult(
          res as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this.#beginFail(ctx, route.timeoutMs, false, err);
      }
    }
    return isThenable(res)
      ? this.#startAsyncFast(route, ctx, res, false)
      : this.#finishSync(route, ctx, res, false);
  }

  /**
   * Builds a route-specialized handler for Bun's native route table so hot paths stay compact
   * enough for JSC DFG/FTL inlining while skipping method FFI checks and `req.params` cloning.
   */
  #nativeHandler(route: RouteRuntime, method: HttpMethod): BunRouteHandler {
    const liveTpl = route.liveTpl;

    // Tier 1: zero-arg fast route (e.g. GET /json) — cannot read ctx.method; Bun strips HEAD body natively.
    if (route.invokeZero !== undefined) {
      const invokeZero = route.invokeZero;
      return (req, srv) => {
        if (this.#draining)
          return this.#handleRoute(route, req, req.method as HttpMethod, undefined, undefined, srv);
        let res: unknown;
        try {
          res = invokeZero();
        } catch (err) {
          return this.#failNativeZero(route, req, srv, err);
        }
        return res instanceof Response ? res : this.#finishNativeZero(route, req, srv, res);
      };
    }

    // Tier 2: fast route with HttpContext (e.g. GET /users/:id, POST /echo, zero-mw validated routes).
    // Native GET templates read `ctx.method` lazily from `req.method`, avoiding per-request FFI checks.
    if (route.fast) {
      const invoke = route.invoke;
      return (req, srv) => {
        if (this.#draining)
          return this.#handleRoute(
            route,
            req,
            method === "GET" ? (req.method as HttpMethod) : method,
            undefined,
            undefined,
            srv,
          );
        const ctx = new RequestContext(req, liveTpl);
        let res: unknown;
        try {
          res = invoke(ctx);
        } catch (err) {
          return this.#beginFail(ctx, route.timeoutMs, false, err);
        }
        return res instanceof Response && ctx.fastClose()
          ? res
          : this.#finishNativeFast(route, ctx, res);
      };
    }

    // Tier 3: middleware / async-response-schema / SSE route (e.g. GET /mw).
    const chain = route.chain!;
    const timeoutMs = route.timeoutMs;
    const capBody = route.captureBodyLength;
    return (req, srv) => {
      if (this.#draining)
        return this.#handleRoute(
          route,
          req,
          method === "GET" ? (req.method as HttpMethod) : method,
          undefined,
          undefined,
          srv,
        );
      const ctx = capBody
        ? new RequestContext(req, liveTpl, undefined, undefined, true)
        : new RequestContext(req, liveTpl);
      this.#tracker.beginFast(ctx);
      try {
        const res = chain(ctx);
        if (res instanceof Response) {
          if (ctx.fastClose()) {
            this.#tracker.finish(ctx);
            return res;
          }
          const done = this.#finalize(ctx, ctx.applyCookies(res));
          return timeoutMs > 0 && done instanceof Promise
            ? this.#withTimeout(done, ctx, timeoutMs)
            : done;
        }
        return timeoutMs > 0
          ? this.#settleChainWithTimeout(res, ctx, timeoutMs)
          : this.#settleChain(res, ctx);
      } catch (err) {
        const work = this.#finishError(ctx, err);
        return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
      }
    };
  }

  #allowedDuringDrain(req: Request, method: HttpMethod, path: string): boolean {
    if (
      this.#drainAllowedPaths !== undefined &&
      this.#drainAllowedPaths.size > 0 &&
      (method === "GET" || method === "HEAD") &&
      this.#drainAllowedPaths.has(normalizePrefix(path))
    )
      return true;
    const pred = this.#options.shutdown?.allowDuringDrain;
    if (!pred) return false;
    try {
      return pred(req) === true;
    } catch {
      return false;
    }
  }

  #prepareSse(res: unknown, ctx: RequestContext, headers: Bun.HeadersInit | undefined): unknown {
    if (res instanceof Response) return res;
    const stream =
      res instanceof SseStream
        ? res
        : isAsyncIterable(res)
          ? SseStream.from(res as AsyncIterable<never>)
          : undefined;
    if (!stream)
      throw new HttpError(500, "SSE handler must return SseStream, AsyncIterable or Response.");
    return this.#trackSse(stream, ctx, headers);
  }

  #trackSse(
    stream: SseStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ): Response {
    ctx.deferDispose();
    const streams = (this.#streams ??= new Map<SseStream, RequestContext>());
    streams.set(stream, ctx);
    stream.onClose(() => {
      streams.delete(stream);
      if (!ctx.signal.aborted) ctx.abort(new Error("SSE stream closed"));
      this.#logDispose(ctx.dispose());
    });
    return stream.toResponse(headers);
  }

  #logDispose(p: Promise<void> | undefined): void {
    if (p)
      void p.catch((c) =>
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        }),
      );
  }

  #handleUnmatched(
    req: BunRequest,
    method: HttpMethod,
    path: string,
    srv: Server<GatewaySocketData> | undefined,
    ip?: string,
  ): Response | Promise<Response> {
    const draining = this.#state === "draining" || this.#tracker.draining;
    const allow = draining ? this.#allowedDuringDrain(req, method, path) : false;
    if (draining && !allow) return unavailable();
    if (!this.#unmatchedChain) return notFound();
    const ctx = new RequestContext(req, unmatchedInfo(method), this.#fallbackModuleRef, {
      method,
      path,
      server: srv,
      remoteAddress: ip,
      trustedProxies: this.#trustedProxies,
      captureTransportBodyLength: this.#unmatchedBodyLimit,
    });
    return this.#runChain(this.#unmatchedChain, ctx, this.#timeout, allow);
  }

  #newCtx(
    route: RouteRuntime,
    req: BunRequest,
    method: HttpMethod,
    params: Record<string, string> | undefined,
    srv: Server<GatewaySocketData> | undefined,
    ip: string | undefined,
  ): RequestContext {
    let tpl: RouteContextTemplate;
    if (method === route.info.method) {
      tpl =
        srv !== undefined
          ? route.liveTpl
          : (route.injectTpl ??= createRouteContextTemplate(
              route.info,
              route.info.method,
              route.info.path,
              route.moduleRef,
              undefined,
              this.#trustedProxies,
              false,
              this.#tracker,
            ));
    } else if (srv !== undefined) {
      tpl =
        route.liveHeadTpl ??
        (route.liveHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          this.#serverRef,
          this.#trustedProxies,
          false,
          this.#tracker,
        ));
    } else {
      tpl =
        route.injectHeadTpl ??
        (route.injectHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          undefined,
          this.#trustedProxies,
          false,
          this.#tracker,
        ));
    }
    return new RequestContext(req, tpl, params, ip, route.captureBodyLength);
  }

  #handleRoute(
    route: RouteRuntime,
    req: BunRequest,
    method: HttpMethod,
    path: string | undefined,
    params: Record<string, string> | undefined,
    srv: Server<GatewaySocketData> | undefined,
    ip?: string,
  ): Response | Promise<Response> {
    const draining = this.#draining;
    const allow = draining
      ? this.#allowedDuringDrain(req, method, path ?? extractPathname(req.url))
      : false;
    if (draining && !allow) return unavailable();

    const invokeZero = route.invokeZero;
    if (invokeZero !== undefined) {
      let res: unknown;
      try {
        res = invokeZero();
      } catch (err) {
        return this.#beginFail(
          this.#newCtx(route, req, method, params, srv, ip),
          route.timeoutMs,
          allow,
          err,
        );
      }
      if (res instanceof Response) return res;
      if (!isThenable(res) && !(res instanceof SseStream)) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this.#beginFail(
            this.#newCtx(route, req, method, params, srv, ip),
            route.timeoutMs,
            allow,
            err,
          );
        }
      }
      const ctx = this.#newCtx(route, req, method, params, srv, ip);
      return isThenable(res)
        ? this.#startAsyncFast(route, ctx, res, allow)
        : this.#finishSync(route, ctx, res, allow);
    }

    const ctx = this.#newCtx(route, req, method, params, srv, ip);
    if (route.fast) {
      const invoke = route.invoke;
      let res: unknown;
      try {
        res = invoke(ctx);
      } catch (err) {
        return this.#beginFail(ctx, route.timeoutMs, allow, err);
      }
      if (res instanceof Response && ctx.fastClose()) return res;
      if (!isThenable(res) && !(res instanceof SseStream) && ctx.fastClose()) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this.#beginFail(ctx, route.timeoutMs, allow, err);
        }
      }
      return isThenable(res)
        ? this.#startAsyncFast(route, ctx, res, allow)
        : this.#finishSync(route, ctx, res, allow);
    }
    return this.#runChain(route.chain!, ctx, route.timeoutMs, allow);
  }

  #startAsyncFast(
    route: RouteRuntime,
    ctx: RequestContext,
    res: PromiseLike<unknown>,
    allow: boolean,
  ): Response | Promise<Response> {
    if (!this.#tracker.begin(ctx, allow)) {
      void Promise.resolve(res).catch(() => undefined);
      if (!ctx.deferred) this.#logDispose(ctx.dispose());
      return unavailable();
    }
    const p = res instanceof Promise ? res : Promise.resolve(res);
    return route.timeoutMs > 0
      ? this.#settleFastWithTimeout(p, route, ctx, route.timeoutMs)
      : this.#settleFast(p, route, ctx);
  }

  #allocSettleSlot(): AsyncSettleSlot {
    const existing = this.#freeSettle;
    if (existing !== undefined) {
      this.#freeSettle = existing.free;
      this.#freeSettleSize--;
      existing.free = undefined;
      return existing;
    }
    const slot: AsyncSettleSlot = {
      ctx: undefined,
      route: undefined,
      free: undefined,
      onFastOk: (val: unknown): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        const route = slot.route!;
        this.#releaseSettleSlot(slot);
        if (val instanceof Response && ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return val;
        }
        try {
          const out =
            val instanceof SseStream ? this.#trackSse(val, ctx, route.preparedHeaders?.raw) : val;
          return this.#finalize(
            ctx,
            ctx.applyCookies(
              normalizeResult(
                out as never,
                route.preparedHeaders,
                route.status,
                route.defaultStatus,
                route.syncResponseSerializer,
              ),
            ),
          );
        } catch (err) {
          return this.#finishError(ctx, err);
        }
      },
      onChainOk: (r: Response): Response | Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        this.#releaseSettleSlot(slot);
        if (!(r instanceof Response)) {
          return this.#finishError(
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          );
        }
        if (ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return r;
        }
        try {
          return this.#finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          return this.#finishError(ctx, err);
        }
      },
      onErr: (err: unknown): Promise<Response> => {
        const ctx = slot.ctx as RequestContext;
        this.#releaseSettleSlot(slot);
        return this.#finishError(ctx, err);
      },
    };
    return slot;
  }

  #releaseSettleSlot(slot: AsyncSettleSlot): void {
    slot.ctx = undefined;
    slot.route = undefined;
    if (this.#freeSettleSize < MAX_FREE) {
      slot.free = this.#freeSettle;
      this.#freeSettle = slot;
      this.#freeSettleSize++;
    }
  }

  /** Uses pooled `.then()` callbacks to avoid per-request async frames and closures. */
  #settleFast(res: Promise<unknown>, route: RouteRuntime, ctx: RequestContext): Promise<Response> {
    const slot = this.#allocSettleSlot();
    slot.ctx = ctx;
    slot.route = route;
    return res.then(slot.onFastOk, slot.onErr);
  }

  #finishSync(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
    allow: boolean,
  ): Response | Promise<Response> {
    try {
      const out =
        res instanceof SseStream ? this.#trackSse(res, ctx, route.preparedHeaders?.raw) : res;
      const response = ctx.applyCookies(
        normalizeResult(
          out as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        ),
      );
      if (ctx.deferred) return response;
      const disposal = ctx.dispose();
      if (!disposal) return response;
      return this.#awaitFinishSyncDispose(disposal, ctx, response, allow);
    } catch (err) {
      return this.#beginFail(ctx, route.timeoutMs, allow, err);
    }
  }

  #awaitFinishSyncDispose(
    disposal: Promise<void>,
    ctx: RequestContext,
    response: Response,
    allow: boolean,
  ): Promise<Response> {
    const tracked = this.#tracker.begin(ctx, allow);
    return disposal.then(
      () => {
        if (tracked) this.#tracker.finish(ctx);
        return response;
      },
      (c) => {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        if (tracked) this.#tracker.finish(ctx);
        return response;
      },
    );
  }

  #beginFail(
    ctx: RequestContext,
    timeoutMs: number,
    allow: boolean,
    err: unknown,
  ): Response | Promise<Response> {
    if (!this.#tracker.begin(ctx, allow)) {
      if (!ctx.deferred) this.#logDispose(ctx.dispose());
      return unavailable();
    }
    const work = this.#finishError(ctx, err);
    return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
  }

  #runChain(
    chain: MiddlewareHandler,
    ctx: RequestContext,
    timeout: number,
    allow: boolean,
  ): Response | Promise<Response> {
    if (!this.#tracker.begin(ctx, allow)) return unavailable();
    try {
      const res = chain(ctx);
      if (res instanceof Response) {
        if (ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return res;
        }
        const done = this.#finalize(ctx, ctx.applyCookies(res));
        return timeout > 0 && done instanceof Promise
          ? this.#withTimeout(done, ctx, timeout)
          : done;
      }
      return timeout > 0
        ? this.#settleChainWithTimeout(res, ctx, timeout)
        : this.#settleChain(res, ctx);
    } catch (err) {
      const work = this.#finishError(ctx, err);
      return timeout > 0 ? this.#withTimeout(work, ctx, timeout) : work;
    }
  }

  #settleChain(res: Promise<Response>, ctx: RequestContext): Promise<Response> {
    const slot = this.#allocSettleSlot();
    slot.ctx = ctx;
    return res.then(slot.onChainOk, slot.onErr);
  }

  #finalize(ctx: RequestContext, response: Response): Response | Promise<Response> {
    const cleanup = this.#completeAsync(ctx);
    return cleanup !== undefined ? this.#awaitFinalize(cleanup, response) : response;
  }

  #awaitFinalize(cleanup: Promise<void>, response: Response): Promise<Response> {
    return cleanup.then(() => response);
  }

  async #finishError(ctx: RequestContext, err: unknown): Promise<Response> {
    try {
      return this.#safeCookies(ctx, await this.#mapError(err, ctx));
    } finally {
      const cleanup = this.#completeAsync(ctx);
      if (cleanup) await cleanup;
    }
  }

  #completeAsync(ctx: RequestContext): Promise<void> | undefined {
    if (!ctx.deferred) {
      let disposal: Promise<void> | undefined;
      try {
        disposal = ctx.dispose();
      } catch (c) {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
        return undefined;
      }
      if (disposal !== undefined) return this.#awaitScopeDispose(disposal, ctx);
    }
    this.#tracker.finish(ctx);
    return undefined;
  }

  #awaitScopeDispose(disposal: Promise<void>, ctx: RequestContext): Promise<void> {
    return disposal.then(
      () => this.#tracker.finish(ctx),
      (c) => {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
      },
    );
  }

  readonly #onRequestTimeout = (slot: WheelSlot): void => {
    const ctx = slot.ctx as RequestContext | undefined;
    const resolve = slot.resolve;
    slot.resolve = undefined;
    if (!ctx || !resolve) return;
    const err = new HttpError(504, "Request timed out");
    ctx.abort(err);
    void this.#mapError(err, ctx).then((res) => {
      resolve(this.#safeCookies(ctx, res));
    });
  };

  /** Cleans up scope/tracker state once a timed-out request's late Promise finally settles. */
  #finishAfterTimeout(ctx: RequestContext): void {
    if (!ctx.deferred) this.#logDispose(ctx.dispose());
    this.#tracker.finish(ctx);
  }

  /** Lazily binds reusable settlement handlers once per pooled `WheelSlot`. */
  #bindTimedSlotHandlers(slot: WheelSlot): void {
    slot.onFastOk = (val: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      const route = slot.route as RouteRuntime | undefined;
      if (!ctx || !route) return;
      if (slot.state === 0) {
        if (val instanceof Response && ctx.fastClose()) {
          const resolve = slot.resolve!;
          this.#tracker.cancelRequestTimeout(slot);
          this.#tracker.finish(ctx);
          resolve(val);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          const out =
            val instanceof SseStream ? this.#trackSse(val, ctx, route.preparedHeaders?.raw) : val;
          finalized = this.#finalize(
            ctx,
            ctx.applyCookies(
              normalizeResult(
                out as never,
                route.preparedHeaders,
                route.status,
                route.defaultStatus,
                route.syncResponseSerializer,
              ),
            ),
          );
        } catch (err) {
          void this.#finishError(ctx, err).then(slot.onDoneOk!);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(slot.onDoneOk!, slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
    slot.onChainOk = (r: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        if (!(r instanceof Response)) {
          void this.#finishError(
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          ).then(slot.onDoneOk!);
          return;
        }
        if (ctx.fastClose()) {
          const resolve = slot.resolve!;
          this.#tracker.cancelRequestTimeout(slot);
          this.#tracker.finish(ctx);
          resolve(r);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          finalized = this.#finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          void this.#finishError(ctx, err).then(slot.onDoneOk!);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(slot.onDoneOk!, slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
    slot.onDoneOk = (res: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (slot.state === 0) {
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(res);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        if (ctx) this.#finishAfterTimeout(ctx);
      }
    };
    slot.onErr = (err: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        void this.#finishError(ctx, err).then(slot.onDoneOk!);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
  }

  #settleFastWithTimeout(
    res: Promise<unknown>,
    route: RouteRuntime,
    ctx: RequestContext,
    timeoutMs: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    slot.route = route;
    if (slot.onFastOk === undefined) this.#bindTimedSlotHandlers(slot);
    void res.then(slot.onFastOk!, slot.onErr!);
    return promise;
  }

  #settleChainWithTimeout(
    res: Promise<Response>,
    ctx: RequestContext,
    timeoutMs: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    if (slot.onChainOk === undefined) this.#bindTimedSlotHandlers(slot);
    void res.then(slot.onChainOk!, slot.onErr!);
    return promise;
  }

  #withTimeout(work: Promise<Response>, ctx: RequestContext, timeoutMs: number): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    if (slot.onDoneOk === undefined) this.#bindTimedSlotHandlers(slot);
    void work.then(slot.onDoneOk!, slot.onErr!);
    return promise;
  }

  #safeCookies(ctx: RequestContext, res: Response): Response {
    try {
      return ctx.applyCookies(res);
    } catch (cause) {
      this.#logger.error("Failed to apply cookies to error response", cause, {
        event: "http.cookies.applyFailed",
        method: ctx.method,
        path: ctx.path,
      });
      return res;
    }
  }

  async #mapError(error: unknown, ctx: HttpContext): Promise<Response> {
    try {
      const filter = (this.#errorFilter ??= new ErrorFilter(this.#logger));
      const res = await filter.handleError(error, ctx);
      if (res instanceof Response) return res;
      this.#logger.error("HTTP error filter did not return a Response", undefined, {
        event: "http.errorFilter.invalidResponse",
        method: ctx.method,
        path: ctx.path,
      });
      return fallback500();
    } catch (err) {
      this.#logger.error("HTTP error filter failed", err, {
        event: "http.errorFilter.failed",
        method: ctx.method,
        path: ctx.path,
      });
      return fallback500();
    }
  }

  async #drainInternal(): Promise<void> {
    const timeoutMs = this.#shutdownTimeout;
    const deadline = Date.now() + timeoutMs;
    if (this.#drainDelay > 0)
      await new Promise((r) => setTimeout(r, Math.min(this.#drainDelay, timeoutMs)));
    const server = this.#server;
    if (!server) {
      this.#state = "stopped";
      return;
    }
    let timedOut = false;
    const stopping = server.stop(false);
    if (this.#tracker.size > 0 && !(await this.#waitUntil(this.#tracker.waitForIdle(), deadline)))
      timedOut = true;
    if (this.#streams?.size) {
      for (const [s, c] of [...this.#streams]) {
        c.abort(new Error("HTTP server shutting down"));
        s.close();
      }
    }
    closeTrackedSockets(this.#socketContexts, "server shutting down");
    if (!(await this.#waitUntil(stopping, deadline))) timedOut = true;
    const cleanups = this.#pendingSocketCleanups;
    if (!timedOut && cleanups !== undefined && cleanups.size > 0) {
      const waitC = (async () => {
        while (cleanups.size > 0) await Promise.allSettled([...cleanups]);
      })();
      if (!(await this.#waitUntil(waitC, deadline))) timedOut = true;
    }
    if (timedOut) {
      const err = new HttpShutdownTimeoutError("graceful shutdown", timeoutMs);
      this.#tracker.abortAll(err);
      await this.#forceStop(server);
      await this.#teardown(err, "server shutting down", false);
      throw err;
    }
    this.#server = this.#url = this.#port = undefined;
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
      p.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now()));
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }
}
