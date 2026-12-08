import type { BunRequest, Server, ServerWebSocket } from "bun";
import {
  findClassProviderModules,
  indexClassProviderModules,
  type ClassProviderDescriptor,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type ModuleRef,
  type ModuleRegistry,
} from "@sunx/core";
import {
  compileTrustedProxies,
  createHandlerInput,
  parseQuery,
  RequestContext,
  resolveClientIp,
  type CompiledTrustedProxies,
} from "../context/context.ts";
import { CookieJar } from "../cookies.ts";
import { HttpDefinitionError, HttpError, HttpShutdownTimeoutError } from "../error/errors.ts";
import { ErrorFilter, isErrorFilterClass } from "../error/filter.ts";
import { defaultStatusFor } from "../error/status.ts";
import {
  extractPathname,
  HEALTH_LIVENESS_PATH,
  type HealthCheckMiddleware,
} from "../middleware/builtin.ts";
import { composeMiddleware, type MiddlewareHandler } from "../middleware/compose.ts";
import type {
  ControllerEntry,
  ControllerInput,
  GatewayEntry,
  GatewayInput,
  HttpModuleOptions,
  MiddlewareEntry,
  MiddlewareInput,
} from "../module/options.ts";
import { discoverController, type DiscoveredRoute } from "../route/discovery.ts";
import { getControllerMetadata, getGatewayMetadata, normalizePrefix } from "../route/metadata.ts";
import {
  normalizeResult,
  prepareResponseHeaders,
  type PreparedResponseHeaders,
} from "../route/responses.ts";
import { SseStream } from "../sse/stream.ts";
import type {
  HttpContext,
  HttpMethod,
  HttpMiddleware,
  HttpMiddlewareFn,
  ReadonlyMetadataMap,
  RouteInfo,
  UpgradeContext,
  UpgradeDecision,
} from "../types.ts";
import { validateRouteInput } from "../validation/input.ts";
import { assertRouteSchemas } from "../validation/schema.ts";
import type { SocketContext } from "../ws/context.ts";
import {
  createSocketRuntime,
  discoverGateway,
  type GatewayRuntime,
  type GatewaySocketData,
} from "../ws/runtime.ts";
import { RequestTracker } from "./request-tracker.ts";
import type { HttpServerSettings } from "./settings.ts";

/** HTTP 服务器运行状态机：`idle → starting → listening → draining → stopped`。 */
export type HttpServerState = "idle" | "starting" | "listening" | "draining" | "stopped";

/** `server.fetch()` 与 `app.inject()` 接受的便捷请求构造参数。 */
export interface InjectRequestOptions {
  /** HTTP 方法；默认 `"GET"`。 */
  readonly method?: HttpMethod | (string & {});
  /** 请求路径（如 `"/users/42"`）或完整 URL；与 `path` 二选一。 */
  readonly url?: string;
  /** `url` 的别名，默认 `"/"`。 */
  readonly path?: string;
  /** 请求头。 */
  readonly headers?: Bun.HeadersInit;
  /** 自动拼接到 URL 的查询参数。 */
  readonly query?:
    | Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>
    | URLSearchParams;
  /** 请求体；普通对象自动序列化为 JSON 并补齐 `content-type`。 */
  readonly body?: unknown;
  /** 显式 JSON 请求体快捷字段（等价于序列化并设置 `content-type: application/json`）。 */
  readonly json?: unknown;
  /** 模拟对端 IP 地址，供 `ctx.ip` 与 `trustedProxies` 测试使用。 */
  readonly remoteAddress?: string;
  /** 可选外部中止信号。 */
  readonly signal?: AbortSignal;
}

/** 启动期为每条路由编译好的执行描述，避免请求热路径重复构建管线与响应头。 */
interface RouteRuntime {
  readonly info: RouteInfo;
  readonly sse: boolean;
  readonly timeoutMs: number;
  readonly moduleRef: ModuleRef;
  readonly responseHeaders: Bun.HeadersInit | undefined;
  readonly preparedHeaders: PreparedResponseHeaders | undefined;
  /** 显式 `RouteSchemas.status`；缺省时按方法使用 defaultStatus。 */
  readonly status: number | undefined;
  readonly defaultStatus: number;
  /** 非快路径路由使用的完整中间件 + 校验 + 处理器调用链；快路径路由为 `undefined`。 */
  readonly chain: MiddlewareHandler | undefined;
  /** 无 Schema、无中间件、非 SSE 路由直接调用，允许同步返回值走同步快路径。 */
  readonly invoke: (input: HttpContext) => unknown | Promise<unknown>;
  readonly fast: boolean;
}

/** 内存路由表中的动态段匹配器（支持 `:param` 与 `*` 通配符）。 */
interface DynamicRouteMatcher {
  readonly route: RouteRuntime;
  readonly method: string;
  readonly segments: readonly string[];
  readonly hasWildcard: boolean;
  readonly staticCount: number;
}

interface CompiledRouteMatcher {
  readonly staticRoutes: ReadonlyMap<string, ReadonlyMap<string, RouteRuntime>>;
  readonly dynamicRoutes: readonly DynamicRouteMatcher[];
}

type BunRouteHandler = (
  request: BunRequest,
  server: Server<GatewaySocketData>,
) => Response | undefined | Promise<Response | undefined>;

type SocketEventKind = "open" | "message" | "close" | "ping" | "pong";

const EMPTY_METADATA: ReadonlyMetadataMap = new Map() as ReadonlyMetadataMap;
const CLASS_KEYWORD_RE = /^class[\s{]/;
const UNMATCHED_ROUTE_CACHE = new Map<string, RouteInfo>();

/** 为未匹配请求返回按方法缓存的冻结 `RouteInfo`（`path: ""` 以保证日志/指标归类为 `<unmatched>`）。 */
function unmatchedRouteInfo(method: HttpMethod): RouteInfo {
  let cached = UNMATCHED_ROUTE_CACHE.get(method);
  if (!cached) {
    cached = Object.freeze({
      method,
      path: "",
      controller: "",
      handler: "",
      module: "",
      metadata: EMPTY_METADATA,
      sse: false,
    });
    if (UNMATCHED_ROUTE_CACHE.size < 32) {
      UNMATCHED_ROUTE_CACHE.set(method, cached);
    }
  }
  return cached;
}

function tokenName(token: InjectionToken<unknown>): string {
  if (typeof token === "function") return token.name || "<anonymous class>";
  if (typeof token === "symbol") return token.description ?? token.toString();
  return token;
}

/** 提取模块可读名称，兼容普通模块对象、`@Module` 类与 `DynamicModule`。 */
function moduleLabel(input: ModuleInput): string {
  if (typeof input === "function") return input.name || "<anonymous>";
  if (input && typeof input === "object") {
    const own = (input as { name?: unknown }).name;
    if (typeof own === "string" && own.length > 0) return own;
    const base = (input as { module?: unknown }).module;
    if (base !== undefined) return moduleLabel(base as ModuleInput);
  }
  return "<anonymous>";
}

/** 将路径模板归一化为结构签名（所有 `:param` 折叠为 `:*`），用于检测参数名不同但结构冲突的路由。 */
function structuralRoutePath(path: string): string {
  return path
    .split("/")
    .map((segment) => (segment.startsWith(":") ? ":*" : segment))
    .join("/");
}

function normalizeControllerEntry(input: ControllerInput): ControllerEntry {
  return typeof input === "object" && input !== null ? input : { controller: input };
}

function normalizeGatewayEntry(input: GatewayInput): GatewayEntry {
  return typeof input === "object" && input !== null ? input : { gateway: input };
}

function isDirectMiddlewareObject(input: unknown): input is HttpMiddleware {
  return (
    typeof input === "object" &&
    input !== null &&
    typeof (input as Partial<HttpMiddleware>).handle === "function"
  );
}

function isMiddlewareEntry(input: unknown): input is MiddlewareEntry {
  return typeof input === "object" && input !== null && "middleware" in input;
}

function isClassTokenFunction(
  fn: Function,
  classModules: ReadonlyMap<InjectionToken, readonly ModuleInput[]>,
): boolean {
  const proto = (fn as { prototype?: { handle?: unknown } }).prototype;
  if (proto && typeof proto.handle === "function") return true;
  if (classModules.has(fn as InjectionToken)) return true;
  return CLASS_KEYWORD_RE.test(Function.prototype.toString.call(fn));
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function unavailable(): Response {
  return new Response("Service Unavailable", {
    status: 503,
    headers: { connection: "close", "retry-after": "1" },
  });
}

function notFound(): Response {
  return Response.json({ statusCode: 404, message: "Not Found" }, { status: 404 });
}

function fallbackServerError(): Response {
  return Response.json({ statusCode: 500, message: "Internal Server Error" }, { status: 500 });
}

function safeDecodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitPathSegments(path: string): string[] {
  if (path === "/" || path === "") return [];
  const trimmed = path.startsWith("/") ? path.slice(1) : path;
  return trimmed.length === 0 ? [] : trimmed.split("/");
}

/** 为内存 `fetch()` / `inject()` 编译静态 + 动态路由匹配器，按「静态 > 参数 > 通配符」优先级排序。 */
function compileRouteMatcher(runtimes: readonly RouteRuntime[]): CompiledRouteMatcher {
  const staticRoutes = new Map<string, Map<string, RouteRuntime>>();
  const dynamicRoutes: DynamicRouteMatcher[] = [];

  for (const route of runtimes) {
    const path = route.info.path;
    if (!path.includes(":") && !path.includes("*")) {
      let byMethod = staticRoutes.get(path);
      if (!byMethod) {
        byMethod = new Map();
        staticRoutes.set(path, byMethod);
      }
      byMethod.set(route.info.method, route);
      continue;
    }

    const segments = splitPathSegments(path);
    const hasWildcard = segments.includes("*");
    let staticCount = 0;
    for (const seg of segments) {
      if (!seg.startsWith(":") && seg !== "*") staticCount++;
    }
    dynamicRoutes.push({
      route,
      method: route.info.method,
      segments,
      hasWildcard,
      staticCount,
    });
  }

  // 非通配符优先于通配符，静态段数越多优先级越高。
  dynamicRoutes.sort((a, b) => {
    if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
    if (a.staticCount !== b.staticCount) return b.staticCount - a.staticCount;
    return b.segments.length - a.segments.length;
  });

  return { staticRoutes, dynamicRoutes };
}

function matchCompiledRoute(
  matcher: CompiledRouteMatcher,
  method: string,
  rawPathname: string,
): { readonly route: RouteRuntime; readonly params?: Record<string, string> } | undefined {
  const collapsed = rawPathname.replace(/\/{2,}/g, "/");
  const normalized = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") || "/" : "/";

  const staticHit = matcher.staticRoutes.get(normalized)?.get(method);
  if (staticHit) return { route: staticHit };

  if (matcher.dynamicRoutes.length === 0) return undefined;

  const segments = splitPathSegments(normalized);
  const rawSegments = collapsed === "/" ? [] : splitPathSegments(collapsed);

  for (const candidate of matcher.dynamicRoutes) {
    if (candidate.method !== method) continue;
    const pattern = candidate.segments;
    if (!candidate.hasWildcard) {
      if (pattern.length !== segments.length) continue;
      const params: Record<string, string> = {};
      let matched = true;
      for (let i = 0; i < pattern.length; i++) {
        const expected = pattern[i]!;
        const actual = segments[i]!;
        if (expected.startsWith(":")) {
          params[expected.slice(1)] = safeDecodeParam(actual);
        } else if (expected !== actual) {
          matched = false;
          break;
        }
      }
      if (matched) return { route: candidate.route, params };
      continue;
    }

    // 支持尾部通配符（如 `/files/*` 或 `/*`）以及中间单段 `*`。
    const params: Record<string, string> = {};
    let matched = true;
    const targetSegments = collapsed.endsWith("/") && collapsed.length > 1 ? rawSegments : segments;
    for (let i = 0; i < pattern.length; i++) {
      const expected = pattern[i]!;
      if (expected === "*") {
        if (i === pattern.length - 1) {
          params["*"] = targetSegments.slice(i).map(safeDecodeParam).join("/");
          return { route: candidate.route, params };
        }
        if (i >= targetSegments.length) {
          matched = false;
          break;
        }
        params["*"] = safeDecodeParam(targetSegments[i]!);
        continue;
      }
      if (i >= targetSegments.length) {
        matched = false;
        break;
      }
      const actual = targetSegments[i]!;
      if (expected.startsWith(":")) {
        params[expected.slice(1)] = safeDecodeParam(actual);
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched && targetSegments.length === pattern.length) {
      return { route: candidate.route, params };
    }
  }

  return undefined;
}

function isBodyInitLike(value: unknown): value is Bun.BodyInit {
  return (
    typeof value === "string" ||
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof FormData ||
    value instanceof URLSearchParams ||
    value instanceof Blob ||
    value instanceof ReadableStream
  );
}

/** 将 `server.fetch()` / `app.inject()` 的便捷参数转换为标准 `Request`。 */
function toInjectRequest(input: Request | string | InjectRequestOptions): {
  readonly request: Request;
  readonly remoteAddress?: string;
} {
  if (input instanceof Request) return { request: input };
  if (typeof input === "string") {
    const url = /^https?:\/\//i.test(input)
      ? input
      : `http://localhost${input.startsWith("/") ? input : `/${input}`}`;
    return { request: new Request(url) };
  }
  const target = input.url ?? input.path ?? "/";
  const baseUrl = /^https?:\/\//i.test(target)
    ? new URL(target)
    : new URL(target.startsWith("/") ? target : `/${target}`, "http://localhost");

  if (input.query instanceof URLSearchParams) {
    for (const [k, v] of input.query.entries()) baseUrl.searchParams.append(k, v);
  } else if (input.query !== undefined) {
    for (const [key, value] of Object.entries(input.query)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) baseUrl.searchParams.append(key, item);
      } else {
        baseUrl.searchParams.append(key, String(value));
      }
    }
  }

  const method = (input.method ?? "GET").toUpperCase();
  const headers = new Headers(input.headers);
  let body: Bun.BodyInit | undefined;
  if (input.json !== undefined) {
    body = JSON.stringify(input.json);
    if (!headers.has("content-type"))
      headers.set("content-type", "application/json; charset=utf-8");
  } else if (input.body !== undefined) {
    if (isBodyInitLike(input.body)) {
      body = input.body;
    } else {
      body = JSON.stringify(input.body);
      if (!headers.has("content-type"))
        headers.set("content-type", "application/json; charset=utf-8");
    }
  }

  const request = new Request(baseUrl.href, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  return { request, remoteAddress: input.remoteAddress };
}

/**
 * Bun.serve 生命周期适配器。启动或首次 `fetch()` 时编译 Controller/Gateway/Middleware，
 * 运行期只做路由 dispatch；关闭时先排空新请求（尊重 drain 豁免），再等在途请求与长连接释放。
 */
export class HttpServer {
  readonly #options: HttpModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #logger: Logger;
  readonly #ownerModule: ModuleInput | undefined;
  readonly #prefix: string | undefined;
  readonly #trustedProxies: CompiledTrustedProxies;
  #errorFilter: ErrorFilter;
  readonly #timeout: number;
  readonly #drainDelay: number;
  readonly #shutdownTimeout: number;
  readonly #tracker = new RequestTracker<RequestContext>();
  readonly #socketContexts = new Map<
    ServerWebSocket<GatewaySocketData>,
    SocketContext & { dispose(): Promise<void> }
  >();
  readonly #pendingSocketCleanups = new Set<Promise<void>>();
  readonly #streams = new Map<SseStream, RequestContext>();
  readonly #extraMiddleware: MiddlewareInput[] = [];
  readonly #drainAllowedPaths = new Set<string>();
  #server: Server<GatewaySocketData> | undefined;
  #state: HttpServerState = "idle";
  #starting: Promise<void> | undefined;
  #compiling: Promise<void> | undefined;
  #compiled = false;
  #drainRequested = false;
  #routeRuntimes: readonly RouteRuntime[] = [];
  #routes: readonly RouteInfo[] = [];
  #gatewayRuntimes: readonly GatewayRuntime[] = [];
  #routeMatcher: CompiledRouteMatcher = { staticRoutes: new Map(), dynamicRoutes: [] };
  #unmatchedChain: MiddlewareHandler | undefined;
  #fallbackModuleRef: ModuleRef | undefined;
  #shutdown: Promise<void> | undefined;
  #url: string | undefined;
  #port: number | undefined;
  #portOverride: number | undefined;

  constructor(
    options: HttpModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    ownerModule?: ModuleInput,
  ) {
    const timeout = options.timeout ?? 30_000;
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new HttpDefinitionError("timeout must be a non-negative number.");
    const shutdownTimeout = options.shutdown?.timeout ?? 10_000;
    if (!Number.isFinite(shutdownTimeout) || shutdownTimeout <= 0)
      throw new HttpDefinitionError("shutdown.timeout must be a positive number.");
    const drainDelay = options.shutdown?.drainDelay ?? 0;
    if (!Number.isFinite(drainDelay) || drainDelay < 0)
      throw new HttpDefinitionError("shutdown.drainDelay must be a non-negative number.");
    if (
      options.shutdown?.allowDuringDrain !== undefined &&
      typeof options.shutdown.allowDuringDrain !== "function"
    ) {
      throw new HttpDefinitionError("shutdown.allowDuringDrain must be a function.");
    }
    const configuredPort = options.server?.port;
    if (
      configuredPort !== undefined &&
      (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65_535)
    ) {
      throw new HttpDefinitionError("HTTP port must be an integer between 0 and 65535.");
    }
    if (options.prefix !== undefined && typeof options.prefix !== "string") {
      throw new HttpDefinitionError("HttpModuleOptions.prefix must be a string.");
    }
    const normalizedPrefix =
      options.prefix !== undefined && options.prefix.length > 0
        ? normalizePrefix(options.prefix)
        : undefined;

    this.#options = options;
    this.#modules = modules;
    this.#logger = logger;
    this.#ownerModule = ownerModule;
    this.#prefix = normalizedPrefix === "/" ? undefined : normalizedPrefix;
    this.#trustedProxies = compileTrustedProxies(options.server?.trustedProxies);
    this.#errorFilter = new ErrorFilter(logger);
    this.#timeout = timeout;
    this.#drainDelay = drainDelay;
    this.#shutdownTimeout = shutdownTimeout;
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
  get routes(): readonly RouteInfo[] {
    return this.#routes;
  }
  get gatewayPaths(): readonly string[] {
    return this.#gatewayRuntimes.map((gateway) => gateway.path);
  }
  get activeRequests(): number {
    return this.#tracker.size;
  }

  /** 在启动或首次 `fetch()` 编译路由前追加全局中间件（支持 DI token、实例对象或函数）。 */
  use(...middlewares: readonly MiddlewareInput[]): this {
    if (this.#state !== "idle" || this.#compiled || this.#compiling !== undefined) {
      throw new HttpDefinitionError(
        `Cannot register middleware after routes have been compiled or in state "${this.#state}".`,
      );
    }
    this.#extraMiddleware.push(...middlewares);
    return this;
  }

  /** 向订阅指定 WebSocket topic 的全部客户端广播消息；服务器未监听时返回 `0`。 */
  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number {
    if (!this.#server) return 0;
    return this.#server.publish(topic, data as never, compress);
  }

  /**
   * 零端口内存请求分发：未监听时懒编译路由并完整执行路由匹配、全局/控制器/方法中间件、
   * 输入校验、Cookie、SSE 与 `ErrorFilter` 管线，无需打开 TCP 端口。
   */
  async fetch(input: Request | string | InjectRequestOptions): Promise<Response> {
    if (this.#state === "stopped") {
      throw new HttpDefinitionError('Cannot handle request in state "stopped".');
    }
    await this.#ensureCompiled();
    const { request, remoteAddress } = toInjectRequest(input);
    const method = request.method.toUpperCase();
    const pathname = extractPathname(request.url);
    const matched = matchCompiledRoute(this.#routeMatcher, method, pathname);
    if (matched) {
      if (matched.params !== undefined && !("params" in request)) {
        Object.defineProperty(request, "params", {
          value: matched.params,
          enumerable: true,
          configurable: true,
        });
      }
      return this.#handleRoute(matched.route, request as BunRequest, undefined, remoteAddress);
    }
    return this.#handleUnmatched(request as BunRequest, undefined, remoteAddress);
  }

  /** @internal `HttpFactory.listen(port)` 在启动前覆盖 `server.port`。 */
  setPort(port: number): void {
    if (this.#state !== "idle") {
      throw new HttpDefinitionError(`Cannot change the HTTP port in state "${this.#state}".`);
    }
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new HttpDefinitionError("HTTP port must be an integer between 0 and 65535.");
    }
    this.#portOverride = port;
  }

  /** 所有 bootstrap 钩子成功后开始监听，避免在应用尚未就绪时接流量。 */
  async onApplicationReady(): Promise<void> {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot start HTTP server in state "${this.#state}".`);
    this.#state = "starting";
    const startPromise = this.#start();
    const startSettled = startPromise.then(
      () => undefined,
      () => undefined,
    );
    this.#starting = startSettled;
    try {
      await startPromise;
      // 启动期间若外部调用了 `drain()`，保持 draining 状态交由 `#drainInternal` 停止刚启动的实例。
      this.#state = this.#drainRequested ? "draining" : "listening";
    } catch (cause) {
      this.#state = "stopped";
      throw cause;
    } finally {
      if (this.#starting === startSettled) this.#starting = undefined;
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.drain();
  }

  /** 标准异步释放协议（支持 `await using server`），等价于 `dispose()`。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  /** 容器销毁阶段兜底释放：强制关闭服务器、长连接与所有剩余请求/连接作用域。 */
  async dispose(): Promise<void> {
    if (this.#shutdown) {
      try {
        await this.#shutdown;
      } catch {
        /* 原始关闭错误已上报 */
      }
    } else if (this.#starting) {
      await this.#starting;
    }
    const server = this.#server;
    this.#server = undefined;
    if (server) await this.#forceStop(server);
    const disposedReason = new Error("HTTP server disposed");
    for (const [stream, ctx] of [...this.#streams]) {
      ctx.abort(disposedReason);
      stream.close();
    }
    this.#streams.clear();
    for (const socket of [...this.#socketContexts.keys()]) {
      try {
        socket.close(1001, "server disposed");
      } catch {
        /* already closed */
      }
    }
    const contexts = [...this.#socketContexts.values(), ...this.#tracker.active()];
    this.#socketContexts.clear();
    this.#tracker.clear();
    const pendingSocketCleanups = [...this.#pendingSocketCleanups];
    this.#pendingSocketCleanups.clear();
    await Promise.allSettled([
      ...contexts.map((context) => Promise.resolve(context.dispose())),
      ...pendingSocketCleanups,
    ]);
    this.#state = "stopped";
    this.#url = undefined;
    this.#port = undefined;
  }

  /** 停止接收新请求并等待在途请求与长连接收敛；幂等且兼容在 `starting` 阶段调用。 */
  drain(): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    if (this.#state === "idle" || this.#state === "stopped") return Promise.resolve();
    this.#drainRequested = true;
    this.#tracker.draining = true;
    this.#state = "draining";
    const pendingStart = this.#starting;
    this.#shutdown = (async () => {
      if (pendingStart) await pendingStart;
      await this.#drainInternal();
    })();
    return this.#shutdown;
  }

  /** 幂等编译全部 Controller、Gateway、Middleware、ErrorFilter 与路由匹配表（不绑定端口）。 */
  #ensureCompiled(): Promise<void> {
    if (this.#compiled) return Promise.resolve();
    if (this.#compiling) return this.#compiling;
    const task = this.#compile().then(
      () => {
        this.#compiled = true;
      },
      (error) => {
        if (this.#compiling === task) this.#compiling = undefined;
        throw error;
      },
    );
    this.#compiling = task;
    return task;
  }

  async #compile(): Promise<void> {
    const refs = new Map<ModuleInput, ModuleRef>();
    const moduleRef = (definition: ModuleInput): ModuleRef => {
      let ref = refs.get(definition);
      if (!ref) {
        ref = this.#modules.module(definition);
        refs.set(definition, ref);
      }
      return ref;
    };
    for (const module of this.#options.modules ?? []) {
      try {
        moduleRef(module);
      } catch (cause) {
        throw new HttpDefinitionError(
          `HttpModuleOptions.modules contains "${moduleLabel(module)}", which is not part of the application graph. ` +
            "Import it in the root module or add it to HttpModuleOptions.imports.",
          { cause },
        );
      }
    }

    const classProviders = this.#modules.classProviders();
    this.#errorFilter = await this.#resolveErrorFilter(classProviders);
    const classModules = indexClassProviderModules(classProviders);

    const resolveModule = (
      token: InjectionToken,
      explicit: ModuleInput | undefined,
      role: string,
    ): ModuleInput => {
      if (explicit !== undefined) return explicit;
      const inferred = classModules.get(token);
      if (inferred === undefined || inferred.length === 0) {
        throw new HttpDefinitionError(
          `Cannot infer module for ${role} "${tokenName(token)}"; declare it as a class Provider or pass an explicit module.`,
        );
      }
      if (inferred.length > 1) {
        const modules = inferred.map((module) => moduleLabel(module)).join(", ");
        throw new HttpDefinitionError(
          `Ambiguous module for ${role} "${tokenName(token)}": declared in ${modules}. Pass an explicit module.`,
        );
      }
      return inferred[0]!;
    };

    const controllers = (this.#options.controllers ?? []).map(normalizeControllerEntry);
    const gatewayEntries = (this.#options.gateways ?? []).map(normalizeGatewayEntry);
    // 默认扫描全图；显式 controllers/gateways 或 modules 时只使用显式范围。
    const scanAll =
      this.#options.modules === undefined &&
      this.#options.controllers === undefined &&
      this.#options.gateways === undefined;
    const discoveredModules = scanAll ? undefined : new Set(this.#options.modules ?? []);
    if (scanAll || discoveredModules!.size > 0) {
      const controllerTokens = new Set(controllers.map((entry) => entry.controller));
      const gatewayTokens = new Set(gatewayEntries.map((entry) => entry.gateway));
      for (const descriptor of classProviders) {
        if (discoveredModules !== undefined && !discoveredModules.has(descriptor.module)) continue;
        const token = descriptor.token as InjectionToken<object>;
        if (!controllerTokens.has(token) && getControllerMetadata(descriptor.ctor)) {
          controllerTokens.add(token);
          controllers.push(
            scanAll ? { controller: token } : { controller: token, module: descriptor.module },
          );
        }
        if (!gatewayTokens.has(token) && getGatewayMetadata(descriptor.ctor)) {
          gatewayTokens.add(token);
          gatewayEntries.push(
            scanAll ? { gateway: token } : { gateway: token, module: descriptor.module },
          );
        }
      }
    }

    const middlewareFor = (
      entries: readonly MiddlewareInput[] | undefined,
    ): Promise<HttpMiddleware[]> =>
      this.#resolveMiddleware(moduleRef, resolveModule, classModules, entries);

    const globalMiddlewareInputs = [...(this.#options.middleware ?? []), ...this.#extraMiddleware];
    const globalMiddleware = await middlewareFor(globalMiddlewareInputs);

    // 自动收集内置 healthCheck() 中间件声明的 liveness 路径，用于排空期豁免。
    this.#drainAllowedPaths.clear();
    for (const mw of globalMiddleware) {
      const livenessPath = (mw as HealthCheckMiddleware)[HEALTH_LIVENESS_PATH];
      if (typeof livenessPath === "string" && livenessPath.length > 0) {
        this.#drainAllowedPaths.add(normalizePrefix(livenessPath));
      }
    }

    const runtimes: RouteRuntime[] = [];
    const routeKeys = new Map<string, RouteInfo>();
    const routeStructuralPaths = new Set<string>();

    for (const entry of controllers) {
      const controllerModule = resolveModule(entry.controller, entry.module, "controller");
      const ref = moduleRef(controllerModule);
      const controller = await ref.resolve(entry.controller);
      if (!controller || typeof controller !== "object")
        throw new HttpDefinitionError("Controller must resolve to an object.");
      const entryControllerMiddleware = await middlewareFor(entry.middleware);
      const name = tokenName(entry.controller);
      // 直接读取编译后的模块名，准确支持 `@Module` 类与 `DynamicModule`。
      const discovered = discoverController(controller, {
        controllerName: name,
        moduleName: ref.name,
        prefix: this.#prefix,
      });
      const classDecoratorMiddleware =
        discovered.length > 0 && discovered[0]!.classMiddleware.length > 0
          ? await middlewareFor(discovered[0]!.classMiddleware)
          : [];
      const baseMiddleware = [
        ...globalMiddleware,
        ...entryControllerMiddleware,
        ...classDecoratorMiddleware,
      ];

      for (const route of discovered) {
        const exactKey = `${route.info.method} ${route.info.path}`;
        const structuralPath = structuralRoutePath(route.info.path);
        const structuralKey = `${route.info.method} ${structuralPath}`;
        const existing = routeKeys.get(structuralKey);
        if (existing) {
          if (existing.path === route.info.path) {
            throw new HttpDefinitionError(
              `Route collision: ${exactKey} is declared by ${existing.controller}.${existing.handler} and ${name}.${route.info.handler}.`,
            );
          }
          throw new HttpDefinitionError(
            `Route collision: ${exactKey} conflicts with ${existing.method} ${existing.path} ` +
              `(declared by ${existing.controller}.${existing.handler} and ${name}.${route.info.handler}).`,
          );
        }
        routeKeys.set(structuralKey, route.info);
        routeStructuralPaths.add(structuralPath);

        const routeMiddleware =
          route.methodMiddleware.length > 0
            ? [...baseMiddleware, ...(await middlewareFor(route.methodMiddleware))]
            : baseMiddleware;
        runtimes.push(this.#routeRuntime(ref, route, routeMiddleware, route.timeoutMs));
      }
    }

    const gateways: GatewayRuntime[] = [];
    const gatewayStructuralPaths = new Set<string>();
    for (const entry of gatewayEntries) {
      const gatewayModule = resolveModule(entry.gateway, entry.module, "gateway");
      const ref = moduleRef(gatewayModule);
      const instance = await ref.resolve(entry.gateway);
      if (!instance || typeof instance !== "object")
        throw new HttpDefinitionError("Gateway must resolve to an object.");
      const gateway = discoverGateway(instance, tokenName(entry.gateway), ref, ref.name);
      const structuralPath = structuralRoutePath(gateway.path);
      if (gatewayStructuralPaths.has(structuralPath))
        throw new HttpDefinitionError(`Gateway path collision: ${gateway.path}.`);
      if (routeStructuralPaths.has(structuralPath)) {
        throw new HttpDefinitionError(`Gateway path ${gateway.path} conflicts with an HTTP route.`);
      }
      gatewayStructuralPaths.add(structuralPath);
      gateways.push(gateway);
    }

    // 选择未匹配请求上下文使用的模块作用域引用（优先 HttpModule 自身，否则首个已解析模块）。
    let fallbackRef: ModuleRef | undefined;
    if (this.#ownerModule !== undefined) {
      try {
        fallbackRef = moduleRef(this.#ownerModule);
      } catch {
        // 独立构造测试时 ownerModule 可能未进入图。
      }
    }
    this.#fallbackModuleRef = fallbackRef ?? refs.values().next().value;

    // 仅当存在全局中间件或自定义 ErrorFilter 时，让未匹配请求（404 / OPTIONS 预检 / 探针）经过管线；否则保留极速 404 快路径。
    if (globalMiddleware.length === 0 && this.#options.onError === undefined) {
      this.#unmatchedChain = undefined;
    } else {
      const unmatchedTerminal: MiddlewareHandler = (ctx) =>
        this.#mapError(new HttpError(404, "Not Found"), ctx);
      this.#unmatchedChain = composeMiddleware(globalMiddleware, unmatchedTerminal);
    }

    this.#routeRuntimes = runtimes;
    this.#routes = Object.freeze(runtimes.map((route) => route.info));
    this.#gatewayRuntimes = Object.freeze(gateways);
    this.#routeMatcher = compileRouteMatcher(runtimes);
  }

  /** 启动期确保编译完成并调用 `Bun.serve` 开启监听。 */
  async #start(): Promise<void> {
    await this.#ensureCompiled();

    const table: Record<string, Record<string, BunRouteHandler>> = {};
    for (const route of this.#routeRuntimes) {
      const byMethod = table[route.info.path] ?? (table[route.info.path] = {});
      byMethod[route.info.method] = (request, server) => this.#handleRoute(route, request, server);
    }
    for (const gateway of this.#gatewayRuntimes) {
      const byMethod = table[gateway.path] ?? (table[gateway.path] = {});
      byMethod.GET = (request, server) => this.#upgrade(gateway, request, server);
    }

    const settings: HttpServerSettings = this.#options.server ?? {};
    this.#server = Bun.serve<GatewaySocketData>({
      port: this.#portOverride ?? settings.port ?? 3000,
      ...(settings.hostname === undefined ? {} : { hostname: settings.hostname }),
      ...(settings.tls === undefined ? {} : { tls: settings.tls }),
      ...(settings.idleTimeout === undefined ? {} : { idleTimeout: settings.idleTimeout }),
      ...(settings.maxRequestBodySize === undefined
        ? {}
        : { maxRequestBodySize: settings.maxRequestBodySize }),
      ...(settings.development === undefined ? {} : { development: settings.development }),
      routes: table as never,
      fetch: (request, server) => this.#handleUnmatched(request as BunRequest, server),
      ...(this.#gatewayRuntimes.length === 0
        ? {}
        : { websocket: this.#websocketHandler() as never }),
    });
    this.#url = this.#server.url.href;
    this.#port = this.#server.port;
    this.#logger.info("HTTP server listening", {
      event: "http.server.listening",
      url: this.#url,
      routes: this.#routes.map((route) => `${route.method} ${route.path}`),
      gateways: this.#gatewayRuntimes.map((gateway) => gateway.path),
    });
  }

  /** 启动期从容器解析自定义 `ErrorFilter` 类，未配置时使用默认过滤器。 */
  async #resolveErrorFilter(
    classProviders: readonly ClassProviderDescriptor[],
  ): Promise<ErrorFilter> {
    const handler = this.#options.onError;
    if (handler === undefined) return new ErrorFilter(this.#logger);
    if (!isErrorFilterClass(handler)) {
      throw new HttpDefinitionError(
        "onError must be an ErrorFilter class registered as a class Provider.",
      );
    }

    const modules = findClassProviderModules(classProviders, handler, { matchConstructor: true });
    if (modules.length === 0) {
      throw new HttpDefinitionError(
        `onError filter "${handler.name || "<anonymous>"}" must be registered as a class Provider in an imported module.`,
      );
    }
    if (modules.length > 1) {
      throw new HttpDefinitionError(
        `Ambiguous module for onError filter "${handler.name || "<anonymous>"}": declared in ${modules.map((module) => moduleLabel(module)).join(", ")}. ` +
          "Register it in exactly one module.",
      );
    }
    const targetModule = modules[0]!;
    const descriptor =
      classProviders.find(
        (candidate) => candidate.module === targetModule && candidate.token === handler,
      ) ??
      classProviders.find(
        (candidate) => candidate.module === targetModule && candidate.ctor === handler,
      )!;
    const instance = await this.#modules.module(descriptor.module).resolve(descriptor.token);
    if (!(instance instanceof ErrorFilter)) {
      throw new HttpDefinitionError(
        `onError filter "${handler.name || "<anonymous>"}" must resolve to an ErrorFilter instance.`,
      );
    }
    return instance;
  }

  /**
   * 为单条路由构建运行时描述：预归一化响应头，并为快路径跳过异步管线闭包分配。
   * 当存在中间件、校验或 SSE 时，将 `ErrorFilter` 置于最内层终端内，使错误响应与错误日志均完整流经外层中间件（日志/追踪/CORS/安全头）。
   */
  #routeRuntime(
    moduleRef: ModuleRef,
    route: DiscoveredRoute,
    middleware: readonly HttpMiddleware[],
    timeoutMs: number | undefined,
  ): RouteRuntime {
    const requested = timeoutMs ?? this.#timeout;
    const timeout = route.sse ? 0 : requested;
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new HttpDefinitionError("Route timeout must be a non-negative number.");
    const schemas = route.schemas;
    assertRouteSchemas(schemas);
    const hasInputSchema =
      schemas !== undefined &&
      (schemas.params !== undefined ||
        schemas.query !== undefined ||
        schemas.headers !== undefined ||
        schemas.body !== undefined);
    const status = route.info.status;
    const defaultStatus = route.sse ? 200 : defaultStatusFor(route.info.method);
    const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
    const fast = middleware.length === 0 && !route.sse && !hasInputSchema;

    let chain: MiddlewareHandler | undefined;
    if (!fast) {
      const handler: MiddlewareHandler = async (ctx) => {
        try {
          const input =
            schemas === undefined || !hasInputSchema
              ? ctx
              : createHandlerInput(ctx as RequestContext, await validateRouteInput(schemas, ctx));
          let result = await route.handler(input);
          if (route.sse)
            result = this.#prepareSse(result, ctx as RequestContext, preparedHeaders?.raw);
          else if (result instanceof SseStream)
            result = this.#trackSse(result, ctx as RequestContext, preparedHeaders?.raw);
          return normalizeResult(result as never, preparedHeaders, status, defaultStatus);
        } catch (error) {
          return this.#mapError(error, ctx);
        }
      };
      chain = composeMiddleware(middleware, handler);
    }

    return {
      info: route.info,
      sse: route.sse,
      timeoutMs: timeout,
      moduleRef,
      responseHeaders: route.responseHeaders,
      preparedHeaders,
      status,
      defaultStatus,
      chain,
      invoke: route.handler,
      fast,
    };
  }

  /** 解析混合中间件列表：支持直接实例对象、纯函数、DI Token 与完整 `MiddlewareEntry`。 */
  async #resolveMiddleware(
    moduleRef: (definition: ModuleInput) => ModuleRef,
    resolveModule: (
      token: InjectionToken,
      explicit: ModuleInput | undefined,
      role: string,
    ) => ModuleInput,
    classModules: ReadonlyMap<InjectionToken, readonly ModuleInput[]>,
    inputs: readonly MiddlewareInput[] | undefined,
  ): Promise<HttpMiddleware[]> {
    if (!inputs || inputs.length === 0) return [];
    const resolved: HttpMiddleware[] = [];
    for (const input of inputs) {
      if (isDirectMiddlewareObject(input)) {
        resolved.push(input);
        continue;
      }
      if (typeof input === "function" && !isClassTokenFunction(input, classModules)) {
        const fn = input as HttpMiddlewareFn;
        resolved.push({ handle: (ctx, next) => fn(ctx, next) });
        continue;
      }
      let token: InjectionToken<HttpMiddleware>;
      let explicitModule: ModuleInput | undefined;
      if (isMiddlewareEntry(input)) {
        token = input.middleware;
        explicitModule = input.module;
      } else if (
        typeof input === "function" ||
        typeof input === "string" ||
        typeof input === "symbol"
      ) {
        token = input as InjectionToken<HttpMiddleware>;
      } else {
        throw new HttpDefinitionError(
          "Middleware entry must be an HttpMiddleware object, function, DI token, or { middleware, module? }.",
        );
      }
      const middlewareModule = resolveModule(token, explicitModule, "middleware");
      const instance = await moduleRef(middlewareModule).resolve(token);
      if (!instance || typeof (instance as HttpMiddleware).handle !== "function") {
        throw new HttpDefinitionError(`Middleware "${tokenName(token)}" must implement handle().`);
      }
      resolved.push(instance as HttpMiddleware);
    }
    return resolved;
  }

  #isAllowedDuringDrain(request: Request): boolean {
    if (
      this.#drainAllowedPaths.size > 0 &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const pathname = normalizePrefix(extractPathname(request.url));
      if (this.#drainAllowedPaths.has(pathname)) return true;
    }
    const predicate = this.#options.shutdown?.allowDuringDrain;
    if (!predicate) return false;
    try {
      return predicate(request) === true;
    } catch {
      return false;
    }
  }

  #prepareSse(
    result: unknown,
    ctx: RequestContext,
    responseHeaders: Bun.HeadersInit | undefined,
  ): unknown {
    if (result instanceof Response) return result;
    const stream =
      result instanceof SseStream
        ? result
        : isAsyncIterable(result)
          ? SseStream.from(result as AsyncIterable<never>)
          : undefined;
    if (!stream)
      throw new HttpError(500, "SSE handler must return SseStream, AsyncIterable or Response.");
    return this.#trackSse(stream, ctx, responseHeaders);
  }

  /** 将 SSE 流交由长连接表管理，并延迟请求作用域释放直至流关闭。 */
  #trackSse(
    stream: SseStream,
    ctx: RequestContext,
    responseHeaders: Bun.HeadersInit | undefined,
  ): Response {
    ctx.deferDispose();
    this.#streams.set(stream, ctx);
    stream.onClose(() => {
      this.#streams.delete(stream);
      if (!ctx.signal.aborted) ctx.abort(new Error("SSE stream closed"));
      void Promise.resolve(ctx.dispose()).catch((cause) =>
        this.#logger.error("HTTP request scope dispose failed", cause, {
          event: "http.scope.disposeFailed",
        }),
      );
    });
    return stream.toResponse(responseHeaders);
  }

  /** 未匹配请求入口：存在全局中间件或自定义 ErrorFilter 时走统一中间件管线，否则直接返回 404 快路径。 */
  #handleUnmatched(
    request: BunRequest,
    server: Server<GatewaySocketData> | undefined,
    remoteAddress?: string,
  ): Response | Promise<Response> {
    const draining = this.#state === "draining" || this.#tracker.draining;
    const allowDuringDrain = draining ? this.#isAllowedDuringDrain(request) : false;
    if (draining && !allowDuringDrain) return unavailable();

    if (!this.#unmatchedChain) return notFound();

    const method = request.method.toUpperCase() as HttpMethod;
    const ctx = new RequestContext(request, unmatchedRouteInfo(method), this.#fallbackModuleRef, {
      method,
      path: extractPathname(request.url),
      server,
      remoteAddress,
      trustedProxies: this.#trustedProxies,
    });
    if (!this.#tracker.begin(ctx, allowDuringDrain)) return unavailable();

    let pending: Promise<Response>;
    try {
      pending = this.#unmatchedChain(ctx);
    } catch (error) {
      return this.#handleFailureWithTimeout(this.#timeout, ctx, error);
    }
    const work = this.#executeChain(ctx, pending);
    return this.#timeout > 0 ? this.#withTimeout(work, ctx, this.#timeout) : work;
  }

  /** 单条路由请求入口：同步快路径零 Set 增删、零额外 Promise；异步与失败路径纳入 RequestTracker。 */
  #handleRoute(
    route: RouteRuntime,
    request: BunRequest,
    server: Server<GatewaySocketData> | undefined,
    remoteAddress?: string,
  ): Response | Promise<Response> {
    const draining = this.#state === "draining" || this.#tracker.draining;
    const allowDuringDrain = draining ? this.#isAllowedDuringDrain(request) : false;
    if (draining && !allowDuringDrain) return unavailable();

    const ctx = new RequestContext(request, route.info, route.moduleRef, {
      server,
      remoteAddress,
      trustedProxies: this.#trustedProxies,
    });

    if (route.fast) {
      let result: unknown;
      try {
        result = route.invoke(ctx);
      } catch (error) {
        if (!this.#tracker.begin(ctx, allowDuringDrain)) {
          this.#disposeDetached(ctx);
          return unavailable();
        }
        return this.#handleFailureWithTimeout(route.timeoutMs, ctx, error);
      }
      if (isThenable(result)) {
        if (!this.#tracker.begin(ctx, allowDuringDrain)) {
          // 处理器同步阶段自行触发了 drain()：挂接空 catch 避免未处理拒绝。
          void Promise.resolve(result).catch(() => undefined);
          this.#disposeDetached(ctx);
          return unavailable();
        }
        const work = this.#executeResult(route, ctx, result);
        return route.timeoutMs > 0 ? this.#withTimeout(work, ctx, route.timeoutMs) : work;
      }
      try {
        const output =
          result instanceof SseStream
            ? this.#trackSse(result, ctx, route.preparedHeaders?.raw)
            : result;
        const response = ctx.applyCookies(
          normalizeResult(
            output as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
          ),
        );
        if (ctx.deferred) return response;
        const disposal = ctx.dispose();
        if (!disposal) return response;
        // 同步处理器访问了 `ctx.scope` 需要异步销毁时，再纳入 tracker 等待销毁完成。
        const tracked = this.#tracker.begin(ctx, allowDuringDrain);
        return disposal.then(
          () => {
            if (tracked) this.#tracker.finish(ctx);
            return response;
          },
          (cause) => {
            this.#logger.error("HTTP request scope dispose failed", cause, {
              event: "http.scope.disposeFailed",
            });
            if (tracked) this.#tracker.finish(ctx);
            return response;
          },
        );
      } catch (error) {
        if (!this.#tracker.begin(ctx, allowDuringDrain)) {
          this.#disposeDetached(ctx);
          return unavailable();
        }
        return this.#handleFailureWithTimeout(route.timeoutMs, ctx, error);
      }
    }

    if (!this.#tracker.begin(ctx, allowDuringDrain)) return unavailable();
    let pending: Promise<Response>;
    try {
      pending = route.chain!(ctx);
    } catch (error) {
      return this.#handleFailureWithTimeout(route.timeoutMs, ctx, error);
    }
    const work = this.#executeChain(ctx, pending);
    return route.timeoutMs > 0 ? this.#withTimeout(work, ctx, route.timeoutMs) : work;
  }

  #disposeDetached(ctx: RequestContext): void {
    if (ctx.deferred) return;
    const disposal = ctx.dispose();
    if (disposal) {
      void disposal.catch((cause) =>
        this.#logger.error("HTTP request scope dispose failed", cause, {
          event: "http.scope.disposeFailed",
        }),
      );
    }
  }

  /** 同步快路径收敛清理：`ctx.dispose()` 返回 `undefined` 时不分配额外 Promise 或微任务。 */
  #completeAsync(ctx: RequestContext): Promise<void> | undefined {
    if (!ctx.deferred) {
      let disposal: Promise<void> | undefined;
      try {
        disposal = ctx.dispose();
      } catch (cause) {
        this.#logger.error("HTTP request scope dispose failed", cause, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
        return undefined;
      }
      if (disposal) {
        return disposal.then(
          () => {
            this.#tracker.finish(ctx);
          },
          (cause) => {
            this.#logger.error("HTTP request scope dispose failed", cause, {
              event: "http.scope.disposeFailed",
            });
            this.#tracker.finish(ctx);
          },
        );
      }
    }
    this.#tracker.finish(ctx);
    return undefined;
  }

  async #executeResult(
    route: RouteRuntime,
    ctx: RequestContext,
    pending: PromiseLike<unknown>,
  ): Promise<Response> {
    try {
      let result = await pending;
      if (result instanceof SseStream)
        result = this.#trackSse(result, ctx, route.preparedHeaders?.raw);
      return ctx.applyCookies(
        normalizeResult(result as never, route.preparedHeaders, route.status, route.defaultStatus),
      );
    } catch (error) {
      return this.#safeApplyCookies(ctx, await this.#mapError(error, ctx));
    } finally {
      const cleanup = this.#completeAsync(ctx);
      if (cleanup) await cleanup;
    }
  }

  async #executeChain(ctx: RequestContext, pending: Promise<Response>): Promise<Response> {
    try {
      const response = await pending;
      if (!(response instanceof Response)) {
        throw new HttpError(500, "HTTP middleware must return a Response.", { expose: false });
      }
      return ctx.applyCookies(response);
    } catch (error) {
      // 外层安全兜底：捕获中间件自身抛出的异常或非法返回值。
      return this.#safeApplyCookies(ctx, await this.#mapError(error, ctx));
    } finally {
      const cleanup = this.#completeAsync(ctx);
      if (cleanup) await cleanup;
    }
  }

  #handleFailureWithTimeout(
    timeoutMs: number,
    ctx: RequestContext,
    error: unknown,
  ): Promise<Response> {
    const work = (async () => {
      try {
        return this.#safeApplyCookies(ctx, await this.#mapError(error, ctx));
      } finally {
        const cleanup = this.#completeAsync(ctx);
        if (cleanup) await cleanup;
      }
    })();
    return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
  }

  /**
   * 为在途异步请求施加单次超时竞态（通过 `RequestTracker.scheduleTimeout` 复用粗粒度共享超时轮）：
   * 1. 通过单一 `settled` 标记保证超时一旦触发即锁定 504 胜出，杜绝协作取消处理器抢跑覆盖超时响应；
   * 2. 超时响应交付时立即调用幂等 `#tracker.finish(ctx)`，防止挂死处理器永久泄漏并阻塞优雅关闭；
   * 3. 仅在非 `ctx.deferred` 时释放作用域并记录销毁错误。
   */
  #withTimeout(work: Promise<Response>, ctx: RequestContext, timeoutMs: number): Promise<Response> {
    return new Promise<Response>((resolve) => {
      let settled = false;
      const cancelTimeout = this.#tracker.scheduleTimeout(timeoutMs, () => {
        if (settled) return;
        settled = true;
        const error = new HttpError(504, "Request timed out");
        ctx.abort(error);
        void this.#mapError(error, ctx)
          .then((response) => this.#safeApplyCookies(ctx, response))
          .then((response) => {
            this.#tracker.finish(ctx);
            resolve(response);
          })
          .finally(() => {
            this.#tracker.finish(ctx);
            if (!ctx.deferred) {
              const disposal = ctx.dispose();
              if (disposal) {
                void disposal.catch((cause) =>
                  this.#logger.error("HTTP request scope dispose failed", cause, {
                    event: "http.scope.disposeFailed",
                  }),
                );
              }
            }
          });
      });

      work.then(
        (response) => {
          if (settled) return;
          settled = true;
          cancelTimeout();
          resolve(response);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cancelTimeout();
          void this.#mapError(error, ctx)
            .then((response) => this.#safeApplyCookies(ctx, response))
            .then((response) => {
              this.#tracker.finish(ctx);
              resolve(response);
            });
        },
      );
    });
  }

  #safeApplyCookies(ctx: RequestContext, response: Response): Response {
    try {
      return ctx.applyCookies(response);
    } catch (cause) {
      this.#logger.error("Failed to apply cookies to error response", cause, {
        event: "http.cookies.applyFailed",
        method: ctx.method,
        path: ctx.path,
      });
      return response;
    }
  }

  /** 通过容器解析的 `ErrorFilter` 映射异常；过滤器抛错或返回非 `Response` 时回退通用 500 JSON。 */
  async #mapError(error: unknown, ctx: HttpContext): Promise<Response> {
    try {
      const response = await this.#errorFilter.handleError(error, ctx);
      if (response instanceof Response) return response;
      this.#logger.error("HTTP error filter did not return a Response", undefined, {
        event: "http.errorFilter.invalidResponse",
        method: ctx.method,
        path: ctx.path,
      });
      return fallbackServerError();
    } catch (filterError) {
      this.#logger.error("HTTP error filter failed", filterError, {
        event: "http.errorFilter.failed",
        method: ctx.method,
        path: ctx.path,
      });
      return fallbackServerError();
    }
  }

  /** WebSocket 升级入口：支持 `{ allow, data? }` 透传自定义连接数据，并在异步 `@OnUpgrade` 前后双重校验排空状态。 */
  async #upgrade(
    gateway: GatewayRuntime,
    request: BunRequest,
    server: Server<GatewaySocketData>,
  ): Promise<Response | undefined> {
    if (this.#state !== "listening" || this.#tracker.draining) return unavailable();
    let customData: Readonly<Record<string, unknown>> | undefined;
    try {
      if (gateway.upgrade) {
        let query: URLSearchParams | undefined;
        let cookies: CookieJar | undefined;
        let ipResolved = false;
        let ipValue: string | undefined;
        const trustedProxies = this.#trustedProxies;
        const upgradeContext: UpgradeContext = {
          request,
          gateway: gateway.name,
          path: gateway.path,
          headers: request.headers,
          get query(): URLSearchParams {
            if (!query) query = parseQuery(request.url);
            return query;
          },
          get cookies(): CookieJar {
            if (!cookies) cookies = new CookieJar(request);
            return cookies;
          },
          get ip(): string | undefined {
            if (!ipResolved) {
              ipResolved = true;
              ipValue = resolveClientIp(
                request,
                server.requestIP(request)?.address,
                trustedProxies,
              );
            }
            return ipValue;
          },
        };
        const result = await gateway.upgrade(upgradeContext);
        if (result instanceof Response) return result;
        if (result === false) return new Response("Forbidden", { status: 403 });
        if (
          result !== undefined &&
          result !== true &&
          typeof result === "object" &&
          result !== null &&
          "allow" in result
        ) {
          const decision = result as UpgradeDecision;
          if (!decision.allow) return new Response("Forbidden", { status: 403 });
          if (
            decision.data !== undefined &&
            decision.data !== null &&
            typeof decision.data === "object"
          ) {
            customData = Object.freeze({ ...decision.data });
          }
        }
      }
    } catch (cause) {
      this.#logger.error("WebSocket upgrade rejected by handler", cause, {
        event: "http.ws.upgradeRejected",
        gateway: gateway.name,
        path: gateway.path,
      });
      return new Response("Upgrade failed", { status: 500 });
    }
    if (this.#state !== "listening" || this.#tracker.draining) return unavailable();
    if (
      server.upgrade(request, {
        data: { gateway, ...(customData === undefined ? {} : { data: customData }) },
      })
    ) {
      return undefined;
    }
    return new Response("WebSocket upgrade failed", { status: 400 });
  }

  #websocketHandler() {
    return {
      open: (ws: ServerWebSocket<GatewaySocketData>) => {
        const ctx = createSocketRuntime(ws);
        this.#socketContexts.set(ws, ctx);
        void this.#invokeSocket("open", ctx, ws);
      },
      message: (ws: ServerWebSocket<GatewaySocketData>, message: string | Buffer) => {
        const ctx = this.#socketContexts.get(ws);
        if (!ctx) return;
        const payload =
          typeof message === "string"
            ? message
            : message instanceof Uint8Array
              ? message
              : new Uint8Array(message);
        void this.#invokeSocket("message", ctx, ws, payload);
      },
      close: (ws: ServerWebSocket<GatewaySocketData>, code: number, reason: string) => {
        const ctx = this.#socketContexts.get(ws);
        this.#socketContexts.delete(ws);
        if (!ctx) return;
        // 异步 `@OnClose` 期间保持 `ctx.scope` 与 `ctx.signal` 有效，执行完毕后再释放连接作用域。
        const pending = this.#invokeSocket("close", ctx, ws, code, reason);
        const disposeContext = (): Promise<void> =>
          ctx.dispose().catch((cause) => {
            this.#logger.error("WebSocket scope dispose failed", cause, {
              event: "http.ws.scopeDisposeFailed",
            });
          });
        const cleanup = pending ? pending.finally(disposeContext) : disposeContext();
        this.#pendingSocketCleanups.add(cleanup);
        void cleanup.finally(() => {
          this.#pendingSocketCleanups.delete(cleanup);
        });
      },
      ping: (ws: ServerWebSocket<GatewaySocketData>, data: Buffer) => {
        const ctx = this.#socketContexts.get(ws);
        if (ctx)
          void this.#invokeSocket(
            "ping",
            ctx,
            ws,
            data instanceof Uint8Array ? data : new Uint8Array(data),
          );
      },
      pong: (ws: ServerWebSocket<GatewaySocketData>, data: Buffer) => {
        const ctx = this.#socketContexts.get(ws);
        if (ctx)
          void this.#invokeSocket(
            "pong",
            ctx,
            ws,
            data instanceof Uint8Array ? data : new Uint8Array(data),
          );
      },
    };
  }

  #invokeSocket(
    kind: SocketEventKind,
    ctx: SocketContext,
    ws: ServerWebSocket<GatewaySocketData>,
    ...args: unknown[]
  ): Promise<void> | undefined {
    const runtime = ws.data.gateway;
    const handler = runtime[kind];
    if (!handler) return undefined;
    try {
      const result = (handler as (...args: unknown[]) => unknown)(ctx, ...args);
      if (isThenable(result)) {
        return Promise.resolve(result).then(
          () => undefined,
          (cause) => {
            this.#logger.error(`WebSocket ${kind} handler failed`, cause, {
              event: "http.ws.handlerFailed",
              gateway: runtime.name,
              kind,
            });
          },
        );
      }
    } catch (cause) {
      this.#logger.error(`WebSocket ${kind} handler failed`, cause, {
        event: "http.ws.handlerFailed",
        gateway: runtime.name,
        kind,
      });
    }
    return undefined;
  }

  /** 优雅排空流程：可选延迟摘流 → 等待在途请求 → 关闭 SSE/WS → 等待服务器停止与 WS 清理落定。 */
  async #drainInternal(): Promise<void> {
    const timeoutMs = this.#shutdownTimeout;
    const deadline = Date.now() + timeoutMs;
    if (this.#drainDelay > 0) await this.#delay(Math.min(this.#drainDelay, timeoutMs));
    const server = this.#server;
    if (!server) {
      this.#state = "stopped";
      return;
    }
    let timedOut = false;
    const stopping = server.stop(false);
    // 无在途请求时直接视为已排空，避免 `drainDelay >= shutdown.timeout` 误报超时。
    if (this.#tracker.size > 0 && !(await this.#waitUntil(this.#tracker.waitForIdle(), deadline))) {
      timedOut = true;
    }
    const shutdownReason = new Error("HTTP server shutting down");
    for (const [stream, ctx] of [...this.#streams]) {
      ctx.abort(shutdownReason);
      stream.close();
    }
    for (const socket of [...this.#socketContexts.keys()]) {
      try {
        socket.close(1001, "server shutting down");
      } catch {
        /* already closed */
      }
    }
    if (!(await this.#waitUntil(stopping, deadline))) timedOut = true;
    if (!timedOut && this.#pendingSocketCleanups.size > 0) {
      if (!(await this.#waitUntil(this.#awaitPendingSocketCleanups(), deadline))) timedOut = true;
    }
    if (timedOut) {
      const error = new HttpShutdownTimeoutError("graceful shutdown", timeoutMs);
      this.#tracker.abortAll(error);
      await this.#forceStop(server);
      const remainingContexts = [...this.#tracker.active(), ...this.#socketContexts.values()];
      this.#tracker.clear();
      this.#socketContexts.clear();
      this.#pendingSocketCleanups.clear();
      for (const [stream, ctx] of [...this.#streams]) {
        ctx.abort(error);
        stream.close();
      }
      this.#streams.clear();
      await Promise.allSettled(
        remainingContexts.map((context) => Promise.resolve(context.dispose())),
      );
      this.#server = undefined;
      this.#state = "stopped";
      this.#url = undefined;
      this.#port = undefined;
      throw error;
    }
    this.#server = undefined;
    this.#state = "stopped";
    this.#url = undefined;
    this.#port = undefined;
  }

  async #awaitPendingSocketCleanups(): Promise<void> {
    while (this.#pendingSocketCleanups.size > 0) {
      await Promise.allSettled([...this.#pendingSocketCleanups]);
    }
  }

  /**
   * Bun 的 `server.stop(true)` 仍会等待未结束的 fetch 处理函数；对故意挂起的请求
   * 不能再依赖它收敛，因此只等待有限时间后放弃，避免关闭流程卡死。
   */
  async #forceStop(server: Server<GatewaySocketData>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        server.stop(true),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 100);
          timer.unref?.();
        }),
      ]);
    } catch (cause) {
      this.#logger.error("HTTP server force stop failed", cause, {
        event: "http.server.forceStopFailed",
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 在截止时间前等待 Promise 落定；即使剩余时间为 0 仍允许已落定的 Promise 在宏任务超时前胜出。 */
  #waitUntil(promise: Promise<unknown>, deadline: number): Promise<boolean> {
    const remaining = Math.max(0, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race<boolean>([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  #delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
