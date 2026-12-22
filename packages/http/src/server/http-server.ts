// @sunxjs/transform-ignore
import type { BunRequest, Server, ServerWebSocket } from "bun";
import type { Logger, ModuleInput, ModuleRegistry } from "@sunxjs/core";
import type { CompiledTrustedProxies, RequestContext } from "../context/index.ts";
import { HttpDefinitionError, HttpShutdownTimeoutError } from "../errors.ts";
import { extractPathname } from "../middleware/index.ts";
import type { HttpModuleOptions, MiddlewareInput } from "../module.ts";
import {
  EMPTY_ROUTE_MATCHER,
  lastMatchedParams,
  matchRouteFast,
  type CompiledRouteMatcher,
} from "../routing/matcher.ts";
import type { SessionManager } from "../session/index.ts";
import { prepareSseResult, type SseStream, trackSseStream } from "../sse/index.ts";
import type { HttpMethod, HttpMiddleware, RouteInfo } from "../types.ts";
import type { ResponseSchemaMode } from "../validation/index.ts";
import type { GatewayRuntime, GatewaySocketData } from "../websocket.ts";
import { compileHttpServer } from "./compiler.ts";
import { HttpDispatcher } from "./dispatch.ts";
import { nativeRoutes } from "./native-routes.ts";
import { parseHttpServerOptions } from "./options.ts";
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
  type RouteRuntime,
} from "./types.ts";
import { checkPort, toInjectRequest } from "./utils.ts";
import {
  closeTrackedSockets,
  createWebSocketHandler,
  handleGatewayUpgrade,
  type TrackedSocketContext,
  type WebSocketRuntimeHost,
} from "./websocket.ts";

/**
 * Bun-native HTTP & WebSocket server hosting `@sunxjs/http` routes, middleware, SSE, and gateways.
 *
 * Delegates option validation (`./options.ts`), boot/route compilation (`./compiler.ts`, `./route-compiler.ts`),
 * hot-path route dispatch (`./dispatch.ts`), pooled async/timeout settlement (`./settlement.ts`),
 * request tracking (`./tracker.ts`), SSE tracking (`../sse/runtime.ts`), and WebSocket lifecycle (`./websocket.ts`).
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
  readonly #drainDelay: number;
  readonly #shutdownTimeout: number;
  readonly #tracker = new RequestTracker<RequestContext>();
  readonly #sessionManager: SessionManager;
  readonly #settle: RequestSettlement;
  readonly #dispatcher: HttpDispatcher;
  #socketContexts: Map<ServerWebSocket<GatewaySocketData>, TrackedSocketContext> | undefined;
  #pendingSocketCleanups: Set<Promise<void>> | undefined;
  #streams: Map<SseStream, RequestContext> | undefined;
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
  #routeMatcher: CompiledRouteMatcher<RouteRuntime> = EMPTY_ROUTE_MATCHER;
  #shutdown: Promise<void> | undefined;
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
    this.#drainDelay = parsed.drainDelay;
    this.#shutdownTimeout = parsed.shutdownTimeout;
    this.#sessionManager = parsed.sessionManager;
    this.#settle = new RequestSettlement(logger, this.#tracker, (stream, ctx, headers) =>
      this.#trackSse(stream, ctx, headers),
    );
    this.#dispatcher = new HttpDispatcher(
      options,
      this.#trustedProxies,
      this.#timeout,
      this.#tracker,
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
      return this.#dispatcher.handleUnmatched(
        request,
        method as HttpMethod,
        path,
        server,
        remoteAddress,
      );
    const params = lastMatchedParams;
    if (params !== undefined && (server === undefined || !("params" in request))) {
      try {
        (request as { params?: Record<string, string> }).params = params;
      } catch {
        /* native-route requests expose a read-only `params`; ctx.params uses `params` */
      }
    }
    return this.#dispatcher.handleRoute(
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
      this.#dispatcher.draining = this.#drainRequested;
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
    this.#dispatcher.draining = true;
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
    await Promise.allSettled([
      ...contexts.map((c) => Promise.resolve(c.dispose())),
      ...cleanups,
      Promise.resolve(this.#sessionManager.dispose()),
    ]);
    this.#server = this.#serverRef.current = this.#url = this.#port = undefined;
    this.#dispatcher.draining = false;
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
      sessionManager: this.#sessionManager,
      currentErrorFilter: this.#settle.errorFilter,
      mapError: this.#settle.mapError,
      prepareSse: (res, ctx, headers) =>
        prepareSseResult(
          res,
          ctx,
          () => (this.#streams ??= new Map<SseStream, RequestContext>()),
          this.#settle.logDispose,
          headers,
        ),
      trackSse: (stream, ctx, headers) => this.#trackSse(stream, ctx, headers),
    });
    this.#settle.setErrorFilter(result.errorFilter);
    this.#dispatcher.drainAllowedPaths = result.drainAllowedPaths;
    this.#dispatcher.fallbackModuleRef = result.fallbackModuleRef;
    this.#dispatcher.unmatchedBodyLimit = result.unmatchedBodyLimit;
    this.#dispatcher.unmatchedChain = result.unmatchedChain;
    this.#routes = result.routes;
    this.#runtimes = result.runtimes;
    this.#gatewayRuntimes = result.gatewayRuntimes;
    this.#routeMatcher = result.routeMatcher;
  }

  #trackSse(
    stream: SseStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ): Response {
    const streams = (this.#streams ??= new Map<SseStream, RequestContext>());
    return trackSseStream(stream, ctx, streams, this.#settle.logDispose, headers);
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
      byMethod.set(method, this.#dispatcher.buildNativeHandler(route, method));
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
