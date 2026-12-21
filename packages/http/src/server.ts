// @sunxjs/transform-ignore
import type { BunRequest, Server, ServerWebSocket } from "bun";
import { findClassProviderModules, indexClassProviderModules } from "@sunxjs/core";
import type { ClassProviderDescriptor, InjectionToken, Logger, ModuleInput } from "@sunxjs/core";
import type { ModuleRef, ModuleRegistry } from "@sunxjs/core";
import {
  compileTrustedProxies,
  createHandlerInput,
  createRouteContextTemplate,
  parseQuery,
  RequestContext,
  type RouteContextTemplate,
} from "./context.ts";
import { resolveClientIp, type CompiledTrustedProxies } from "./context.ts";
import { CookieJar } from "./cookies.ts";
import { defaultStatusFor, ErrorFilter, HttpDefinitionError, HttpError } from "./errors.ts";
import { HttpShutdownTimeoutError, isErrorFilterClass } from "./errors.ts";
import {
  appliesToRoute,
  composeMiddleware,
  extractPathname,
  HEALTH_LIVENESS_PATH,
  usesBodyLimit,
  type HealthCheckMiddleware,
  type MiddlewareHandler,
} from "./middleware.ts";
import { assertOptionKeys, type ControllerEntry, type GatewayEntry } from "./module.ts";
import type { HttpModuleOptions, MiddlewareEntry, MiddlewareInput } from "./module.ts";
import {
  compileRouteMatcher,
  discoverController,
  getControllerMetadata,
  getGatewayMetadata,
  matchCompiledRoute,
  normalizePrefix,
  normalizeResult,
  prepareResponseHeaders,
  validateRouteMiddleware,
  type CompiledRouteMatcher,
  type DiscoveredRoute,
  type PreparedResponseHeaders,
} from "./routing.ts";
import {
  createSocketRuntime,
  discoverGateway,
  SseStream,
  type GatewayRuntime,
  type GatewaySocketData,
  type SocketContext,
} from "./realtime.ts";
import type { HttpContext, HttpMethod, HttpMiddleware, HttpMiddlewareFn } from "./types.ts";
import type { ReadonlyMetadataMap, RouteInfo, UpgradeContext, UpgradeDecision } from "./types.ts";
import { assertRouteSchemas, validateRouteInput } from "./validation.ts";

export type TrustedProxiesOption =
  boolean | number | readonly string[] | ((remoteAddress: string, request: Request) => boolean);

export interface HttpServerSettings {
  readonly port?: number;
  readonly hostname?: string;
  readonly tls?: Bun.TLSOptions;
  readonly idleTimeout?: number;
  readonly maxRequestBodySize?: number;
  readonly development?: boolean;
  readonly trustedProxies?: TrustedProxiesOption;
}

export interface TrackedRequest {
  abort(reason?: unknown): void;
}

interface WheelSlot {
  deadline: number;
  epoch: number;
  gen: number;
  onTimeout: (() => void) | undefined;
  prev: WheelSlot | undefined;
  next: WheelSlot | undefined;
  free: WheelSlot | undefined;
}

const COARSE_MS = 1_000;
const TICK_MS = 250;
const MAX_FREE = 4_096;

interface TrackedWithSlot extends TrackedRequest {
  _trackIdx?: number;
  readonly hasBag?: boolean;
}

export class RequestTracker<T extends TrackedRequest = TrackedRequest> {
  readonly #activeList: T[] = [];
  #fallbackIdx: Map<T, number> | undefined;
  readonly #buckets = new Map<number, WheelSlot>();
  readonly #now: () => number;
  #count = 0;
  #free: WheelSlot | undefined;
  #freeSize = 0;
  #pending = 0;
  #gen = 0;
  #idleTicks = 0;
  #epoch = 0;
  #baseTime = 0;
  #ticker: ReturnType<typeof setInterval> | undefined;
  #idlePromise: Promise<void> | undefined;
  #idleResolve: (() => void) | undefined;
  draining = false;
  aborted = false;
  abortReason: unknown = undefined;
  disposed = false;

  constructor(nowFn: () => number = Date.now) {
    this.#now = nowFn;
  }
  get size(): number {
    return this.#count;
  }
  /** Zero-array, zero-write-barrier O(1) counter increment when not draining. */
  beginFast(req: T & { _trackIdx: number; readonly hasBag?: boolean }): void {
    req._trackIdx = -1;
    this.#count++;
    if (req.hasBag) this.track(req);
  }
  /** Lazily pins an already-counted RequestContext into #activeList when it touches scope/signal/onAbort. */
  track(req: T): void {
    const slot = req as TrackedWithSlot;
    if (slot._trackIdx !== -1) return;
    slot._trackIdx = this.#activeList.length;
    this.#activeList.push(req);
  }
  begin(req: T, allowDuringDrain = false): boolean {
    if (this.draining && !allowDuringDrain) return false;
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      if (slot._trackIdx !== -2) return true;
      slot._trackIdx = -1;
      this.#count++;
      if (slot.hasBag) this.track(req);
      return true;
    }
    const map = (this.#fallbackIdx ??= new Map());
    if (map.has(req)) return true;
    map.set(req, this.#activeList.length);
    this.#activeList.push(req);
    this.#count++;
    return true;
  }
  finish(req: T): void {
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      const idx = slot._trackIdx;
      if (idx === -2) return;
      slot._trackIdx = -2;
      if (idx >= 0) this.#removeAt(idx);
      if (this.#count > 0 && --this.#count === 0 && this.#idleResolve !== undefined)
        this.#resolveIdle();
      return;
    }
    const map = this.#fallbackIdx;
    const found = map?.get(req);
    if (found === undefined) return;
    map!.delete(req);
    this.#removeAt(found);
    if (this.#count > 0 && --this.#count === 0 && this.#idleResolve !== undefined)
      this.#resolveIdle();
  }
  #removeAt(idx: number): void {
    const list = this.#activeList;
    const last = list.pop()!;
    if (idx < list.length) {
      list[idx] = last;
      const lastSlot = last as TrackedWithSlot;
      if (typeof lastSlot._trackIdx === "number") lastSlot._trackIdx = idx;
      else this.#fallbackIdx?.set(last, idx);
    }
  }
  active(): readonly T[] {
    return this.#activeList.slice();
  }
  waitForIdle(): Promise<void> {
    if (this.#count === 0) return Promise.resolve();
    return (this.#idlePromise ??= new Promise((r) => {
      this.#idleResolve = r;
    }));
  }
  abortAll(reason?: unknown): void {
    this.aborted = true;
    this.abortReason = reason;
    const snap = this.#activeList.slice();
    for (let i = 0; i < snap.length; i++) snap[i]!.abort(reason);
  }

  scheduleTimeout(timeoutMs: number, onTimeout: () => void): () => void {
    if (timeoutMs < COARSE_MS) {
      let active = true;
      const t = setTimeout(() => {
        if (active) {
          active = false;
          onTimeout();
        }
      }, timeoutMs);
      t.unref?.();
      return () => {
        if (active) {
          active = false;
          clearTimeout(t);
        }
      };
    }
    this.#idleTicks = 0;
    if (this.#ticker === undefined) {
      this.#baseTime = this.#now();
      this.#epoch = 0;
      this.#ticker = setInterval(() => this.tick(), TICK_MS);
      this.#ticker.unref?.();
    }
    const slot = this.#free;
    let entry: WheelSlot;
    if (slot) {
      this.#free = slot.free;
      this.#freeSize--;
      slot.free = undefined;
      entry = slot;
    } else {
      entry = {
        deadline: 0,
        epoch: -1,
        gen: 0,
        onTimeout: undefined,
        prev: undefined,
        next: undefined,
        free: undefined,
      };
    }
    const gen = ++this.#gen;
    entry.gen = gen;
    entry.deadline = this.#now() + timeoutMs;
    entry.onTimeout = onTimeout;
    this.#pending++;
    this.#place(entry, this.#epochFor(entry.deadline));
    return () => {
      if (entry.gen !== gen || entry.onTimeout === undefined) return;
      entry.onTimeout = undefined;
      this.#unlink(entry);
      this.#pending--;
      this.#release(entry);
    };
  }

  clear(): void {
    for (let i = 0; i < this.#activeList.length; i++) {
      const slot = this.#activeList[i] as TrackedWithSlot;
      if (typeof slot._trackIdx === "number") slot._trackIdx = -2;
    }
    this.#activeList.length = 0;
    this.#fallbackIdx?.clear();
    this.#count = 0;
    this.#buckets.clear();
    this.#free = undefined;
    this.#freeSize = this.#pending = this.#idleTicks = this.#epoch = 0;
    this.#stopTicker();
    this.#resolveIdle();
  }

  tick(): void {
    const now = this.#now();
    const targetEnd = Math.max(this.#epoch, Math.floor((now - this.#baseTime) / TICK_MS) - 1);
    const startEpoch = this.#epoch;
    this.#epoch = targetEnd + 1;
    if (targetEnd - startEpoch < 64) {
      for (let e = startEpoch; e <= targetEnd; e++) this.#drainBucket(e, now);
    } else if (this.#buckets.size > 0) {
      const overdue = [...this.#buckets.keys()].filter((k) => k <= targetEnd).sort((a, b) => a - b);
      for (let i = 0; i < overdue.length; i++) this.#drainBucket(overdue[i]!, now);
    }
    if (this.#pending !== 0) {
      this.#idleTicks = 0;
      return;
    }
    if (++this.#idleTicks >= 4) this.#stopTicker();
  }

  #drainBucket(epoch: number, now: number): void {
    try {
      while (true) {
        const e = this.#buckets.get(epoch);
        if (e === undefined) return;
        this.#unlink(e);
        if (e.onTimeout === undefined) continue;
        if (e.deadline > now) {
          this.#place(e, this.#epochFor(e.deadline));
          continue;
        }
        const cb = e.onTimeout;
        e.onTimeout = undefined;
        this.#pending--;
        this.#release(e);
        cb();
      }
    } finally {
      let rem = this.#buckets.get(epoch);
      while (rem !== undefined) {
        this.#unlink(rem);
        if (rem.onTimeout !== undefined) this.#place(rem, this.#epochFor(rem.deadline));
        rem = this.#buckets.get(epoch);
      }
    }
  }

  #unlink(entry: WheelSlot): void {
    const epoch = entry.epoch;
    if (epoch < 0) return;
    const prev = entry.prev;
    const next = entry.next;
    if (prev !== undefined) prev.next = next;
    else if (this.#buckets.get(epoch) === entry) {
      if (next !== undefined) this.#buckets.set(epoch, next);
      else this.#buckets.delete(epoch);
    }
    if (next !== undefined) next.prev = prev;
    entry.prev = undefined;
    entry.next = undefined;
    entry.epoch = -1;
  }

  #release(entry: WheelSlot): void {
    entry.prev = undefined;
    entry.next = undefined;
    entry.epoch = -1;
    if (this.#freeSize >= MAX_FREE) return;
    entry.free = this.#free;
    this.#free = entry;
    this.#freeSize++;
  }

  #place(entry: WheelSlot, epoch: number): void {
    entry.epoch = epoch;
    const head = this.#buckets.get(epoch);
    entry.prev = undefined;
    entry.next = head;
    if (head !== undefined) head.prev = entry;
    this.#buckets.set(epoch, entry);
  }

  #epochFor(deadline: number): number {
    const n = Math.ceil((deadline - this.#baseTime) / TICK_MS) - 1;
    return n < this.#epoch ? this.#epoch : n;
  }

  #stopTicker(): void {
    if (this.#ticker !== undefined) {
      clearInterval(this.#ticker);
      this.#ticker = undefined;
    }
    if (this.#pending === 0) {
      this.#buckets.clear();
      this.#epoch = 0;
    }
  }

  #resolveIdle(): void {
    const r = this.#idleResolve;
    this.#idleResolve = this.#idlePromise = undefined;
    r?.();
  }
}

export type HttpServerState = "idle" | "starting" | "listening" | "draining" | "stopped";
export interface InjectRequestOptions {
  readonly method?: HttpMethod | (string & {});
  readonly url?: string;
  readonly path?: string;
  readonly headers?: Bun.HeadersInit;
  readonly query?:
    | Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>
    | URLSearchParams;
  readonly body?: unknown;
  readonly json?: unknown;
  readonly remoteAddress?: string;
  readonly signal?: AbortSignal;
}

interface RouteRuntime {
  readonly info: RouteInfo;
  readonly timeoutMs: number;
  readonly moduleRef: ModuleRef;
  readonly preparedHeaders: PreparedResponseHeaders | undefined;
  readonly status: number | undefined;
  readonly defaultStatus: number;
  readonly chain: MiddlewareHandler | undefined;
  readonly invoke: (input: HttpContext) => unknown | Promise<unknown>;
  readonly invokeZero: (() => unknown | Promise<unknown>) | undefined;
  readonly fast: boolean;
  readonly captureBodyLength: boolean;
  readonly liveTpl: RouteContextTemplate;
  readonly injectTpl: RouteContextTemplate;
  liveHeadTpl?: RouteContextTemplate;
  injectHeadTpl?: RouteContextTemplate;
}

type BunRouteHandler = (
  req: BunRequest,
  srv: Server<GatewaySocketData>,
) => Response | undefined | Promise<Response | undefined>;
type SocketEvent = "open" | "message" | "close" | "ping" | "pong";

const EMPTY_META: ReadonlyMetadataMap = new Map() as ReadonlyMetadataMap;
const CLASS_RE = /^class[\s{]/;

const NATIVE_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const NATIVE_SEG = /^(?:[A-Za-z0-9._~!$&'()+,;=@-]+|:[A-Za-z_$][\w$]*)$/;
const FORBIDDEN_PARAM = new Set(["__proto__", "constructor", "prototype"]);
const isDynSeg = (s: string) => s.startsWith(":") || s === "*";
const segsOf = (p: string) => (p === "/" ? [] : p.slice(1).split("/"));
const canonicalPath = (p: string) => {
  const u = new URL("http://localhost");
  u.pathname = p;
  return u.pathname;
};

/** True when some request path could be matched by both `a` (no wildcards) and `b`. */
function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const tail = b.length > 0 && b[b.length - 1] === "*";
  const fixed = tail ? b.length - 1 : b.length;
  if (tail ? a.length < b.length : a.length !== b.length) return false;
  for (let i = 0; i < fixed; i++) {
    if (!isDynSeg(a[i]!) && !isDynSeg(b[i]!) && a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Routes that can be served by Bun's native route table with results identical to the JS matcher
 * (and therefore to `server.fetch()` / `app.inject()`): canonical ASCII static and `:param` paths
 * whose method has no other dynamic or JS-only route able to match the same request path.
 * Everything else keeps going through `fetch` -> `#dispatch`.
 */
export function nativeRoutes<R extends { readonly info: RouteInfo }>(runtimes: readonly R[]) {
  const parsed = runtimes.map((route) => {
    const path = route.info.path;
    const segs = segsOf(canonicalPath(path));
    const eligible =
      NATIVE_METHODS.has(route.info.method) &&
      canonicalPath(path) === path &&
      segs.every((s) => NATIVE_SEG.test(s));
    return { route, path, segs, eligible, dynamic: segs.some(isDynSeg) };
  });
  const out: { path: string; method: HttpMethod; route: R; names: string[] }[] = [];
  for (const a of parsed) {
    if (!a.eligible) continue;
    const names = a.segs.filter((s) => s.startsWith(":")).map((s) => s.slice(1));
    if (new Set(names).size !== names.length || names.some((n) => FORBIDDEN_PARAM.has(n))) continue;
    if (
      a.dynamic &&
      parsed.some(
        (b) =>
          b !== a &&
          b.route.info.method === a.route.info.method &&
          (b.dynamic || !b.eligible) &&
          pathsOverlap(a.segs, b.segs),
      )
    )
      continue;
    out.push({ path: a.path, method: a.route.info.method, route: a.route, names });
  }
  return out;
}

const UNMATCHED = new Map<string, RouteInfo>();
const unmatchedInfo = (method: HttpMethod): RouteInfo => {
  let r = UNMATCHED.get(method);
  if (!r) {
    r = Object.freeze({
      method,
      path: "",
      controller: "",
      handler: "",
      module: "",
      metadata: EMPTY_META,
      sse: false,
    });
    if (UNMATCHED.size < 32) UNMATCHED.set(method, r);
  }
  return r;
};
const tokenName = (t: InjectionToken<unknown>) =>
  typeof t === "function"
    ? t.name || "<anonymous class>"
    : typeof t === "symbol"
      ? (t.description ?? t.toString())
      : t;
const moduleLabel = (m: ModuleInput): string => {
  if (typeof m === "function") return m.name || "<anonymous>";
  if (m && typeof m === "object") {
    const own = (m as { name?: unknown }).name;
    if (typeof own === "string" && own) return own;
    const base = (m as { module?: unknown }).module;
    if (base !== undefined) return moduleLabel(base as ModuleInput);
  }
  return "<anonymous>";
};
const structuralPath = (p: string) =>
  p
    .split("/")
    .map((s) => (s.startsWith(":") ? ":*" : s))
    .join("/");
const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";
const isAsyncIterable = (v: unknown): v is AsyncIterable<unknown> =>
  typeof v === "object" && v !== null && Symbol.asyncIterator in v;
const unavailable = () =>
  new Response("Service Unavailable", {
    status: 503,
    headers: { connection: "close", "retry-after": "1" },
  });
const jsonErr = (status: number, body: string) => {
  const r = new Response(body, { status });
  r.headers.set("content-type", "application/json; charset=utf-8");
  return r;
};
const notFound = () => jsonErr(404, '{"statusCode":404,"message":"Not Found"}');
const fallback500 = () => jsonErr(500, '{"statusCode":500,"message":"Internal Server Error"}');
const checkPort = (p: number) => {
  if (!Number.isInteger(p) || p < 0 || p > 65_535)
    throw new HttpDefinitionError("HTTP port must be an integer between 0 and 65535.");
};
const isBodyInit = (v: unknown): v is Bun.BodyInit =>
  typeof v === "string" ||
  v instanceof Uint8Array ||
  v instanceof ArrayBuffer ||
  ArrayBuffer.isView(v) ||
  v instanceof FormData ||
  v instanceof URLSearchParams ||
  v instanceof Blob ||
  v instanceof ReadableStream;

function toInjectRequest(input: Request | string | InjectRequestOptions): {
  readonly request: Request;
  readonly remoteAddress?: string;
} {
  if (input instanceof Request) return { request: input };
  if (typeof input === "string") {
    return {
      request: new Request(
        /^https?:\/\//i.test(input)
          ? input
          : `http://localhost${input.startsWith("/") ? input : `/${input}`}`,
      ),
    };
  }
  const target = input.url ?? input.path ?? "/";
  const url = /^https?:\/\//i.test(target)
    ? new URL(target)
    : new URL(target.startsWith("/") ? target : `/${target}`, "http://localhost");
  if (input.query instanceof URLSearchParams)
    for (const [k, v] of input.query) url.searchParams.append(k, v);
  else if (input.query) {
    for (const [k, v] of Object.entries(input.query)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const x of v) url.searchParams.append(k, x);
      else url.searchParams.append(k, String(v));
    }
  }
  const headers = new Headers(input.headers);
  let body: Bun.BodyInit | undefined;
  const rawBody = input.json !== undefined ? input.json : input.body;
  if (rawBody !== undefined) {
    if (input.json === undefined && isBodyInit(rawBody)) body = rawBody;
    else {
      body = JSON.stringify(rawBody);
      if (!headers.has("content-type"))
        headers.set("content-type", "application/json; charset=utf-8");
    }
  }
  return {
    request: new Request(url.href, {
      method: (input.method ?? "GET").toUpperCase(),
      headers,
      ...(body === undefined ? {} : { body }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
    remoteAddress: input.remoteAddress,
  };
}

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
  #routeMatcher: CompiledRouteMatcher<RouteRuntime> = compileRouteMatcher<RouteRuntime>([]);
  #unmatchedChain: MiddlewareHandler | undefined;
  #unmatchedBodyLimit = false;
  #fallbackModuleRef: ModuleRef | undefined;
  #shutdown: Promise<void> | undefined;
  #url: string | undefined;
  #port: number | undefined;
  #requestedPort: number;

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
    ]);
    if (options.server !== undefined) {
      assertOptionKeys("HttpModule.server", options.server, [
        "port",
        "hostname",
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
    if (options.prefix !== undefined && typeof options.prefix !== "string") {
      throw new HttpDefinitionError("HttpModuleOptions.prefix must be a string.");
    }
    const normPrefix = options.prefix ? normalizePrefix(options.prefix) : undefined;
    this.#options = options;
    this.#modules = modules;
    this.#logger = logger;
    this.#ownerModule = ownerModule;
    this.#requestedPort = options.server?.port ?? 3000;
    this.#prefix = normPrefix === "/" ? undefined : normPrefix;
    this.#trustedProxies = compileTrustedProxies(options.server?.trustedProxies);
    this.#errorFilter = new ErrorFilter(logger);
    this.#timeout = timeout;
    this.#drainDelay = drainDelay;
    this.#shutdownTimeout = shutdownTimeout;
  }

  get requestedPort(): number {
    return this.#requestedPort;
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

  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number {
    return this.#server ? this.#server.publish(topic, data as never, compress) : 0;
  }

  fetch(input: Request | string | InjectRequestOptions): Promise<Response> {
    if (this.#state === "stopped")
      return Promise.reject(new HttpDefinitionError('Cannot handle request in state "stopped".'));
    if (this.#compiled && input instanceof Request) {
      const m = input.method;
      if (m.length !== 4 || m === "POST" || m.toUpperCase() !== "HEAD") {
        try {
          const res = this.#dispatch(input as BunRequest);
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

  #dispatch(
    request: BunRequest,
    server?: Server<GatewaySocketData>,
    remoteAddress?: string,
  ): Response | Promise<Response> {
    const path = extractPathname(request.url);
    let method = request.method;
    let matched = matchCompiledRoute(this.#routeMatcher, method, path);
    if (matched === undefined) {
      const upper = method.toUpperCase();
      if (upper !== method) {
        method = upper;
        matched = matchCompiledRoute(this.#routeMatcher, method, path);
      }
    }
    if (matched === undefined && method === "HEAD")
      matched = matchCompiledRoute(this.#routeMatcher, "GET", path);
    if (!matched)
      return this.#handleUnmatched(request, method as HttpMethod, path, server, remoteAddress);
    if (matched.params !== undefined) {
      try {
        (request as { params?: Record<string, string> }).params = matched.params;
      } catch {
        /* native-route requests expose a read-only `params`; ctx.params uses `matched.params` */
      }
    }
    return this.#handleRoute(
      matched.route,
      request,
      method as HttpMethod,
      path,
      matched.params,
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
    for (const [stream, ctx] of [...this.#streams]) {
      ctx.abort(reason);
      stream.close();
    }
    this.#streams.clear();
    if (includePendingCleanups) this.#closeSockets(socketReason);
    const contexts = [...this.#socketContexts.values(), ...this.#tracker.active()];
    const cleanups = includePendingCleanups ? [...this.#pendingSocketCleanups] : [];
    this.#socketContexts.clear();
    this.#tracker.disposed = true;
    this.#tracker.clear();
    this.#pendingSocketCleanups.clear();
    await Promise.allSettled([...contexts.map((c) => Promise.resolve(c.dispose())), ...cleanups]);
    this.#server = this.#serverRef.current = this.#url = this.#port = undefined;
    this.#draining = false;
    this.#state = "stopped";
  }

  #closeSockets(reason: string): void {
    for (const s of [...this.#socketContexts.keys()]) {
      try {
        s.close(1001, reason);
      } catch {
        /* closed */
      }
    }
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
    const refs = new Map<ModuleInput, ModuleRef>();
    const modRef = (def: ModuleInput): ModuleRef => {
      let r = refs.get(def);
      if (!r) refs.set(def, (r = this.#modules.module(def)));
      return r;
    };
    for (const mod of this.#options.modules ?? []) {
      try {
        modRef(mod);
      } catch (cause) {
        throw new HttpDefinitionError(
          `HttpModuleOptions.modules contains "${moduleLabel(mod)}", which is not part of the application graph. Import it in the root module or add it to HttpModuleOptions.imports.`,
          { cause },
        );
      }
    }
    const classProviders = this.#modules.classProviders();
    this.#errorFilter = await this.#resolveErrorFilter(classProviders);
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

    const controllers: ControllerEntry[] = (this.#options.controllers ?? []).map((x) =>
      typeof x === "object" && x !== null ? x : { controller: x },
    );
    const gatewayEntries: GatewayEntry[] = (this.#options.gateways ?? []).map((x) =>
      typeof x === "object" && x !== null ? x : { gateway: x },
    );
    const scanAll =
      this.#options.modules === undefined &&
      this.#options.controllers === undefined &&
      this.#options.gateways === undefined;
    const discMods = scanAll ? undefined : new Set(this.#options.modules ?? []);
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
      this.#resolveMiddleware(modRef, resolveMod, classModules, list);
    const globalMw = await mwFor([...(this.#options.middleware ?? []), ...this.#extraMiddleware]);
    this.#drainAllowedPaths.clear();
    for (const mw of globalMw) {
      const lp = (mw as HealthCheckMiddleware)[HEALTH_LIVENESS_PATH];
      if (typeof lp === "string" && lp) this.#drainAllowedPaths.add(normalizePrefix(lp));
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
        prefix: this.#prefix,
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
          this.#routeRuntime(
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
    if (this.#ownerModule !== undefined) {
      try {
        fb = modRef(this.#ownerModule);
      } catch {
        /* standalone */
      }
    }
    this.#fallbackModuleRef = fb ?? refs.values().next().value;
    this.#unmatchedBodyLimit = usesBodyLimit(globalMw);
    this.#unmatchedChain =
      globalMw.length === 0 && this.#options.onError === undefined
        ? undefined
        : composeMiddleware(globalMw, (ctx) =>
            this.#mapError(new HttpError(404, "Not Found"), ctx),
          );
    this.#routes = Object.freeze(runtimes.map((r) => r.info));
    this.#runtimes = Object.freeze(runtimes);
    this.#gatewayRuntimes = Object.freeze(gateways);
    this.#routeMatcher = compileRouteMatcher(runtimes);
  }

  async #start(): Promise<void> {
    await this.#ensureCompiled();
    const table: Record<string, Record<string, BunRouteHandler>> = {};
    for (const { path, method, route } of nativeRoutes(this.#runtimes)) {
      (table[path] ??= {})[method] = this.#nativeHandler(route, method);
    }
    for (const gw of this.#gatewayRuntimes)
      (table[gw.path] ??= {}).GET = (req, srv) => this.#upgrade(gw, req, srv);
    const s: HttpServerSettings = this.#options.server ?? {};
    const hasGw = this.#gatewayRuntimes.length > 0;
    const hasTable = Object.keys(table).length > 0;
    this.#server = Bun.serve<GatewaySocketData>({
      port: this.#requestedPort,
      ...(s.hostname === undefined ? {} : { hostname: s.hostname }),
      ...(s.tls === undefined ? {} : { tls: s.tls }),
      ...(s.idleTimeout === undefined ? {} : { idleTimeout: s.idleTimeout }),
      ...(s.maxRequestBodySize === undefined ? {} : { maxRequestBodySize: s.maxRequestBodySize }),
      ...(s.development === undefined ? {} : { development: s.development }),
      ...(hasTable ? { routes: table as never } : {}),
      ...(hasGw ? { websocket: this.#websocketHandler() as never } : {}),
      fetch: this.#dispatch.bind(this) as never,
    });
    this.#serverRef.current = this.#server;
    this.#url = this.#server.url.href;
    this.#port = this.#server.port;
    this.#logger.info("HTTP server listening", {
      event: "http.server.listening",
      url: this.#url,
      routes: this.#routes.map((r) => `${r.method} ${r.path}`),
      gateways: this.#gatewayRuntimes.map((g) => g.path),
    });
  }

  /**
   * Builds a route-specialized handler for Bun's native route table so hot paths avoid method FFI
   * checks (when unnecessary), `req.params` cloning, 7-arg dispatch hops, and extra closures.
   */
  #nativeHandler(route: RouteRuntime, method: HttpMethod): BunRouteHandler {
    const liveTpl = route.liveTpl;

    // Tier 1: zero-arg fast route (e.g. GET /json) — cannot read ctx.method; Bun strips HEAD body natively.
    if (route.invokeZero !== undefined) {
      const invokeZero = route.invokeZero;
      const prepared = route.preparedHeaders;
      const status = route.status;
      const defStatus = route.defaultStatus;
      return (req, srv) => {
        if (this.#draining)
          return this.#handleRoute(route, req, req.method as HttpMethod, undefined, undefined, srv);
        let res: unknown;
        try {
          res = invokeZero();
        } catch (err) {
          return this.#beginFail(
            this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined),
            0,
            false,
            err,
          );
        }
        if (res instanceof Response) return res;
        if (!isThenable(res) && !(res instanceof SseStream)) {
          try {
            return normalizeResult(res as never, prepared, status, defStatus);
          } catch (err) {
            return this.#beginFail(
              this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined),
              0,
              false,
              err,
            );
          }
        }
        const ctx = this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined);
        return isThenable(res)
          ? this.#startAsyncFast(route, ctx, res, false)
          : this.#finishSync(route, ctx, res, false);
      };
    }

    // Tier 2: fast route with HttpContext (e.g. GET /users/:id, POST /echo).
    // Native GET templates read `ctx.method` lazily from `req.method`, avoiding per-request FFI checks.
    if (route.fast) {
      const invoke = route.invoke;
      const timeoutMs = route.timeoutMs;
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
          return this.#beginFail(ctx, timeoutMs, false, err);
        }
        if (res instanceof Response && ctx.fastClose()) return res;
        if (res instanceof Promise) {
          this.#tracker.beginFast(ctx);
          const work = this.#settleFast(res, route, ctx);
          return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
        }
        return isThenable(res)
          ? this.#startAsyncFast(route, ctx, res, false)
          : this.#finishSync(route, ctx, res, false);
      };
    }

    // Tier 3: middleware / schema / SSE route (e.g. GET /mw).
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
        const work = this.#settleChain(res, ctx);
        return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
      } catch (err) {
        const work = this.#finishError(ctx, err);
        return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
      }
    };
  }

  async #resolveErrorFilter(cps: readonly ClassProviderDescriptor[]): Promise<ErrorFilter> {
    const h = this.#options.onError;
    if (h === undefined) return new ErrorFilter(this.#logger);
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
    const inst = await this.#modules.module(desc.module).resolve(desc.token);
    if (!(inst instanceof ErrorFilter))
      throw new HttpDefinitionError(
        `onError filter "${label}" must resolve to an ErrorFilter instance.`,
      );
    return inst;
  }

  #routeRuntime(
    moduleRef: ModuleRef,
    route: DiscoveredRoute,
    mw: readonly HttpMiddleware[],
    timeoutMs: number | undefined,
  ): RouteRuntime {
    const timeout = route.sse ? 0 : (timeoutMs ?? this.#timeout);
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new HttpDefinitionError("Route timeout must be a non-negative number.");
    const schemas = route.schemas;
    assertRouteSchemas(schemas);
    const hasSchema = !!(
      schemas &&
      (schemas.params || schemas.query || schemas.headers || schemas.body)
    );
    const status = route.info.status;
    const defaultStatus = route.sse ? 200 : defaultStatusFor(route.info.method);
    const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
    const fast = mw.length === 0 && !route.sse && !hasSchema;
    let chain: MiddlewareHandler | undefined;
    if (!fast) {
      const respond = (ctx: HttpContext, res: unknown): Response => {
        if (!route.sse && res instanceof Response) return res;
        const out = route.sse
          ? this.#prepareSse(res, ctx as RequestContext, preparedHeaders?.raw)
          : res instanceof SseStream
            ? this.#trackSse(res, ctx as RequestContext, preparedHeaders?.raw)
            : res;
        return normalizeResult(out as never, preparedHeaders, status, defaultStatus);
      };
      if (!hasSchema && !route.sse) {
        const invokeTerm = route.zeroArgHandler ?? route.handler;
        chain = composeMiddleware(mw, (ctx) => {
          try {
            const res = invokeTerm(ctx);
            if (res instanceof Response) return res;
            return isThenable(res)
              ? Promise.resolve(res)
                  .then((v) => respond(ctx, v))
                  .catch((e) => this.#mapError(e, ctx))
              : respond(ctx, res);
          } catch (e) {
            return this.#mapError(e, ctx);
          }
        });
      } else {
        chain = composeMiddleware(mw, (ctx) => {
          try {
            let res: unknown;
            if (hasSchema && schemas) {
              const validated = validateRouteInput(schemas, ctx);
              res = isThenable(validated)
                ? Promise.resolve(validated).then((inp) =>
                    route.handler(createHandlerInput(ctx as RequestContext, inp)),
                  )
                : route.handler(createHandlerInput(ctx as RequestContext, validated));
            } else {
              res = route.handler(ctx);
            }
            return isThenable(res)
              ? Promise.resolve(res)
                  .then((v) => respond(ctx, v))
                  .catch((e) => this.#mapError(e, ctx))
              : respond(ctx, res);
          } catch (e) {
            return this.#mapError(e, ctx);
          }
        });
      }
    }
    const liveTpl = createRouteContextTemplate(
      route.info,
      route.info.method,
      route.info.path,
      moduleRef,
      this.#serverRef,
      this.#trustedProxies,
      route.info.method === "GET",
      this.#tracker,
    );
    const injectTpl = createRouteContextTemplate(
      route.info,
      route.info.method,
      route.info.path,
      moduleRef,
      undefined,
      this.#trustedProxies,
      false,
      this.#tracker,
    );
    return {
      info: route.info,
      timeoutMs: timeout,
      moduleRef,
      preparedHeaders,
      status,
      defaultStatus,
      chain,
      invoke: route.handler,
      invokeZero: fast && timeout === 0 ? route.zeroArgHandler : undefined,
      fast,
      captureBodyLength: !fast && usesBodyLimit(mw),
      liveTpl,
      injectTpl,
    };
  }

  async #resolveMiddleware(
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
          !CLASS_RE.test(Function.prototype.toString.call(inp))
        ) {
          const fn = inp as HttpMiddlewareFn;
          out.push(
            fn.pathPrefix !== undefined
              ? { pathPrefix: fn.pathPrefix, handle: (ctx, next) => fn(ctx, next) }
              : { handle: (ctx, next) => fn(ctx, next) },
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

  #allowedDuringDrain(req: Request, method: HttpMethod, path: string): boolean {
    if (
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
    this.#streams.set(stream, ctx);
    stream.onClose(() => {
      this.#streams.delete(stream);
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
      tpl = srv !== undefined ? route.liveTpl : route.injectTpl;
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

    if (route.invokeZero !== undefined) {
      let res: unknown;
      try {
        res = route.invokeZero();
      } catch (err) {
        return this.#beginFail(this.#newCtx(route, req, method, params, srv, ip), 0, allow, err);
      }
      if (res instanceof Response) return res;
      if (!isThenable(res) && !(res instanceof SseStream)) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
          );
        } catch (err) {
          return this.#beginFail(this.#newCtx(route, req, method, params, srv, ip), 0, allow, err);
        }
      }
      const ctx = this.#newCtx(route, req, method, params, srv, ip);
      return isThenable(res)
        ? this.#startAsyncFast(route, ctx, res, allow)
        : this.#finishSync(route, ctx, res, allow);
    }

    const ctx = this.#newCtx(route, req, method, params, srv, ip);
    if (route.fast) {
      let res: unknown;
      try {
        res = route.invoke(ctx);
      } catch (err) {
        return this.#beginFail(ctx, route.timeoutMs, allow, err);
      }
      if (res instanceof Response && ctx.fastClose()) return res;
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
    const work = this.#settleFast(p, route, ctx);
    return route.timeoutMs > 0 ? this.#withTimeout(work, ctx, route.timeoutMs) : work;
  }

  /**
   * Uses `.then()` rather than `async/await` so high-concurrency bursts (c=1000) avoid pinning
   * thousands of live JSAsyncGenerator frames in heap (~48% fewer surviving objects).
   */
  #settleFast(res: Promise<unknown>, route: RouteRuntime, ctx: RequestContext): Promise<Response> {
    return res.then(
      (val) => {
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
              ),
            ),
          );
        } catch (err) {
          return this.#finishError(ctx, err);
        }
      },
      (err) => this.#finishError(ctx, err),
    );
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
        normalizeResult(out as never, route.preparedHeaders, route.status, route.defaultStatus),
      );
      if (ctx.deferred) return response;
      const disposal = ctx.dispose();
      if (!disposal) return response;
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
    } catch (err) {
      return this.#beginFail(ctx, route.timeoutMs, allow, err);
    }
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
      const work = this.#settleChain(res, ctx);
      return timeout > 0 ? this.#withTimeout(work, ctx, timeout) : work;
    } catch (err) {
      const work = this.#finishError(ctx, err);
      return timeout > 0 ? this.#withTimeout(work, ctx, timeout) : work;
    }
  }

  #settleChain(res: Promise<Response>, ctx: RequestContext): Promise<Response> {
    return res.then(
      (r) => {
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
      (err) => this.#finishError(ctx, err),
    );
  }

  #finalize(ctx: RequestContext, response: Response): Response | Promise<Response> {
    const cleanup = this.#completeAsync(ctx);
    return cleanup ? cleanup.then(() => response) : response;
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
      if (disposal) {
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
    }
    this.#tracker.finish(ctx);
    return undefined;
  }

  #withTimeout(work: Promise<Response>, ctx: RequestContext, timeoutMs: number): Promise<Response> {
    const { promise, resolve } = Promise.withResolvers<Response>();
    let settled = false;
    let timedOut = false;
    const cancel = this.#tracker.scheduleTimeout(timeoutMs, () => {
      if (settled) return;
      settled = true;
      timedOut = true;
      const err = new HttpError(504, "Request timed out");
      ctx.abort(err);
      void this.#mapError(err, ctx).then((res) => {
        resolve(this.#safeCookies(ctx, res));
      });
    });
    const finishAfterTimeout = () => {
      if (!ctx.deferred) this.#logDispose(ctx.dispose());
      this.#tracker.finish(ctx);
    };
    work.then(
      (res) => {
        if (!settled) {
          settled = true;
          cancel();
          resolve(res);
          return;
        }
        if (timedOut) finishAfterTimeout();
      },
      (err) => {
        if (settled) {
          if (timedOut) finishAfterTimeout();
          return;
        }
        settled = true;
        cancel();
        void this.#mapError(err, ctx).then((res) => {
          const applied = this.#safeCookies(ctx, res);
          this.#tracker.finish(ctx);
          resolve(applied);
        });
      },
    );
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
      const res = await this.#errorFilter.handleError(error, ctx);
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

  async #upgrade(
    gw: GatewayRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
  ): Promise<Response | undefined> {
    if (this.#state !== "listening" || this.#tracker.draining) return unavailable();
    let customData: Readonly<Record<string, unknown>> | undefined;
    try {
      if (gw.upgrade) {
        let query: URLSearchParams | undefined,
          cookies: CookieJar | undefined,
          ipDone = false,
          ipVal: string | undefined;
        const trusted = this.#trustedProxies;
        const uctx: UpgradeContext = {
          request: req,
          gateway: gw.name,
          path: gw.path,
          headers: req.headers,
          get query() {
            return (query ??= parseQuery(req.url));
          },
          get cookies() {
            return (cookies ??= new CookieJar(req));
          },
          get ip() {
            if (!ipDone) {
              ipDone = true;
              ipVal = resolveClientIp(req, srv.requestIP(req)?.address, trusted);
            }
            return ipVal;
          },
        };
        const res = await gw.upgrade(uctx);
        if (res instanceof Response) return res;
        if (res === false) return new Response("Forbidden", { status: 403 });
        if (res && typeof res === "object" && "allow" in res) {
          const dec = res as UpgradeDecision;
          if (!dec.allow) return new Response("Forbidden", { status: 403 });
          if (dec.data && typeof dec.data === "object") customData = Object.freeze({ ...dec.data });
        }
      }
    } catch (cause) {
      this.#logger.error("WebSocket upgrade rejected by handler", cause, {
        event: "http.ws.upgradeRejected",
        gateway: gw.name,
        path: gw.path,
      });
      return new Response("Upgrade failed", { status: 500 });
    }
    if (this.#state !== "listening" || this.#tracker.draining) return unavailable();
    return srv.upgrade(req, {
      data: { gateway: gw, ...(customData === undefined ? {} : { data: customData }) },
    })
      ? undefined
      : new Response("WebSocket upgrade failed", { status: 400 });
  }

  #websocketHandler() {
    const bytes = (d: Buffer) => (d instanceof Uint8Array ? d : new Uint8Array(d));
    return {
      open: (ws: ServerWebSocket<GatewaySocketData>) => {
        const ctx = createSocketRuntime(ws);
        this.#socketContexts.set(ws, ctx);
        void this.#invokeSocket("open", ctx, ws);
      },
      message: (ws: ServerWebSocket<GatewaySocketData>, m: string | Buffer) => {
        const ctx = this.#socketContexts.get(ws);
        if (ctx) void this.#invokeSocket("message", ctx, ws, typeof m === "string" ? m : bytes(m));
      },
      close: (ws: ServerWebSocket<GatewaySocketData>, code: number, reason: string) => {
        const ctx = this.#socketContexts.get(ws);
        this.#socketContexts.delete(ws);
        if (!ctx) return;
        const pending = this.#invokeSocket("close", ctx, ws, code, reason);
        const drop = () =>
          ctx.dispose().catch((c) =>
            this.#logger.error("WebSocket scope dispose failed", c, {
              event: "http.ws.scopeDisposeFailed",
            }),
          );
        const cleanup = pending ? pending.finally(drop) : drop();
        this.#pendingSocketCleanups.add(cleanup);
        void cleanup.finally(() => this.#pendingSocketCleanups.delete(cleanup));
      },
      ping: (ws: ServerWebSocket<GatewaySocketData>, d: Buffer) => {
        const c = this.#socketContexts.get(ws);
        if (c) void this.#invokeSocket("ping", c, ws, bytes(d));
      },
      pong: (ws: ServerWebSocket<GatewaySocketData>, d: Buffer) => {
        const c = this.#socketContexts.get(ws);
        if (c) void this.#invokeSocket("pong", c, ws, bytes(d));
      },
    };
  }

  #invokeSocket(
    kind: SocketEvent,
    ctx: SocketContext,
    ws: ServerWebSocket<GatewaySocketData>,
    ...args: unknown[]
  ): Promise<void> | undefined {
    const rt = ws.data.gateway;
    const h = rt[kind];
    if (!h) return undefined;
    const logErr = (c: unknown) =>
      this.#logger.error(`WebSocket ${kind} handler failed`, c, {
        event: "http.ws.handlerFailed",
        gateway: rt.name,
        kind,
      });
    try {
      const res = (h as (...a: unknown[]) => unknown)(ctx, ...args);
      if (isThenable(res)) return Promise.resolve(res).then(() => undefined, logErr);
    } catch (c) {
      logErr(c);
    }
    return undefined;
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
    for (const [s, c] of [...this.#streams]) {
      c.abort(new Error("HTTP server shutting down"));
      s.close();
    }
    this.#closeSockets("server shutting down");
    if (!(await this.#waitUntil(stopping, deadline))) timedOut = true;
    if (!timedOut && this.#pendingSocketCleanups.size > 0) {
      const waitC = (async () => {
        while (this.#pendingSocketCleanups.size > 0)
          await Promise.allSettled([...this.#pendingSocketCleanups]);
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
