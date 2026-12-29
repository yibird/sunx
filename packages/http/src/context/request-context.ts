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
import type { ContextStateMap, HttpContext, HttpMethod, RouteInfo, StateKey } from "../types.ts";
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

const UNPARSED = Symbol("unparsed");

/** Keep cached request data separate from resources that need committing or disposing. */
class ContextBag {
  // null means unread. An absent header or IP is cached as undefined.
  bodyLen: number | undefined | null = null;
  parsedBody: unknown = UNPARSED;
  rawBody: Uint8Array | undefined;
  ip: string | undefined | null = null;
  params: Readonly<Record<string, string>> | undefined;
  remoteAddress: string | undefined;
  query: URLSearchParams | undefined;
  cookies: CookieJar | undefined;
  state: Map<symbol, unknown> | undefined;
  lifecycle: RequestLifecycle | undefined;
}

class RequestLifecycle {
  abort: AbortController | undefined;
  signal: AbortSignal | undefined;
  abortListener: (() => void) | undefined;
  firstListener: ((reason?: unknown) => void) | undefined;
  listeners: Set<(reason?: unknown) => void> | undefined;
  aborted = false;
  reason: unknown;
  session: HttpSession | undefined;
  sessionManagedAsync = false;
  sessionCommitted = false;
  scope: ScopeContext | undefined;
  deferred = false;

  get needsCleanup(): boolean {
    return (
      this.session !== undefined ||
      this.scope !== undefined ||
      this.deferred ||
      this.abortListener !== undefined ||
      this.firstListener !== undefined ||
      (this.listeners !== undefined && this.listeners.size > 0)
    );
  }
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
  /** @internal Monomorphic fast-check marker avoiding `instanceof` prototype walks on live requests. */
  readonly _isTpl = true as const;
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

function notifyAbort(bag: RequestLifecycle, reason: unknown): void {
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

function lifecycleOf(ctx: RequestContext<unknown>): RequestLifecycle {
  return ((ctx._bag ??= new ContextBag()).lifecycle ??= new RequestLifecycle());
}

function captureBodyLength(ctx: RequestContext<unknown>): number | undefined {
  const { method, serverRef } = ctx._tpl;
  if (method === "GET" || method === "HEAD" || serverRef === EMPTY_SERVER_REF) return;
  const bag = (ctx._bag ??= new ContextBag());
  bag.bodyLen = undefined;
  if (!serverRef.current) return;
  const h = ctx.request.headers;
  const raw = h.get("content-length");
  const len = raw === null ? undefined : parseContentLength(raw);
  if (len !== undefined && !h.has("transfer-encoding") && !h.has("content-encoding")) {
    return (bag.bodyLen = len);
  }
}

function attachAbort(bag: RequestLifecycle, inc: AbortSignal): void {
  if (bag.abortListener || !inc) return;
  const fn = (): void => {
    bag.abortListener = undefined;
    if (bag.aborted) return;
    bag.aborted = true;
    bag.reason = inc.reason;
    if (bag.abort && !bag.abort.signal.aborted) bag.abort.abort(bag.reason);
    notifyAbort(bag, inc.reason);
  };
  bag.abortListener = fn;
  inc.addEventListener("abort", fn, { once: true });
}

function detachAbort(ctx: RequestContext<unknown>, bag: RequestLifecycle): void {
  if (!bag.abortListener) return;
  ctx.request.signal?.removeEventListener("abort", bag.abortListener);
  bag.abortListener = undefined;
}

function initContextSlow(
  ctx: RequestContext<unknown>,
  routeOrTpl: RouteInfo | RouteContextTemplate,
  moduleRefOrParams?: ModuleRef | Readonly<Record<string, string>>,
  optionsOrRemote?: RequestContextOptions | string,
  captureTransportLen?: boolean,
): RouteContextTemplate {
  if ((routeOrTpl as RouteContextTemplate)._isTpl === true) {
    const tpl = routeOrTpl as RouteContextTemplate;
    if (moduleRefOrParams !== undefined) {
      (ctx._bag ??= new ContextBag()).params = moduleRefOrParams as Readonly<
        Record<string, string>
      >;
    }
    if (optionsOrRemote !== undefined) {
      (ctx._bag ??= new ContextBag()).remoteAddress = optionsOrRemote as string;
    }
    if (captureTransportLen) {
      (ctx as { _tpl: RouteContextTemplate })._tpl = tpl;
      captureBodyLength(ctx);
    }
    return tpl;
  }
  const opts = optionsOrRemote as RequestContextOptions | undefined;
  const tpl = buildSlowTemplate(
    ctx.request,
    routeOrTpl as RouteInfo,
    moduleRefOrParams as ModuleRef | undefined,
    opts,
  );
  if (opts !== undefined) {
    if (opts.params !== undefined) (ctx._bag ??= new ContextBag()).params = opts.params;
    if (opts.remoteAddress !== undefined)
      (ctx._bag ??= new ContextBag()).remoteAddress = opts.remoteAddress;
    if (opts.captureTransportBodyLength) {
      (ctx as { _tpl: RouteContextTemplate })._tpl = tpl;
      captureBodyLength(ctx);
    }
  }
  return tpl;
}

export class RequestContext<P = Readonly<Record<string, string>>> implements HttpContext<P> {
  readonly request: BunRequest;
  /** @internal Plain inline fields (no ES `#private`) so JSC FTL can scalar-replace short-lived contexts. */
  readonly _tpl: RouteContextTemplate;
  /** @internal Lazy bag holding optional overrides (`params`, `remoteAddress`), caches, and lifecycle state. */
  _bag: ContextBag | undefined = undefined;
  /** @internal */
  _closed = false;
  /**
   * Intrusive 4-state RequestTracker slot (fits in 6 inline JSC object slots — zero Butterfly alloc):
   *   -3 = server-managed untracked sync fast path (upgrades to -1 if async)
   *   -2 = unmanaged / finished
   *   -1 = counted in-flight, no resources registered (zero array / GC write barrier)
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
    if (
      (routeOrTpl as RouteContextTemplate)._isTpl === true &&
      moduleRefOrParams === undefined &&
      optionsOrRemote === undefined &&
      !captureTransportLen
    ) {
      this._tpl = routeOrTpl as RouteContextTemplate;
      return;
    }
    this._tpl = initContextSlow(
      this,
      routeOrTpl,
      moduleRefOrParams,
      optionsOrRemote,
      captureTransportLen,
    );
  }

  get route(): RouteInfo {
    return this._tpl.route;
  }
  /** @internal */
  get [HTTP_MODULE_REF](): ModuleRef | undefined {
    return this._tpl.moduleRef;
  }
  get method(): HttpMethod {
    return this._tpl.dynamicMethod ? (this.request.method as HttpMethod) : this._tpl.method;
  }
  get path(): string {
    return this._tpl.path;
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
    const bag = this._bag;
    if (bag === undefined) {
      return ((this.request as BunRequest & { params?: P }).params ?? EMPTY_PARAMS) as P;
    }
    return (bag.params ??
      (this.request as BunRequest & { params?: P }).params ??
      EMPTY_PARAMS) as P;
  }
  get rawParams(): Readonly<Record<string, string>> {
    const bag = this._bag;
    if (bag === undefined) {
      return ((this.request as BunRequest & { params?: Readonly<Record<string, string>> }).params ??
        EMPTY_PARAMS) as Readonly<Record<string, string>>;
    }
    return (bag.params ??
      (this.request as BunRequest & { params?: Readonly<Record<string, string>> }).params ??
      EMPTY_PARAMS) as Readonly<Record<string, string>>;
  }
  get transportBodyLength(): number | undefined {
    const bag = this._bag;
    return bag !== undefined && bag.bodyLen !== null ? bag.bodyLen : captureBodyLength(this);
  }
  get hasParsedBody(): boolean {
    return this._bag !== undefined && this._bag.parsedBody !== UNPARSED;
  }
  get parsedBody(): unknown {
    const value = this._bag?.parsedBody;
    return value === UNPARSED ? undefined : value;
  }
  setParsedBody(value: unknown): void {
    (this._bag ??= new ContextBag()).parsedBody = value;
  }
  get rawBody(): Uint8Array | undefined {
    return this._bag?.rawBody;
  }
  setRawBody(bytes: Uint8Array): void {
    (this._bag ??= new ContextBag()).rawBody = bytes;
  }
  get query(): URLSearchParams {
    return ((this._bag ??= new ContextBag()).query ??= parseQuery(this.request.url));
  }
  get searchParams(): URLSearchParams {
    return this.query;
  }
  get valid(): Readonly<RouteInput> {
    return EMPTY_VALID;
  }
  get cookies(): CookieJar {
    return ((this._bag ??= new ContextBag()).cookies ??= new CookieJar(this.request));
  }
  get session(): HttpSession {
    const bag = lifecycleOf(this);
    return (bag.session ??= this._tpl.sessionManager.resolveSync(this as unknown as HttpContext));
  }
  /** @internal Attaches a preloaded session in eager/async `SessionStore` mode. */
  _attachSession(session: HttpSession, managedAsync: boolean): void {
    const bag = lifecycleOf(this);
    bag.session = session;
    bag.sessionManagedAsync = managedAsync;
  }
  get state(): ContextStateMap {
    return ((this._bag ??= new ContextBag()).state ??= new Map()) as ContextStateMap;
  }
  get<T>(key: StateKey<T>): T | undefined {
    return this._bag?.state?.get(key) as T | undefined;
  }
  has<T>(key: StateKey<T>): boolean {
    return this._bag?.state?.has(key) ?? false;
  }
  set<T>(key: StateKey<T>, value: NoInfer<T>): void {
    ((this._bag ??= new ContextBag()).state ??= new Map()).set(key, value);
  }
  delete<T>(key: StateKey<T>): boolean {
    return this._bag?.state?.delete(key) ?? false;
  }
  get deferred(): boolean {
    return this._bag?.lifecycle?.deferred === true;
  }
  /** Standalone/unmatched contexts cannot register themselves on a later scope or signal access. */
  get needsTracking(): boolean {
    return this._bag?.lifecycle !== undefined || !this._tpl.tracker;
  }
  deferDispose(): void {
    lifecycleOf(this).deferred = true;
  }
  /** A read-only cookie jar needs no commit once the response has been serialized. */
  fastClose(): boolean {
    const bag = this._bag;
    if (bag === undefined) {
      this._closed = true;
      return true;
    }
    if (bag.lifecycle?.needsCleanup === true || bag.cookies?.hasPending === true) return false;
    this._closed = true;
    return true;
  }
  hasPendingCookies(): boolean {
    const bag = this._bag;
    const session = bag?.lifecycle?.session;
    return (
      bag?.cookies?.hasPending === true ||
      session?.isDirty === true ||
      session?.isDestroyed === true
    );
  }
  applyCookies(res: Response): Response {
    const bag = this._bag;
    const life = bag?.lifecycle;
    if (life?.session !== undefined && !life.sessionManagedAsync && !life.sessionCommitted) {
      life.sessionCommitted = true;
      this._tpl.sessionManager.commitSync(this as unknown as HttpContext, life.session);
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
    const bag = (this._bag ??= new ContextBag());
    if (bag.ip !== null) return bag.ip;
    bag.ip = undefined;
    const direct =
      bag.remoteAddress ?? this._tpl.serverRef.current?.requestIP(this.request)?.address;
    return (bag.ip = resolveClientIp(this.request, direct, this._tpl.trustedProxies));
  }

  get scope(): ScopeContext {
    if (this._closed || this._tpl.tracker?.disposed) {
      throw new HttpDefinitionError(
        "Cannot access request DI scope after the request context has been disposed.",
      );
    }
    const bag = lifecycleOf(this);
    if (bag.scope) return bag.scope;
    const ref = this._tpl.moduleRef;
    if (!ref) throw new HttpDefinitionError("No module context is available for this request.");
    const scope = (bag.scope = ref.createScope("request"));
    if (this._trackIdx === -1) this._tpl.tracker?.track(this);
    return scope;
  }

  get signal(): AbortSignal {
    const bag = lifecycleOf(this);
    if (bag.signal) return bag.signal;
    const abort = (bag.abort = new AbortController());
    bag.signal = abort.signal;
    const tracker = this._tpl.tracker;
    if (!bag.aborted && tracker?.aborted) {
      bag.aborted = true;
      bag.reason = tracker.abortReason;
    }
    if (bag.aborted) {
      abort.abort(bag.reason);
    } else if (!this._closed) {
      const inc = this.request.signal;
      if (inc?.aborted) {
        bag.aborted = true;
        bag.reason = inc.reason;
        abort.abort(inc.reason);
      } else {
        attachAbort(bag, inc);
        if (this._trackIdx === -1) tracker?.track(this);
      }
    }
    return bag.signal;
  }

  onAbort(listener: (reason?: unknown) => void): () => void {
    const bag = lifecycleOf(this);
    const tracker = this._tpl.tracker;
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
    if (this._closed) return NOOP;
    if (bag.firstListener === undefined && !bag.listeners?.size) {
      bag.firstListener = listener;
    } else if (bag.firstListener !== listener) {
      const listeners = (bag.listeners ??= new Set());
      if (bag.firstListener !== undefined) {
        listeners.add(bag.firstListener);
        bag.firstListener = undefined;
      }
      listeners.add(listener);
    }
    attachAbort(bag, inc);
    if (this._trackIdx === -1) tracker?.track(this);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (bag.firstListener === listener) bag.firstListener = undefined;
      else bag.listeners?.delete(listener);
      if (!bag.listeners?.size && bag.firstListener === undefined && !bag.signal) {
        detachAbort(this, bag);
      }
    };
  }

  abort(reason?: unknown): void {
    const bag = lifecycleOf(this);
    detachAbort(this, bag);
    if (!bag.aborted) {
      bag.aborted = true;
      bag.reason = reason;
    }
    if (bag.abort && !bag.abort.signal.aborted) bag.abort.abort(bag.reason);
    notifyAbort(bag, bag.reason);
  }

  dispose(): Promise<void> | undefined {
    if (this._closed) return;
    this._closed = true;
    const bag = this._bag?.lifecycle;
    if (!bag) return;
    detachAbort(this, bag);
    bag.firstListener = undefined;
    bag.listeners?.clear();
    const scope = bag.scope;
    bag.scope = undefined;
    return scope?.dispose();
  }
}
