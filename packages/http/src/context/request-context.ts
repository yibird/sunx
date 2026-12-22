// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import type { ModuleRef, ScopeContext } from "@sunxjs/core";
import { CookieJar } from "../cookies/index.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import { html, json, noContent, redirect, text } from "../routing/response.ts";
import {
  DEFAULT_STANDALONE_SESSION_MANAGER,
  type HttpSession,
  type SessionManager,
} from "../session/index.ts";
import type { HttpContext, HttpMethod, RouteInfo, StateKey } from "../types.ts";
import type { RouteInput } from "../validation/index.ts";
import {
  parseContentLength,
  parseQuery,
  resolveClientIp,
  type CompiledTrustedProxies,
} from "./ip.ts";

const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_VALID: Readonly<RouteInput> = Object.freeze({});
const NOOP = (): void => {};

/** @internal 供官方中间件（如 `@sunxjs/logger/http`）同步读取当前路由所属 `ModuleRef`，免除创建请求级 `ScopeContext`。 */
export const HTTP_MODULE_REF = Symbol.for("sunx:http:module-ref");

export const createStateKey = <T = unknown>(description = "sunx.http.state"): StateKey<T> =>
  Symbol(description) as StateKey<T>;

export interface RequestIpServer {
  requestIP(request: Request): { readonly address: string } | null;
}

export interface RequestContextOptions {
  readonly captureTransportBodyLength?: boolean;
  readonly method?: HttpMethod;
  readonly path?: string;
  readonly server?: RequestIpServer;
  readonly remoteAddress?: string;
  readonly trustedProxies?: CompiledTrustedProxies;
  readonly params?: Readonly<Record<string, string>>;
  readonly sessionManager?: SessionManager;
}

class ContextBag {
  bodyLen: number | undefined = undefined;
  bodyLenDone = false;
  hasParsedBody = false;
  parsedBody: unknown = undefined;
  rawBody: Uint8Array | undefined = undefined;
  abort: AbortController | undefined = undefined;
  signal: AbortSignal | undefined = undefined;
  abortListener: (() => void) | undefined = undefined;
  firstListener: ((reason?: unknown) => void) | undefined = undefined;
  listeners: Set<(reason?: unknown) => void> | undefined = undefined;
  aborted = false;
  reason: unknown = undefined;
  query: URLSearchParams | undefined = undefined;
  cookies: CookieJar | undefined = undefined;
  session: HttpSession | undefined = undefined;
  sessionManagedAsync = false;
  sessionCommitted = false;
  state: Map<symbol, unknown> | undefined = undefined;
  scope: ScopeContext | undefined = undefined;
  ipDone = false;
  ip: string | undefined = undefined;
  deferred = false;
}

const EMPTY_SERVER_REF: { current: RequestIpServer | undefined } = Object.freeze({
  current: undefined,
});

export interface PooledChainSlot {
  release(): void;
}

export interface LazyRequestTracker {
  readonly aborted: boolean;
  readonly abortReason: unknown;
  readonly disposed: boolean;
  track(ctx: RequestContext<unknown>): void;
}

export class RouteContextTemplate {
  readonly route: RouteInfo;
  readonly method: HttpMethod;
  readonly path: string;
  readonly moduleRef: ModuleRef | undefined;
  readonly serverRef: { current: RequestIpServer | undefined };
  readonly trustedProxies: CompiledTrustedProxies | undefined;
  readonly dynamicMethod: boolean;
  readonly tracker: LazyRequestTracker | undefined;
  readonly sessionManager: SessionManager;

  constructor(
    route: RouteInfo,
    method: HttpMethod,
    path: string,
    moduleRef: ModuleRef | undefined,
    serverRef: { current: RequestIpServer | undefined } = EMPTY_SERVER_REF,
    trustedProxies?: CompiledTrustedProxies,
    dynamicMethod = false,
    tracker?: LazyRequestTracker,
    sessionManager: SessionManager = DEFAULT_STANDALONE_SESSION_MANAGER,
  ) {
    this.route = route;
    this.method = method;
    this.path = path;
    this.moduleRef = moduleRef;
    this.serverRef = serverRef;
    this.trustedProxies = trustedProxies;
    this.dynamicMethod = dynamicMethod;
    this.tracker = tracker;
    this.sessionManager = sessionManager;
  }
}

export function createRouteContextTemplate(
  route: RouteInfo,
  method: HttpMethod,
  path: string,
  moduleRef: ModuleRef | undefined,
  serverRef: { current: RequestIpServer | undefined } = EMPTY_SERVER_REF,
  trustedProxies?: CompiledTrustedProxies,
  dynamicMethod = false,
  tracker?: LazyRequestTracker,
  sessionManager: SessionManager = DEFAULT_STANDALONE_SESSION_MANAGER,
): RouteContextTemplate {
  return new RouteContextTemplate(
    route,
    method,
    path,
    moduleRef,
    serverRef,
    trustedProxies,
    dynamicMethod,
    tracker,
    sessionManager,
  );
}

function notifyAbort(bag: ContextBag, reason: unknown): void {
  const first = bag.firstListener;
  if (first !== undefined) {
    bag.firstListener = undefined;
    try {
      first(reason);
    } catch {
      /* isolate */
    }
  }
  if (!bag.listeners?.size) return;
  const snap = [...bag.listeners];
  bag.listeners.clear();
  for (const fn of snap) {
    try {
      fn(reason);
    } catch {
      /* isolate */
    }
  }
}

function buildSlowTemplate(
  request: BunRequest,
  route: RouteInfo,
  moduleRef: ModuleRef | undefined,
  opts: RequestContextOptions | undefined,
): RouteContextTemplate {
  return new RouteContextTemplate(
    route,
    (opts?.method ?? request.method) as HttpMethod,
    opts?.path ?? route.path,
    moduleRef,
    opts?.server ? { current: opts.server } : EMPTY_SERVER_REF,
    opts?.trustedProxies,
    false,
    undefined,
    opts?.sessionManager ?? DEFAULT_STANDALONE_SESSION_MANAGER,
  );
}

export class RequestContext<P = Readonly<Record<string, string>>> implements HttpContext<P> {
  readonly request: BunRequest;
  readonly #tpl: RouteContextTemplate;
  readonly #params: Readonly<Record<string, string>> | undefined;
  readonly #remoteAddress: string | undefined;
  #bag: ContextBag | undefined = undefined;
  #closed = false;
  /**
   * Intrusive 4-state RequestTracker slot (fits in 8 inline JSC object slots — zero Butterfly alloc):
   *   -3 = server-managed untracked sync fast path (upgrades to -1 if async)
   *   -2 = unmanaged / finished
   *   -1 = counted in-flight, no lazy bag registered (zero array / GC write barrier)
   *   >= 0 = counted in-flight AND indexed in tracker active list for abortAll / teardown
   */
  _trackIdx = -2;
  /** @internal Pooled middleware runner slot released when RequestTracker finishes the request. */
  _chainSlot: PooledChainSlot | undefined = undefined;

  constructor(
    request: BunRequest,
    routeOrTpl: RouteInfo | RouteContextTemplate,
    moduleRefOrParams?: ModuleRef | Readonly<Record<string, string>>,
    optionsOrRemote?: RequestContextOptions | string,
    captureTransportLen?: boolean,
  ) {
    this.request = request;
    if (routeOrTpl instanceof RouteContextTemplate) {
      this.#tpl = routeOrTpl;
      this.#params = moduleRefOrParams as Readonly<Record<string, string>> | undefined;
      this.#remoteAddress = optionsOrRemote as string | undefined;
      if (captureTransportLen) this.#captureBodyLength();
      return;
    }
    const opts = optionsOrRemote as RequestContextOptions | undefined;
    this.#tpl = buildSlowTemplate(
      request,
      routeOrTpl as RouteInfo,
      moduleRefOrParams as ModuleRef | undefined,
      opts,
    );
    this.#params = opts?.params;
    this.#remoteAddress = opts?.remoteAddress;
    if (opts?.captureTransportBodyLength) this.#captureBodyLength();
  }

  get route(): RouteInfo {
    return this.#tpl.route;
  }
  /** @internal */
  get [HTTP_MODULE_REF](): ModuleRef | undefined {
    return this.#tpl.moduleRef;
  }
  get method(): HttpMethod {
    return this.#tpl.dynamicMethod ? (this.request.method as HttpMethod) : this.#tpl.method;
  }
  get path(): string {
    return this.#tpl.path;
  }
  get req(): BunRequest {
    return this.request;
  }
  get headers(): Headers {
    return this.request.headers;
  }
  get requestHeaders(): Headers {
    return this.request.headers;
  }
  get params(): P {
    return (this.#params ??
      (this.request as BunRequest & { params?: P }).params ??
      EMPTY_PARAMS) as P;
  }
  get rawParams(): Readonly<Record<string, string>> {
    return (this.#params ??
      (this.request as BunRequest & { params?: Readonly<Record<string, string>> }).params ??
      EMPTY_PARAMS) as Readonly<Record<string, string>>;
  }
  get transportBodyLength(): number | undefined {
    if (!this.#bag?.bodyLenDone) this.#captureBodyLength();
    return this.#bag?.bodyLen;
  }
  get hasParsedBody(): boolean {
    return this.#bag?.hasParsedBody === true;
  }
  get parsedBody(): unknown {
    return this.#bag?.parsedBody;
  }
  setParsedBody(value: unknown): void {
    const bag = (this.#bag ??= new ContextBag());
    bag.hasParsedBody = true;
    bag.parsedBody = value;
  }
  get rawBody(): Uint8Array | undefined {
    return this.#bag?.rawBody;
  }
  setRawBody(bytes: Uint8Array): void {
    (this.#bag ??= new ContextBag()).rawBody = bytes;
  }
  get query(): URLSearchParams {
    return ((this.#bag ??= new ContextBag()).query ??= parseQuery(this.request.url));
  }
  get searchParams(): URLSearchParams {
    return this.query;
  }
  get valid(): Readonly<RouteInput> {
    return EMPTY_VALID;
  }
  get cookies(): CookieJar {
    return ((this.#bag ??= new ContextBag()).cookies ??= new CookieJar(this.request));
  }
  get session(): HttpSession {
    const bag = (this.#bag ??= new ContextBag());
    return (bag.session ??= this.#tpl.sessionManager.resolveSync(this as unknown as HttpContext));
  }
  /** @internal Attaches a preloaded session in eager/async `SessionStore` mode. */
  _attachSession(session: HttpSession, managedAsync: boolean): void {
    const bag = (this.#bag ??= new ContextBag());
    bag.session = session;
    bag.sessionManagedAsync = managedAsync;
  }
  get state(): Map<symbol, unknown> {
    return ((this.#bag ??= new ContextBag()).state ??= new Map());
  }
  get<T>(key: StateKey<T>): T | undefined {
    return this.#bag?.state?.get(key) as T | undefined;
  }
  has(key: StateKey<unknown>): boolean {
    return this.#bag?.state?.has(key) ?? false;
  }
  set<T>(key: StateKey<T>, value: T): void {
    this.state.set(key, value);
  }
  delete(key: StateKey<unknown>): boolean {
    return this.#bag?.state?.delete(key) ?? false;
  }
  get deferred(): boolean {
    return this.#bag?.deferred === true;
  }
  get hasBag(): boolean {
    return this.#bag !== undefined;
  }
  deferDispose(): void {
    (this.#bag ??= new ContextBag()).deferred = true;
  }
  /** Fast-path close when no cookies, scope, deferred flag, or active abort listeners need teardown. */
  fastClose(): boolean {
    const bag = this.#bag;
    if (bag === undefined) {
      this.#closed = true;
      return true;
    }
    if (
      bag.cookies !== undefined ||
      bag.session !== undefined ||
      bag.scope !== undefined ||
      bag.deferred === true ||
      bag.abortListener !== undefined ||
      bag.firstListener !== undefined ||
      (bag.listeners !== undefined && bag.listeners.size > 0)
    ) {
      return false;
    }
    this.#closed = true;
    return true;
  }
  hasPendingCookies(): boolean {
    const bag = this.#bag;
    return (
      bag !== undefined &&
      (bag.cookies?.hasPending === true ||
        bag.session?.isDirty === true ||
        bag.session?.isDestroyed === true)
    );
  }
  applyCookies(res: Response): Response {
    const bag = this.#bag;
    if (bag?.session !== undefined && !bag.sessionManagedAsync && !bag.sessionCommitted) {
      bag.sessionCommitted = true;
      this.#tpl.sessionManager.commitSync(this as unknown as HttpContext, bag.session);
    }
    return bag?.cookies ? bag.cookies.apply(res) : res;
  }
  json(v: unknown, i?: ResponseInit): Response {
    return json(v, i);
  }
  text(v: string, i?: ResponseInit): Response {
    return text(v, i);
  }
  html(v: string, i?: ResponseInit): Response {
    return html(v, i);
  }
  redirect(u: string, s = 302): Response {
    return redirect(u, s);
  }
  noContent(i?: ResponseInit): Response {
    return noContent(i);
  }

  get ip(): string | undefined {
    const bag = (this.#bag ??= new ContextBag());
    if (bag.ipDone) return bag.ip;
    bag.ipDone = true;
    const direct =
      this.#remoteAddress ?? this.#tpl.serverRef.current?.requestIP(this.request)?.address;
    return (bag.ip = resolveClientIp(this.request, direct, this.#tpl.trustedProxies));
  }

  get scope(): ScopeContext {
    if (this.#closed || this.#tpl.tracker?.disposed) {
      throw new HttpDefinitionError(
        "Cannot access request DI scope after the request context has been disposed.",
      );
    }
    const bag = (this.#bag ??= new ContextBag());
    if (bag.scope) return bag.scope;
    const ref = this.#tpl.moduleRef;
    if (!ref) throw new HttpDefinitionError("No module context is available for this request.");
    const scope = (bag.scope = ref.createScope("request"));
    if (this._trackIdx === -1) this.#tpl.tracker?.track(this);
    return scope;
  }

  get signal(): AbortSignal {
    const bag = (this.#bag ??= new ContextBag());
    if (bag.signal) return bag.signal;
    const abort = (bag.abort ??= new AbortController());
    bag.signal = abort.signal;
    const tracker = this.#tpl.tracker;
    if (!bag.aborted && tracker?.aborted) {
      bag.aborted = true;
      bag.reason = tracker.abortReason;
    }
    if (bag.aborted) {
      if (!abort.signal.aborted) abort.abort(bag.reason);
    } else if (!this.#closed) {
      const inc = this.request.signal;
      if (inc?.aborted) {
        bag.aborted = true;
        bag.reason = inc.reason;
        abort.abort(inc.reason);
      } else {
        this.#attachAbort(bag);
        if (this._trackIdx === -1) tracker?.track(this);
      }
    }
    return bag.signal;
  }

  onAbort(listener: (reason?: unknown) => void): () => void {
    const bag = (this.#bag ??= new ContextBag());
    const tracker = this.#tpl.tracker;
    if (!bag.aborted && tracker?.aborted) {
      bag.aborted = true;
      bag.reason = tracker.abortReason;
    }
    const inc = this.request.signal;
    if (!bag.aborted && inc?.aborted) {
      bag.aborted = true;
      bag.reason = inc.reason;
    }
    if (bag.aborted) {
      try {
        listener(bag.reason);
      } catch {
        /* isolate */
      }
      return NOOP;
    }
    if (this.#closed) return NOOP;
    if (
      bag.firstListener === undefined &&
      (bag.listeners === undefined || bag.listeners.size === 0)
    ) {
      bag.firstListener = listener;
      this.#attachAbort(bag);
      if (this._trackIdx === -1) tracker?.track(this);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (bag.firstListener === listener) {
          bag.firstListener = undefined;
          if (!bag.listeners?.size && !bag.signal) this.#detachAbort(bag);
        } else if (bag.listeners) {
          bag.listeners.delete(listener);
          if (bag.listeners.size === 0 && bag.firstListener === undefined && !bag.signal) {
            this.#detachAbort(bag);
          }
        }
      };
    }
    if (bag.firstListener === listener) {
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (bag.firstListener === listener) {
          bag.firstListener = undefined;
          if (!bag.listeners?.size && !bag.signal) this.#detachAbort(bag);
        } else if (bag.listeners) {
          bag.listeners.delete(listener);
          if (bag.listeners.size === 0 && bag.firstListener === undefined && !bag.signal) {
            this.#detachAbort(bag);
          }
        }
      };
    }
    const listeners = (bag.listeners ??= new Set());
    if (bag.firstListener !== undefined) {
      listeners.add(bag.firstListener);
      bag.firstListener = undefined;
    }
    listeners.add(listener);
    this.#attachAbort(bag);
    if (this._trackIdx === -1) tracker?.track(this);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && bag.firstListener === undefined && !bag.signal) {
        this.#detachAbort(bag);
      }
    };
  }

  abort(reason?: unknown): void {
    const bag = (this.#bag ??= new ContextBag());
    this.#detachAbort(bag);
    if (!bag.aborted) {
      bag.aborted = true;
      bag.reason = reason;
    }
    if (bag.abort && !bag.abort.signal.aborted) bag.abort.abort(bag.reason);
    notifyAbort(bag, bag.reason);
  }

  dispose(): Promise<void> | undefined {
    if (this.#closed) return;
    this.#closed = true;
    const bag = this.#bag;
    if (!bag) return;
    this.#detachAbort(bag);
    bag.firstListener = undefined;
    bag.listeners?.clear();
    const scope = bag.scope;
    bag.scope = undefined;
    return scope?.dispose();
  }

  #captureBodyLength(): void {
    const bag = (this.#bag ??= new ContextBag());
    if (bag.bodyLenDone) return;
    bag.bodyLenDone = true;
    if (!this.#tpl.serverRef.current || this.#tpl.method === "GET" || this.#tpl.method === "HEAD")
      return;
    const h = this.request.headers;
    const raw = h.get("content-length");
    const len = raw === null ? undefined : parseContentLength(raw);
    if (len !== undefined && !h.has("transfer-encoding") && !h.has("content-encoding")) {
      bag.bodyLen = len;
    }
  }

  #attachAbort(bag: ContextBag): void {
    const inc = this.request.signal;
    if (bag.abortListener || bag.aborted || this.#closed || !inc || inc.aborted) return;
    const fn = (): void => {
      bag.abortListener = undefined;
      if (bag.aborted) return;
      bag.aborted = true;
      bag.reason = inc.reason;
      if (bag.abort && !bag.abort.signal.aborted) bag.abort.abort(inc.reason);
      notifyAbort(bag, inc.reason);
    };
    bag.abortListener = fn;
    inc.addEventListener("abort", fn, { once: true });
  }

  #detachAbort(bag: ContextBag): void {
    if (!bag.abortListener) return;
    this.request.signal?.removeEventListener("abort", bag.abortListener);
    bag.abortListener = undefined;
  }
}
