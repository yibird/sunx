// @sunxjs/transform-ignore
import type { BunRequest, Server } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import type { RouteContextTemplate } from "../context/request-context.ts";
import type { MiddlewareHandler } from "../middleware/unpooled.ts";
import type { PreparedResponseHeaders } from "../routing/response.ts";
import type { HttpContext, HttpMethod, ReadonlyMetadataMap, RouteInfo } from "../types.ts";
import type { SyncResponseSerializer } from "../validation/index.ts";
import type { GatewaySocketData } from "../ws/index.ts";

/**
 * Configures how `X-Forwarded-For` / proxy headers are trusted when resolving `ctx.ip`.
 * - `false` (default): ignore forwarded headers and use socket `remoteAddress`.
 * - `true`: trust forwarded headers unconditionally.
 * - `number`: trust the rightmost `N` proxy hops.
 * - `readonly string[]`: allowlist of trusted proxy IP addresses / CIDRs.
 * - function: custom predicate receiving `(remoteAddress, request)`.
 */
export type TrustedProxiesOption =
  boolean | number | readonly string[] | ((remoteAddress: string, request: Request) => boolean);

/**
 * Low-level settings forwarded to `Bun.serve()` and request IP resolution.
 */
export interface HttpServerSettings {
  readonly port?: number;
  readonly hostname?: string;
  readonly reusePort?: boolean;
  readonly tls?: Bun.TLSOptions;
  readonly idleTimeout?: number;
  readonly maxRequestBodySize?: number;
  readonly development?: boolean;
  readonly trustedProxies?: TrustedProxiesOption;
}

/**
 * Minimal handle required by `RequestTracker` so active requests can be aborted on shutdown/timeout.
 */
export interface TrackedRequest {
  abort(reason?: unknown): void;
}

/**
 * Intrusive doubly-linked timeout wheel node.
 *
 * Pooled inside `RequestTracker` to avoid allocating timers, closures, and `Map` entries on every
 * timed request. `state` transitions strictly monotonically while active:
 * - `0`: pending in the wheel or precise `setTimeout`.
 * - `1`: cancelled or settled normally (safe to recycle).
 * - `2`: timeout fired; awaiting late handler Promise settlement before recycling.
 */
export interface WheelSlot {
  deadline: number;
  epoch: number;
  gen: number;
  /** 0 = pending, 1 = settled/cancelled, 2 = timedOut */
  state: 0 | 1 | 2;
  onTimeout: (() => void) | undefined;
  host: ((slot: WheelSlot) => void) | undefined;
  ctx: unknown;
  route: unknown;
  resolve: ((res: Response) => void) | undefined;
  onFastOk: ((val: unknown) => void) | undefined;
  onChainOk: ((res: Response) => void) | undefined;
  onDoneOk: ((res: Response) => void) | undefined;
  onErr: ((err: unknown) => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  prev: WheelSlot | undefined;
  next: WheelSlot | undefined;
  free: WheelSlot | undefined;
}

/**
 * Strictly monotonic lifecycle states for `HttpServer`:
 * `idle -> starting -> listening -> draining -> stopped`.
 */
export type HttpServerState = "idle" | "starting" | "listening" | "draining" | "stopped";

/**
 * Request descriptor accepted by `server.fetch()` / `app.inject()` for in-process testing.
 */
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

/**
 * Precompiled per-route runtime descriptor shared by both `Bun.serve()` native routes and
 * the JS Segment Trie fallback dispatcher.
 *
 * Uses an explicit monomorphic class instead of an ad-hoc object literal so JSC assigns a single
 * fixed `Structure` across all routes. Secondary context templates (`injectTpl`, `liveHeadTpl`,
 * `injectHeadTpl`) are allocated lazily only when that dispatch path is actually exercised.
 */
/** Diagnostic snapshot describing a compiled HTTP route and its dispatch tier. */
export interface RouteInspection {
  readonly method: HttpMethod;
  readonly path: string;
  readonly controller: string;
  readonly handler: string;
  readonly sse: boolean;
  readonly tier: "static" | "tier1" | "tier2" | "tier3";
  readonly middlewareCount: number;
  readonly timeout: number;
  readonly hasValidation: boolean;
}

/** Pre-rendered immutable byte snapshot for `static: true` constant GET/HEAD routes. */
export interface StaticRouteEntry {
  readonly body: Uint8Array;
  readonly status: number;
  readonly headers: [string, string][];
}

export class RouteRuntimeRecord {
  readonly info: RouteInfo;
  readonly timeout: number;
  readonly moduleRef: ModuleRef;
  readonly preparedHeaders: PreparedResponseHeaders | undefined;
  readonly status: number | undefined;
  readonly defaultStatus: number;
  readonly syncResponseSerializer: SyncResponseSerializer | undefined;
  /** Compiled Tier 3 middleware + handler chain (`undefined` when `fast` is `true`). */
  readonly chain: MiddlewareHandler | undefined;
  /** Tier 2 invoker (wraps validation + `HandlerInput` creation when a zero-mw route has schemas). */
  readonly invoke: (input: HttpContext) => unknown | Promise<unknown>;
  /** Tier 1 zero-arg invoker (set only when `fast`, no input schema, and handler ignores `ctx`). */
  readonly invokeZero: (() => unknown | Promise<unknown>) | undefined;
  /** Direct controller method reference for zero-wrapper native dispatch. */
  readonly rawHandler: (this: object, input?: unknown) => unknown | Promise<unknown>;
  /** Controller instance bound as `this` for `rawHandler`. */
  readonly controller: object;
  /** True when `rawHandler` never references `this`/`super`/`eval`, enabling direct `rawHandler(...)` call. */
  readonly elideThis: boolean;
  /** True when Tier 2 can call `rawHandler.call(controller, ctx)` directly (no schema/response wrapper). */
  readonly directInvoke: boolean;
  /** True when Tier 1 can call `rawHandler.call(controller)` directly (no response wrapper). */
  readonly directZero: boolean;
  /** Matched route middleware stack (set on non-SSE Tier 3 routes for fused native dispatch). */
  readonly middlewares: readonly import("../types.ts").RegisteredMiddleware[] | undefined;
  /** Compiled Tier 3 terminal handler (used by fused native dispatch when schemas/response hooks exist). */
  readonly terminal: MiddlewareHandler | undefined;
  /** True when Tier 3 fused dispatch can call `rawHandler` directly without an intermediate terminal closure. */
  readonly directTerminal: boolean;
  /** True when `directTerminal` elides `ctx` (`rawHandler.call(controller)`). */
  readonly terminalZeroArg: boolean;
  /** Slow-path normalization for `directTerminal` when handler returns a non-`Response` or thenable. */
  readonly terminalSlow:
    ((ctx: HttpContext, res: unknown) => Response | Promise<Response>) | undefined;
  /** True when the route has no middleware, is not SSE, and needs no async response validation. */
  readonly fast: boolean;
  /** True when a middleware in the chain inspects transport `Content-Length` (e.g. `bodyLimit`). */
  readonly captureBodyLength: boolean;
  /** Prebuilt context template for live TCP traffic on the route's declared HTTP method. */
  readonly liveTpl: RouteContextTemplate;
  staticEntry: StaticRouteEntry | undefined = undefined;
  injectTpl: RouteContextTemplate | undefined = undefined;
  liveHeadTpl: RouteContextTemplate | undefined = undefined;
  injectHeadTpl: RouteContextTemplate | undefined = undefined;

  constructor(
    info: RouteInfo,
    timeout: number,
    moduleRef: ModuleRef,
    preparedHeaders: PreparedResponseHeaders | undefined,
    status: number | undefined,
    defaultStatus: number,
    syncResponseSerializer: SyncResponseSerializer | undefined,
    chain: MiddlewareHandler | undefined,
    invoke: (input: HttpContext) => unknown | Promise<unknown>,
    invokeZero: (() => unknown | Promise<unknown>) | undefined,
    rawHandler: (this: object, input?: unknown) => unknown | Promise<unknown>,
    controller: object,
    elideThis: boolean,
    directInvoke: boolean,
    directZero: boolean,
    middlewares: readonly import("../types.ts").RegisteredMiddleware[] | undefined,
    terminal: MiddlewareHandler | undefined,
    directTerminal: boolean,
    terminalZeroArg: boolean,
    terminalSlow: ((ctx: HttpContext, res: unknown) => Response | Promise<Response>) | undefined,
    fast: boolean,
    captureBodyLength: boolean,
    liveTpl: RouteContextTemplate,
  ) {
    this.info = info;
    this.timeout = timeout;
    this.moduleRef = moduleRef;
    this.preparedHeaders = preparedHeaders;
    this.status = status;
    this.defaultStatus = defaultStatus;
    this.syncResponseSerializer = syncResponseSerializer;
    this.chain = chain;
    this.invoke = invoke;
    this.invokeZero = invokeZero;
    this.rawHandler = rawHandler;
    this.controller = controller;
    this.elideThis = elideThis;
    this.directInvoke = directInvoke;
    this.directZero = directZero;
    this.middlewares = middlewares;
    this.terminal = terminal;
    this.directTerminal = directTerminal;
    this.terminalZeroArg = terminalZeroArg;
    this.terminalSlow = terminalSlow;
    this.fast = fast;
    this.captureBodyLength = captureBodyLength;
    this.liveTpl = liveTpl;
  }
}

export type RouteRuntime = RouteRuntimeRecord;

export type BunRouteHandler = (
  req: BunRequest,
  srv: Server<GatewaySocketData>,
) => Response | undefined | Promise<Response | undefined>;

/**
 * Pooled callback holder for untimed async request settlement (`#settleFast` / `#settleChain`).
 * Avoids allocating `.then()` handler closures and lexical environments per async request.
 */
export interface AsyncSettleSlot {
  ctx: unknown;
  route: RouteRuntime | undefined;
  free: AsyncSettleSlot | undefined;
  readonly onFastOk: (val: unknown) => Response | Promise<Response>;
  readonly onChainOk: (r: Response) => Response | Promise<Response>;
  readonly onErr: (err: unknown) => Response | Promise<Response>;
}

/** Class/instance metadata shape emitted by auto-mounted official HTTP middlewares. */
export interface AutoMiddlewareMeta {
  readonly enabled: boolean;
  readonly order?: number;
}

/** Cross-package protocol symbols shared with `@sunxjs/observability` and `HttpFactory`. */
export const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");
export const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
/** @internal Used by `HttpFactory.create()` to attach app handle & idempotent `close()`. */
export const ATTACH_HTTP_APP = Symbol("sunx.http.attachApp");

export const EMPTY_META: ReadonlyMetadataMap = new Map() as ReadonlyMetadataMap;
