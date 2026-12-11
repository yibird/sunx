import type { BunRequest } from "bun";
import type { ModuleRef, ScopeContext } from "@sunx/core";
import { CookieJar } from "../cookies.ts";
import { HttpDefinitionError } from "../error/errors.ts";
import { html, json, noContent, redirect, text } from "../route/responses.ts";
import type { TrustedProxiesOption } from "../server/settings.ts";
import type { HttpContext, HttpMethod, RouteInfo, StateKey } from "../types.ts";
import type { RouteInput } from "../validation/schema.ts";

/** 无路径参数时复用的冻结空对象，避免每次读取 `ctx.params` 分配新对象。 */
const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

/** 标记 `HandlerInput` 中未经过校验覆盖的输入源，用于回退到原始上下文。 */
const UNSET = Symbol("sunx.http.unset");

/** 不可变空函数，供无需清理的 `onAbort()` 返回值复用。 */
const NOOP = (): void => {};

/** 逐字符解析十进制长度；非法字符或空串返回 undefined，避免正则分配。 */
function parseContentLength(value: string): number | undefined {
  if (value.length === 0) return undefined;
  let length = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return undefined;
    length = length * 10 + (code - 48);
  }
  return length;
}

/** 创建类型安全的请求/连接状态键，配合 `ctx.get(key)` / `ctx.set(key, value)` 读写。 */
export function createStateKey<T = unknown>(description = "sunx.http.state"): StateKey<T> {
  return Symbol(description) as StateKey<T>;
}

/** 启动期预编译后的可信代理配置，避免每次读取 `ctx.ip` 重复构造 Set 或校验选项。 */
export type CompiledTrustedProxies =
  | { readonly kind: "none" }
  | { readonly kind: "all" }
  | { readonly kind: "hops"; readonly count: number }
  | { readonly kind: "set"; readonly ips: ReadonlySet<string> }
  | { readonly kind: "fn"; readonly check: (remoteAddress: string, request: Request) => boolean };

const TRUST_NONE: CompiledTrustedProxies = Object.freeze({ kind: "none" });
const TRUST_ALL: CompiledTrustedProxies = Object.freeze({ kind: "all" });

/** 校验并预编译 `HttpServerSettings.trustedProxies`。 */
export function compileTrustedProxies(
  option: TrustedProxiesOption | undefined,
): CompiledTrustedProxies {
  if (option === undefined || option === false) return TRUST_NONE;
  if (option === true) return TRUST_ALL;
  if (typeof option === "number") {
    if (!Number.isInteger(option) || option < 0) {
      throw new HttpDefinitionError("server.trustedProxies number must be a non-negative integer.");
    }
    return option === 0 ? TRUST_NONE : Object.freeze({ kind: "hops", count: option });
  }
  if (Array.isArray(option)) {
    const ips = new Set<string>();
    for (const item of option) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new HttpDefinitionError(
          "server.trustedProxies list must contain non-empty IP strings.",
        );
      }
      ips.add(item.trim());
    }
    return ips.size === 0 ? TRUST_NONE : Object.freeze({ kind: "set", ips });
  }
  if (typeof option === "function") {
    return Object.freeze({ kind: "fn", check: option });
  }
  throw new HttpDefinitionError(
    "server.trustedProxies must be a boolean, non-negative integer, IP list, or predicate.",
  );
}

/** 按预编译的 `trustedProxies` 规则从 `x-forwarded-for` 与直连对端地址解析客户端真实 IP。 */
export function resolveClientIp(
  request: Request,
  directAddress: string | undefined,
  trustedProxies: CompiledTrustedProxies | undefined,
): string | undefined {
  if (!trustedProxies || trustedProxies.kind === "none") return directAddress;
  const xff = request.headers.get("x-forwarded-for");
  if (!xff) return directAddress;
  const chain: string[] = [];
  for (const part of xff.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) chain.push(trimmed);
  }
  if (chain.length === 0) return directAddress;

  if (trustedProxies.kind === "all") return chain[0];
  if (trustedProxies.kind === "hops") {
    return chain[Math.max(0, chain.length - trustedProxies.count)];
  }
  if (trustedProxies.kind === "set") {
    if (directAddress === undefined || !trustedProxies.ips.has(directAddress)) return directAddress;
    for (let index = chain.length - 1; index >= 0; index--) {
      if (!trustedProxies.ips.has(chain[index]!)) return chain[index];
    }
    return chain[0];
  }
  if (directAddress === undefined) return undefined;
  let trustedDirect = false;
  try {
    trustedDirect = trustedProxies.check(directAddress, request);
  } catch {
    return directAddress;
  }
  if (!trustedDirect) return directAddress;
  for (let index = chain.length - 1; index >= 0; index--) {
    const candidate = chain[index]!;
    let trusted = false;
    try {
      trusted = trustedProxies.check(candidate, request);
    } catch {
      return candidate;
    }
    if (!trusted) return candidate;
  }
  return chain[0];
}

/** 构造 `RequestContext` 时的可选内部扩展参数。 */
export interface RequestContextOptions {
  /**
   * 中间件链可能读取 `transportBodyLength` 时在构造期捕获传输层事实，
   * 避免下游修改请求头改变 bodyLimit 的安全判定。快路径无需读取。
   */
  readonly captureTransportBodyLength?: boolean;
  readonly method?: HttpMethod;
  readonly path?: string;
  readonly server?: { requestIP(request: Request): { readonly address: string } | null };
  readonly remoteAddress?: string;
  readonly trustedProxies?: CompiledTrustedProxies;
}

/**
 * 仅按 `?` / `#` 切片解析查询字符串，避免构造完整 `new URL(url)` 的开销，
 * 同时保持与 `new URL(url).searchParams` 一致的片段边界行为。
 */
export function parseQuery(url: string): URLSearchParams {
  const queryIndex = url.indexOf("?");
  if (queryIndex === -1) return new URLSearchParams();
  const hashIndex = url.indexOf("#");
  if (hashIndex !== -1 && hashIndex < queryIndex) return new URLSearchParams();
  const raw = hashIndex === -1 ? url.slice(queryIndex + 1) : url.slice(queryIndex + 1, hashIndex);
  return new URLSearchParams(raw);
}

/**
 * 每个请求一个上下文。query、cookies、ip、abort signal、state 与模块作用域均按需创建；
 * 只读路由不访问这些能力时不会付出 URL 解析、CookieJar、requestIP 或 AbortController 的开销。
 */
export class RequestContext<P = Readonly<Record<string, string>>> implements HttpContext<P> {
  readonly request: BunRequest;
  readonly req: BunRequest;
  readonly route: RouteInfo;
  readonly method: HttpMethod;
  readonly path: string;
  #transportBodyLength: number | undefined;
  #transportBodyLengthResolved = false;
  readonly #moduleRef: ModuleRef | undefined;
  readonly #server:
    | { requestIP(request: Request): { readonly address: string } | null }
    | undefined;
  readonly #remoteAddress: string | undefined;
  readonly #trustedProxies: CompiledTrustedProxies | undefined;
  #abort: AbortController | undefined;
  #signal: AbortSignal | undefined;
  #abortListener: (() => void) | undefined;
  #onAbortListeners: Set<(reason?: unknown) => void> | undefined;
  #aborted = false;
  #abortReason: unknown = undefined;
  #query: URLSearchParams | undefined;
  #cookies: CookieJar | undefined;
  #state: Map<symbol, unknown> | undefined;
  #scope: ScopeContext | undefined;
  #ipResolved = false;
  #ip: string | undefined;
  #closed = false;
  #deferred = false;

  constructor(
    request: BunRequest,
    route: RouteInfo,
    moduleRef: ModuleRef | undefined,
    options?: RequestContextOptions,
  ) {
    this.request = request;
    this.req = request;
    this.route = route;
    this.#moduleRef = moduleRef;
    this.method = options?.method ?? (request.method as HttpMethod);
    this.path = options?.path ?? route.path;
    this.#server = options?.server;
    this.#remoteAddress = options?.remoteAddress;
    this.#trustedProxies = options?.trustedProxies;
    if (options?.captureTransportBodyLength) this.#captureTransportBodyLength();
  }

  #captureTransportBodyLength(): void {
    if (this.#transportBodyLengthResolved) return;
    this.#transportBodyLengthResolved = true;
    const request = this.request;
    if (!this.#server || request.method === "GET" || request.method === "HEAD") return;
    const headers = request.headers;
    const rawLength = headers.get("content-length");
    if (rawLength === null) return;
    const length = parseContentLength(rawLength);
    if (length === undefined) return;
    if (headers.has("transfer-encoding") || headers.has("content-encoding")) return;
    this.#transportBodyLength = length;
  }

  /**
   * Bun 已按此长度分帧。内存注入没有传输层保证，不能信任调用方声明的长度。
   * 仅在实际读取时解析，未启用 `bodyLimit` 的请求不再承担 header 读取与校验开销。
   */
  get transportBodyLength(): number | undefined {
    if (!this.#transportBodyLengthResolved) this.#captureTransportBodyLength();
    return this.#transportBodyLength;
  }

  get params(): P {
    return ((this.request as BunRequest & { params?: P }).params ?? EMPTY_PARAMS) as P;
  }

  get headers(): Headers {
    return this.request.headers;
  }

  get query(): URLSearchParams {
    return (this.#query ??= parseQuery(this.request.url));
  }

  get cookies(): CookieJar {
    return (this.#cookies ??= new CookieJar(this.request));
  }

  get state(): Map<symbol, unknown> {
    return (this.#state ??= new Map());
  }

  get<T>(key: StateKey<T>): T | undefined {
    return this.#state?.get(key) as T | undefined;
  }

  has(key: StateKey<unknown>): boolean {
    return this.#state?.has(key) ?? false;
  }

  set<T>(key: StateKey<T>, value: T): void {
    this.state.set(key, value);
  }

  delete(key: StateKey<unknown>): boolean {
    return this.#state?.delete(key) ?? false;
  }

  get ip(): string | undefined {
    if (this.#ipResolved) return this.#ip;
    this.#ipResolved = true;
    const direct = this.#remoteAddress ?? this.#server?.requestIP(this.request)?.address;
    this.#ip = resolveClientIp(this.request, direct, this.#trustedProxies);
    return this.#ip;
  }

  get scope(): ScopeContext {
    if (this.#scope) return this.#scope;
    if (!this.#moduleRef) {
      throw new HttpDefinitionError("No module context is available for this request.");
    }
    return (this.#scope = this.#moduleRef.createScope("request"));
  }

  get signal(): AbortSignal {
    if (this.#signal) return this.#signal;
    const abort = (this.#abort ??= new AbortController());
    this.#signal = abort.signal;
    if (this.#aborted) {
      if (!abort.signal.aborted) abort.abort(this.#abortReason);
    } else if (!this.#closed) {
      const incoming = this.request.signal;
      if (incoming?.aborted) {
        this.#aborted = true;
        this.#abortReason = incoming.reason;
        abort.abort(incoming.reason);
      } else {
        this.#attachIncomingAbort();
      }
    }
    return this.#signal;
  }

  /**
   * 被动订阅中止事件：不会主动创建 `AbortController`，仅在必要时复用单一入站信号监听；
   * 返回幂等取消订阅函数，取消最后一个监听且未访问 `ctx.signal` 时立即摘除入站监听。
   */
  onAbort(listener: (reason?: unknown) => void): () => void {
    if (this.#aborted) {
      try {
        listener(this.#abortReason);
      } catch {
        /* 隔离回调异常 */
      }
      return NOOP;
    }
    const incoming = this.request.signal;
    if (incoming?.aborted) {
      this.#aborted = true;
      this.#abortReason = incoming.reason;
      try {
        listener(incoming.reason);
      } catch {
        /* 隔离回调异常 */
      }
      return NOOP;
    }
    if (this.#closed) return NOOP;
    const listeners = (this.#onAbortListeners ??= new Set());
    listeners.add(listener);
    this.#attachIncomingAbort();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && !this.#signal) {
        this.#detachAbortListener();
      }
    };
  }

  abort(reason?: unknown): void {
    this.#detachAbortListener();
    if (!this.#aborted) {
      this.#aborted = true;
      this.#abortReason = reason;
    }
    if (this.#abort && !this.#abort.signal.aborted) {
      this.#abort.abort(this.#abortReason);
    }
    this.#notifyAbortListeners(this.#abortReason);
  }

  json(value: unknown, init?: ResponseInit): Response {
    return json(value, init);
  }

  text(value: string, init?: ResponseInit): Response {
    return text(value, init);
  }

  html(value: string, init?: ResponseInit): Response {
    return html(value, init);
  }

  redirect(url: string, status = 302): Response {
    return redirect(url, status);
  }

  noContent(init?: ResponseInit): Response {
    return noContent(init);
  }

  /** 内部使用：只有实际创建或读取过 CookieJar 时才合并 Set-Cookie。 */
  applyCookies(response: Response): Response {
    return this.#cookies ? this.#cookies.apply(response) : response;
  }

  /** 内部使用：SSE/长连接接管作用域释放。 */
  deferDispose(): void {
    this.#deferred = true;
  }

  get deferred(): boolean {
    return this.#deferred;
  }

  /** 内部使用：清理 abort 监听并释放懒创建的请求作用域；幂等；未创建作用域时不产生 Promise。 */
  dispose(): Promise<void> | undefined {
    if (this.#closed) return;
    this.#closed = true;
    this.#detachAbortListener();
    this.#onAbortListeners?.clear();
    const scope = this.#scope;
    this.#scope = undefined;
    if (scope) return scope.dispose();
  }

  #attachIncomingAbort(): void {
    if (this.#abortListener || this.#aborted || this.#closed) return;
    const incoming = this.request.signal;
    if (!incoming || incoming.aborted) return;
    const onAbort = (): void => {
      this.#abortListener = undefined;
      if (this.#aborted) return;
      this.#aborted = true;
      this.#abortReason = incoming.reason;
      if (this.#abort && !this.#abort.signal.aborted) {
        this.#abort.abort(incoming.reason);
      }
      this.#notifyAbortListeners(incoming.reason);
    };
    this.#abortListener = onAbort;
    incoming.addEventListener("abort", onAbort, { once: true });
  }

  #notifyAbortListeners(reason: unknown): void {
    const listeners = this.#onAbortListeners;
    if (!listeners || listeners.size === 0) return;
    const snapshot = [...listeners];
    listeners.clear();
    for (const listener of snapshot) {
      try {
        listener(reason);
      } catch {
        // 隔离单个监听回调异常，保证其它清理钩子继续执行。
      }
    }
  }

  #detachAbortListener(): void {
    const listener = this.#abortListener;
    if (!listener) return;
    this.#abortListener = undefined;
    this.request.signal?.removeEventListener("abort", listener);
  }
}

/**
 * 处理器视图：将校验后的输入源提升为顶层字段，未声明的输入源与辅助方法委托给原型与原始上下文。
 * 采用轻量类替代对象字面量，避免每请求创建多份闭包，并保证未声明 `query` Schema 时不会提前解析查询字符串。
 */
export class HandlerInput implements HttpContext {
  readonly #ctx: RequestContext;
  readonly #params: unknown;
  readonly #query: unknown;
  readonly #headers: unknown;
  readonly req: BunRequest;
  readonly request: BunRequest;
  readonly method: HttpMethod;
  readonly path: string;
  readonly route: RouteInfo;

  constructor(ctx: RequestContext, input: RouteInput) {
    this.#ctx = ctx;
    this.req = ctx.req;
    this.request = ctx.request;
    this.method = ctx.method;
    this.path = ctx.path;
    this.route = ctx.route;
    this.#params = "params" in input ? input.params : UNSET;
    this.#query = "query" in input ? input.query : UNSET;
    this.#headers = "headers" in input ? input.headers : UNSET;
    // 仅当实际声明了 body Schema 时写入自有属性 `body`，保持未声明时 `"body" in input === false`。
    if ("body" in input) {
      (this as { body?: unknown }).body = input.body;
    }
  }

  get params(): Readonly<Record<string, string>> {
    return (this.#params === UNSET ? this.#ctx.params : this.#params) as Readonly<
      Record<string, string>
    >;
  }

  get query(): URLSearchParams {
    return (this.#query === UNSET ? this.#ctx.query : this.#query) as URLSearchParams;
  }

  get headers(): Headers {
    return (this.#headers === UNSET ? this.#ctx.headers : this.#headers) as Headers;
  }

  get state(): Map<symbol, unknown> {
    return this.#ctx.state;
  }

  get<T>(key: StateKey<T>): T | undefined {
    return this.#ctx.get(key);
  }

  has(key: StateKey<unknown>): boolean {
    return this.#ctx.has(key);
  }

  set<T>(key: StateKey<T>, value: T): void {
    this.#ctx.set(key, value);
  }

  delete(key: StateKey<unknown>): boolean {
    return this.#ctx.delete(key);
  }

  get cookies(): CookieJar {
    return this.#ctx.cookies;
  }

  get ip(): string | undefined {
    return this.#ctx.ip;
  }

  get scope(): ScopeContext {
    return this.#ctx.scope;
  }

  get signal(): AbortSignal {
    return this.#ctx.signal;
  }

  onAbort(listener: (reason?: unknown) => void): () => void {
    return this.#ctx.onAbort(listener);
  }

  abort(reason?: unknown): void {
    this.#ctx.abort(reason);
  }

  json(value: unknown, init?: ResponseInit): Response {
    return json(value, init);
  }

  text(value: string, init?: ResponseInit): Response {
    return text(value, init);
  }

  html(value: string, init?: ResponseInit): Response {
    return html(value, init);
  }

  redirect(url: string, status = 302): Response {
    return redirect(url, status);
  }

  noContent(init?: ResponseInit): Response {
    return noContent(init);
  }
}

/**
 * 创建处理器视图：只在声明了输入 Schema 时调用，未声明 Schema 的快速路径直接复用 `RequestContext`。
 */
export function createHandlerInput(ctx: RequestContext, input: RouteInput): HttpContext {
  return new HandlerInput(ctx, input);
}
