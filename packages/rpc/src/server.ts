import {
  packageLogger,
  type EventBus,
  type Logger,
  type ModuleRef,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type ScopeContext,
} from "@sunxjs/core";
import { createRpcClient, type RpcClient, type RpcClientOptions } from "./client.ts";
import { defaultJsonRpcCodec, type RpcCodec } from "./codec.ts";
import {
  readLimitedBytes,
  type RpcCallContext,
  type RpcInterceptor,
  type RpcObservation,
  type RpcObserver,
  type RpcProcedureMeta,
} from "./contracts.ts";
import {
  normalizeRpcError,
  RPC_CODES,
  RpcClosedError,
  RpcConfigurationError,
  RpcError,
  RpcMethodNotAllowedError,
  RpcPayloadTooLargeError,
  RpcProcedureNotFoundError,
  serializeRpcErrorEnvelope,
} from "./errors.ts";
import { RPC_EVENTS, type RpcEventPayloadMap } from "./events.ts";
import {
  flattenRpcRouter,
  type CompiledRpcProcedure,
  type RpcProcedureDefinition,
  type RpcRouter,
  type RpcRouterRecord,
} from "./procedure.ts";
import { validateRpcValue } from "./schema.ts";
import {
  bindAbort,
  composeInterceptors,
  createBackpressuredReadableStream,
  createRpcCallContext,
  drainActiveWork,
  emitRpcEvent,
  notifyRpcObservers,
  trackActive,
  extractPathname,
  extractQueryParam,
  normalizePrefixCore,
} from "./shared.ts";

const DEFAULT_PREFIX = "/rpc";
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const EMPTY_SCOPE_ERROR =
  "No @sunxjs/core ModuleRef is attached to this standalone RpcServer; use RpcModule.forRoot() or pass moduleRef to access ctx.scope.";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type RpcServerState = "ready" | "draining" | "closed";

/** `createRpcServer()` / `RpcModule.forRoot()` 服务端配置选项。 */
export interface RpcServerOptions<TRouter extends RpcRouter<any> = RpcRouter<any>> {
  /** 已定义的根路由树。 */
  readonly router: TRouter;
  /** HTTP 挂载前缀，默认 `"/rpc"`。 */
  readonly prefix?: string;
  /** 是否允许 `@sunxjs/http` 自动挂载 `RpcMiddleware`（默认 `true`）。 */
  readonly autoMount?: boolean;
  /** 负载编解码器，默认 `JsonRpcCodec`。 */
  readonly codec?: RpcCodec;
  /** 单次请求体最大字节上限，默认 `1_048_576`（1 MiB）。 */
  readonly maxBodyBytes?: number;
  /** Unary 调用默认超时时间（毫秒）；`0` 或省略表示不设额外超时。 */
  readonly timeoutMs?: number;
  /** 是否向外暴露未识别的内部异常消息（生产默认 `false`，仅开发环境建议开启）。 */
  readonly exposeInternalErrors?: boolean;
  /** 全局拦截器链（由外向内包裹所有过程调用）。 */
  readonly interceptors?: readonly RpcInterceptor[];
  /** 可选单观测器。 */
  readonly observer?: RpcObserver;
  /** 可选多观测器列表（与 `observer` 合并执行，彼此异常隔离）。 */
  readonly observers?: readonly RpcObserver[];
  /** 可选 `@sunxjs/core` Logger（由 `RpcModule` 自动注入）。 */
  readonly logger?: Logger;
  /** 可选 `@sunxjs/core` EventBus（由 `RpcModule` 自动注入；支持通用 `EventBus` 或窄化 `EventBus<RpcEventPayloadMap>`）。 */
  readonly events?: EventBus<RpcEventPayloadMap> | EventBus;
  /** 可选 `@sunxjs/core` ModuleRef，用于按需创建每请求 `ScopeContext`。 */
  readonly moduleRef?: ModuleRef;
  /** 优雅停机等待在途调用与活跃流收敛的上限（毫秒），默认 `10_000`。 */
  readonly shutdownTimeoutMs?: number;
}

/** 供 `@sunxjs/http` 鸭子类型兼容的中间件接口（零硬依赖 `@sunxjs/http`）。 */
export interface RpcHttpContextLike {
  readonly req: Request;
  readonly request?: Request;
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly signal?: AbortSignal;
  readonly scope?: ScopeContext;
}

export interface RpcHttpMiddleware {
  readonly pathPrefix?: string;
  handle(ctx: RpcHttpContextLike, next: () => Promise<Response>): Promise<Response>;
}

/** 服务端内直调 `server.call()` 的可选参数。 */
export interface RpcDirectCallOptions {
  readonly headers?: Bun.HeadersInit;
  readonly signal?: AbortSignal;
}

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;
type JoinProcedurePath<Prefix extends string, Key extends string> = Prefix extends ""
  ? Key
  : `${Prefix}.${Key}`;

type FlattenUnaryEntries<TRoutes extends RpcRouterRecord, Prefix extends string = ""> = {
  [K in keyof TRoutes & string]: TRoutes[K] extends RpcRouter<infer TSub>
    ? FlattenUnaryEntries<TSub, JoinProcedurePath<Prefix, K>>
    : TRoutes[K] extends RpcProcedureDefinition<"query" | "mutation", infer TIn, infer TOut>
      ? { readonly [P in JoinProcedurePath<Prefix, K>]: readonly [TIn, TOut] }
      : never;
}[keyof TRoutes & string];

type IsGenericRouter<TRouter extends RpcRouter<any>> =
  TRouter extends RpcRouter<infer TRoutes> ? (string extends keyof TRoutes ? true : false) : true;

type UnaryProcedureMap<TRouter extends RpcRouter<any>> =
  TRouter extends RpcRouter<infer TRoutes>
    ? [FlattenUnaryEntries<TRoutes>] extends [never]
      ? {}
      : UnionToIntersection<FlattenUnaryEntries<TRoutes>>
    : {};

type DirectCallArgs<TIn> = [TIn] extends [void]
  ? [input?: undefined, options?: RpcDirectCallOptions]
  : undefined extends TIn
    ? [input?: TIn, options?: RpcDirectCallOptions]
    : [input: TIn, options?: RpcDirectCallOptions];

function normalizePrefix(prefix: string | undefined): string {
  const raw = (prefix ?? DEFAULT_PREFIX).trim();
  const cleaned = normalizePrefixCore(raw);
  if (cleaned.includes("..") || cleaned.includes("?") || cleaned.includes("#")) {
    throw new RpcConfigurationError(`Invalid RPC prefix "${raw}".`);
  }
  return cleaned;
}

function formatSseFrame(event: string, data: string): Uint8Array {
  const lines = data.split(/\r?\n/);
  let payload = `event: ${event}\n`;
  for (const line of lines) {
    payload += `data: ${line}\n`;
  }
  payload += "\n";
  return textEncoder.encode(payload);
}

/** 隔离旁路日志错误，避免 Logger 故障污染 RPC 调用结果。 */
function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    // 旁路隔离
  }
}

const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
const rpcTelemetryAttachers = new WeakMap<RpcServer<any>, (observer: RpcObserver) => void>();

/**
 * `@sunxjs/rpc` 核心服务端：
 * - 支持独立 `server.fetch(request)`、挂载 `@sunxjs/http` `server.middleware()` 与进程内直调 `server.call()`；
 * - 实现 `@sunxjs/core` `OnApplicationShutdown` / `OnModuleDestroy` / `Symbol.asyncDispose`，停机时自动排空活跃调用与流。
 */
export class RpcServer<TRouter extends RpcRouter<any> = RpcRouter<any>>
  implements OnApplicationShutdown, OnModuleDestroy
{
  readonly prefix: string;
  readonly autoMount: boolean;
  readonly codec: RpcCodec;
  readonly #table: Map<string, CompiledRpcProcedure>;
  readonly #chains = new Map<string, readonly RpcInterceptor[]>();
  readonly #maxBodyBytes: number;
  readonly #timeoutMs: number;
  readonly #exposeInternalErrors: boolean;
  readonly #interceptors: readonly RpcInterceptor[];
  readonly #observers: RpcObserver[];
  readonly #observerSources = new Set<unknown>();
  readonly #logger: Logger | undefined;
  readonly #events: EventBus<RpcEventPayloadMap> | undefined;
  readonly #moduleRef: ModuleRef | undefined;
  readonly #shutdownTimeoutMs: number;

  #state: RpcServerState = "ready";
  readonly #activeControllers = new Set<AbortController>();
  readonly #activeWork = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;

  constructor(options: RpcServerOptions<TRouter>) {
    if (!options || typeof options !== "object") {
      throw new RpcConfigurationError("RpcServer options must be an object.");
    }
    if (options.autoMount !== undefined && typeof options.autoMount !== "boolean") {
      throw new RpcConfigurationError("RpcServer autoMount must be a boolean.");
    }
    this.#table = flattenRpcRouter(options.router);
    this.prefix = normalizePrefix(options.prefix);
    this.autoMount = options.autoMount ?? true;
    this.codec = options.codec ?? defaultJsonRpcCodec;
    if (
      typeof this.codec.name !== "string" ||
      typeof this.codec.contentType !== "string" ||
      typeof this.codec.encode !== "function" ||
      typeof this.codec.decode !== "function"
    ) {
      throw new RpcConfigurationError(
        "RpcServer codec must implement name, contentType, encode(), and decode().",
      );
    }

    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
      throw new RpcConfigurationError("RpcServer maxBodyBytes must be a positive integer.");
    }
    this.#maxBodyBytes = maxBodyBytes;

    const timeoutMs = options.timeoutMs ?? 0;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RpcConfigurationError("RpcServer timeoutMs must be a non-negative finite number.");
    }
    this.#timeoutMs = timeoutMs;
    this.#exposeInternalErrors = options.exposeInternalErrors === true;

    const interceptors = options.interceptors ?? [];
    for (const fn of interceptors) {
      if (typeof fn !== "function") {
        throw new RpcConfigurationError("RpcServer interceptors must be functions.");
      }
    }
    this.#interceptors = Object.freeze([...interceptors]);
    for (const [procPath, compiled] of this.#table) {
      this.#chains.set(
        procPath,
        this.#interceptors.length === 0
          ? compiled.definition.interceptors
          : compiled.definition.interceptors.length === 0
            ? this.#interceptors
            : Object.freeze([...this.#interceptors, ...compiled.definition.interceptors]),
      );
    }

    const observers: RpcObserver[] = [];
    if (options.observer) observers.push(options.observer);
    if (options.observers) observers.push(...options.observers);
    for (const obs of observers) {
      const source = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      if (source !== undefined) this.#observerSources.add(source);
    }
    this.#observers = observers;
    rpcTelemetryAttachers.set(this, (observer: RpcObserver) => {
      if (!observer || typeof observer !== "object" || typeof observer.onCall !== "function") {
        throw new RpcConfigurationError("RPC telemetry observer must implement onCall().");
      }
      const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      if (source !== undefined) {
        if (this.#observerSources.has(source)) return;
        this.#observerSources.add(source);
      } else if (this.#observers.includes(observer)) {
        return;
      }
      this.#observers.push(observer);
    });

    this.#logger = options.logger ? packageLogger(options.logger, "rpc") : undefined;
    this.#events = options.events as EventBus<RpcEventPayloadMap> | undefined;
    this.#moduleRef = options.moduleRef;

    const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    if (
      typeof shutdownTimeoutMs !== "number" ||
      !Number.isFinite(shutdownTimeoutMs) ||
      shutdownTimeoutMs < 0
    ) {
      throw new RpcConfigurationError(
        "RpcServer shutdownTimeoutMs must be a non-negative finite number.",
      );
    }
    this.#shutdownTimeoutMs = shutdownTimeoutMs;
  }

  /** 当前服务端生命周期状态。 */
  get state(): RpcServerState {
    return this.#state;
  }

  /** 已注册的所有展平过程路径（只读数组，适合诊断与清单展示）。 */
  get procedures(): readonly string[] {
    return Object.freeze([...this.#table.keys()]);
  }

  /** 匹配路径并解析过程名；若不属于当前 `prefix` 则返回 `undefined`（交还给下游中间件/路由）。 */
  matchProcedurePath(pathname: string): string | undefined {
    if (this.prefix.length === 0) {
      const trimmed = pathname.startsWith("/") ? pathname.slice(1) : pathname;
      return trimmed.length > 0 && !trimmed.includes("/") ? trimmed : undefined;
    }
    if (!pathname.startsWith(`${this.prefix}/`)) return undefined;
    const rest = pathname.slice(this.prefix.length + 1);
    if (rest.length === 0 || rest.includes("/")) return undefined;
    return rest;
  }

  /** 返回可直接挂载到 `@sunxjs/http`（`app.use()` 或 `HttpModule.forRoot({ middleware })`）的中间件。 */
  middleware(): RpcHttpMiddleware {
    const handle = (
      httpCtx: RpcHttpContextLike,
      next: () => Promise<Response>,
    ): Promise<Response> => {
      const procName = this.matchProcedurePath(httpCtx.path);
      if (procName === undefined) {
        return next();
      }
      return this.#handleHttpRequest(
        httpCtx.request ?? httpCtx.req,
        procName,
        () => httpCtx.signal,
        () => httpCtx.scope,
        httpCtx,
      );
    };
    return this.prefix.length > 0 ? { pathPrefix: this.prefix, handle } : { handle };
  }

  /** 标准 Web Fetch 处理器（可直接传给 `Bun.serve({ fetch })` 或用于零端口内存测试）。 */
  readonly fetch = (request: Request): Promise<Response> => {
    const pathname = extractPathname(request.url);
    const procName = this.matchProcedurePath(pathname);
    if (procName === undefined) {
      const err = new RpcProcedureNotFoundError(pathname);
      return Promise.resolve(this.#errorResponse(err, new Headers()));
    }
    return this.#handleHttpRequest(request, procName, () => request.signal, undefined, undefined);
  };

  /**
   * 返回基于当前服务端零端口内存直连的端到端强类型客户端代理（支持 query / mutation / stream）：
   * ```ts
   * const caller = server.caller();
   * const user = await caller.users.get.query({ id: "42" });
   * ```
   */
  caller(options: Omit<RpcClientOptions, "baseUrl" | "fetch"> = {}): RpcClient<TRouter> {
    return createRpcClient<TRouter>({
      codec: this.codec,
      ...options,
      baseUrl: `http://sunx.local${this.prefix}`,
      fetch: this.fetch,
    });
  }

  /** 在服务端进程内直接调用已注册的 Unary 过程（自动校验过程名、入参与返回值类型，并走完整拦截器与作用域管线）。 */
  call<P extends keyof UnaryProcedureMap<TRouter> & string>(
    procedure: IsGenericRouter<TRouter> extends true ? never : P,
    ...args: UnaryProcedureMap<TRouter>[P] extends readonly [infer TIn, unknown]
      ? DirectCallArgs<TIn>
      : [input?: unknown, options?: RpcDirectCallOptions]
  ): Promise<UnaryProcedureMap<TRouter>[P] extends readonly [unknown, infer TOut] ? TOut : unknown>;
  call<TResult = unknown>(
    procedure: IsGenericRouter<TRouter> extends true ? string : never,
    input?: unknown,
    options?: RpcDirectCallOptions,
  ): Promise<TResult>;
  async call(
    procedure: string,
    input?: unknown,
    options: RpcDirectCallOptions = {},
  ): Promise<unknown> {
    if (this.#state !== "ready") {
      throw new RpcClosedError();
    }
    const compiled = this.#table.get(procedure);
    if (!compiled) {
      throw new RpcProcedureNotFoundError(procedure);
    }
    if (compiled.definition.kind === "stream") {
      throw new RpcConfigurationError(
        `Procedure "${procedure}" is a stream; invoke it over fetch() / client.stream() instead of server.call().`,
      );
    }

    const headers = new Headers(options.headers);
    const syntheticRequest = new Request(`http://sunx.local${this.prefix}/${procedure}`, {
      method: compiled.definition.kind === "query" ? "GET" : "POST",
      headers,
    });
    const controller = new AbortController();
    const cleanupSignal = bindAbort(controller, options.signal, this.#timeoutMs);
    const responseHeaders = new Headers();
    let ownedScope: ScopeContext | undefined;

    const ctx = this.#createCallContext({
      procedure: compiled.path,
      kind: compiled.definition.kind,
      request: syntheticRequest,
      headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta,
      getScope: () => {
        if (!ownedScope) {
          if (!this.#moduleRef) throw new RpcConfigurationError(EMPTY_SCOPE_ERROR);
          ownedScope = this.#moduleRef.createScope("request");
        }
        return ownedScope;
      },
    });

    const work = this.#executeUnary(compiled, input, ctx);
    this.#trackActive(controller, work);
    try {
      return await work;
    } finally {
      cleanupSignal();
      if (ownedScope) {
        await ownedScope.dispose().catch(() => undefined);
      }
    }
  }

  /** 进入排空态：拒绝新请求，中止流信号并等待所有在途调用与流结束（受 `shutdownTimeoutMs` 保护）。 */
  async drain(timeoutMs = this.#shutdownTimeoutMs): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "draining";
    await drainActiveWork({
      activeControllers: this.#activeControllers,
      activeWork: this.#activeWork,
      timeoutMs,
      reason: new RpcClosedError("RPC server is shutting down."),
    });
  }

  /** 幂等关闭 RPC 服务端（排空活跃调用与流）。 */
  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closing = (async () => {
      try {
        await this.drain();
      } finally {
        this.#state = "closed";
      }
    })();
    return this.#closing;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.drain();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  async dispose(): Promise<void> {
    await this.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  // --------------------------------------------------------------------------
  // Internal HTTP / Execution Pipeline
  // --------------------------------------------------------------------------

  async #handleHttpRequest(
    request: Request,
    procedureName: string,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    getExternalScope: (() => ScopeContext | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const responseHeaders = new Headers();

    if (this.#state !== "ready") {
      responseHeaders.set("retry-after", "1");
      return this.#errorResponse(new RpcClosedError(), responseHeaders);
    }

    const compiled = this.#table.get(procedureName);
    if (!compiled) {
      return this.#errorResponse(new RpcProcedureNotFoundError(procedureName), responseHeaders);
    }

    const method = request.method.toUpperCase();
    const kind = compiled.definition.kind;

    if (kind === "mutation" && method !== "POST") {
      responseHeaders.set("allow", "POST");
      return this.#errorResponse(new RpcMethodNotAllowedError(method, ["POST"]), responseHeaders);
    }
    if ((kind === "query" || kind === "stream") && method !== "GET" && method !== "POST") {
      responseHeaders.set("allow", "GET, POST");
      return this.#errorResponse(
        new RpcMethodNotAllowedError(method, ["GET", "POST"]),
        responseHeaders,
      );
    }

    let rawInput: unknown;
    try {
      rawInput = await this.#decodeRequestInput(request, method);
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      return this.#errorResponse(normalized, responseHeaders);
    }

    if (kind === "stream") {
      return this.#handleStreamRequest(
        compiled,
        rawInput,
        request,
        responseHeaders,
        getExternalSignal,
        httpContext,
      );
    }

    const controller = new AbortController();
    const cleanupSignal = bindAbort(
      controller,
      getExternalSignal?.() ?? request.signal,
      this.#timeoutMs,
    );
    let ownedScope: ScopeContext | undefined;

    const ctx = this.#createCallContext({
      procedure: compiled.path,
      kind,
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta,
      httpContext,
      getScope: () => {
        if (this.#moduleRef) {
          if (!ownedScope) ownedScope = this.#moduleRef.createScope("request");
          return ownedScope;
        }
        if (getExternalScope) {
          const ext = getExternalScope();
          if (ext) return ext;
        }
        throw new RpcConfigurationError(EMPTY_SCOPE_ERROR);
      },
    });

    const work = this.#executeUnary(compiled, rawInput, ctx);
    this.#trackActive(controller, work);

    try {
      const result = await work;
      const encoded = this.codec.encode({ result });
      responseHeaders.set("content-type", `${this.codec.contentType}; charset=utf-8`);
      return new Response(encoded as Bun.BodyInit, {
        status: 200,
        headers: responseHeaders,
      });
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      return this.#errorResponse(normalized, responseHeaders);
    } finally {
      cleanupSignal();
      if (ownedScope) {
        await ownedScope.dispose().catch(() => undefined);
      }
    }
  }

  async #handleStreamRequest(
    compiled: CompiledRpcProcedure,
    rawInput: unknown,
    request: Request,
    responseHeaders: Headers,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const controller = new AbortController();
    const cleanupSignal = bindAbort(controller, getExternalSignal?.() ?? request.signal, 0);
    let ownedScope: ScopeContext | undefined;

    const ctx = this.#createCallContext({
      procedure: compiled.path,
      kind: "stream",
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta,
      httpContext,
      getScope: () => {
        if (!ownedScope) {
          if (!this.#moduleRef) throw new RpcConfigurationError(EMPTY_SCOPE_ERROR);
          ownedScope = this.#moduleRef.createScope("request");
        }
        return ownedScope;
      },
    });

    const startedAt = performance.now();
    if (this.#events) {
      this.#emitEvent(RPC_EVENTS.StreamStarted, {
        procedure: compiled.path,
        protocol: "sunx-rpc",
        timestamp: Date.now(),
      });
    }

    // 先校验输入并跑完前置拦截器获取到可迭代源；若鉴权或入参失败，直接返回标准 HTTP 4xx/5xx 而非 200 SSE！
    let source: AsyncIterable<unknown> | Iterable<unknown>;
    try {
      const validatedInput = compiled.definition.inputSchema
        ? await validateRpcValue(compiled.definition.inputSchema, rawInput, "input")
        : rawInput;

      const chain = this.#chains.get(compiled.path) ?? compiled.definition.interceptors;
      source = await composeInterceptors(chain, ctx, async () => {
        const iterable = await compiled.definition.handler({
          input: validatedInput,
          ctx,
          signal: ctx.signal,
        });
        if (
          iterable === null ||
          typeof iterable !== "object" ||
          (!(Symbol.asyncIterator in iterable) && !(Symbol.iterator in iterable))
        ) {
          throw new RpcError(
            RPC_CODES.Internal,
            `Stream procedure "${compiled.path}" must return an Iterable or AsyncIterable.`,
          );
        }
        return iterable as AsyncIterable<unknown> | Iterable<unknown>;
      });
    } catch (error) {
      cleanupSignal();
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      const durationMs = Math.max(0, performance.now() - startedAt);
      this.#recordFailure("stream", compiled.path, durationMs, normalized, 0);
      return this.#errorResponse(normalized, responseHeaders);
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.#trackActive(controller, donePromise);

    let chunks = 0;
    let settled = false;

    const finalizeStream = async (error?: unknown): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (error) {
        const normalized = normalizeRpcError(error, {
          exposeInternalMessage: this.#exposeInternalErrors,
        });
        this.#recordFailure("stream", compiled.path, durationMs, normalized, chunks);
      } else {
        if (this.#events) {
          this.#emitEvent(RPC_EVENTS.StreamCompleted, {
            procedure: compiled.path,
            protocol: "sunx-rpc",
            chunks,
            durationMs,
            timestamp: Date.now(),
          });
        }
        if (this.#observers.length > 0) {
          this.#notifyObservers({
            procedure: compiled.path,
            kind: "stream",
            protocol: "sunx-rpc",
            outcome: "success",
            durationMs,
            chunks,
          });
        }
        safeLog(() =>
          this.#logger?.debug("RPC stream completed", {
            event: "rpc.stream.completed",
            procedure: compiled.path,
            chunks,
            durationMs,
          }),
        );
      }
      if (ownedScope) {
        await ownedScope.dispose().catch(() => undefined);
      }
      resolveDone();
    };

    const outputSchema = compiled.definition.outputSchema;
    const codec = this.codec;
    const exposeInternal = this.#exposeInternalErrors;

    const body = createBackpressuredReadableStream({
      source,
      signal: ctx.signal,
      transform: async (raw) => {
        const value = outputSchema ? await validateRpcValue(outputSchema, raw, "output") : raw;
        const encoded = codec.encode(value);
        const text = typeof encoded === "string" ? encoded : textDecoder.decode(encoded);
        return formatSseFrame("data", text);
      },
      onChunkEnqueued: () => {
        chunks++;
      },
      onComplete: (streamController) => {
        streamController.enqueue(formatSseFrame("end", "{}"));
      },
      onError: (error, streamController) => {
        const normalized = normalizeRpcError(error, { exposeInternalMessage: exposeInternal });
        try {
          const envelope = JSON.stringify(serializeRpcErrorEnvelope(normalized));
          streamController.enqueue(formatSseFrame("error", envelope));
          streamController.close();
        } catch {
          // 客户端已断开
        }
      },
      onCancelAbort: () => {
        if (!controller.signal.aborted) {
          controller.abort(
            new RpcError(RPC_CODES.Canceled, "Client disconnected from RPC stream."),
          );
        }
      },
      onFinalize: finalizeStream,
      onUnexpectedPumpError: () =>
        finalizeStream(
          new RpcError(RPC_CODES.Internal, "RPC stream pump terminated unexpectedly."),
        ),
    });

    responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
    responseHeaders.set("cache-control", "no-cache, no-transform");
    responseHeaders.set("connection", "keep-alive");
    return new Response(body, {
      status: 200,
      headers: responseHeaders,
    });
  }

  async #executeUnary(
    compiled: CompiledRpcProcedure,
    rawInput: unknown,
    ctx: RpcCallContext,
  ): Promise<unknown> {
    const kind = compiled.definition.kind as "query" | "mutation";
    const startedAt = performance.now();

    if (this.#events) {
      this.#emitEvent(RPC_EVENTS.CallStarted, {
        procedure: compiled.path,
        kind,
        protocol: "sunx-rpc",
        timestamp: Date.now(),
      });
    }

    try {
      const validatedInput = compiled.definition.inputSchema
        ? await validateRpcValue(compiled.definition.inputSchema, rawInput, "input")
        : rawInput;

      const chain = this.#chains.get(compiled.path) ?? compiled.definition.interceptors;
      const rawOutput = await composeInterceptors(chain, ctx, async () => {
        if (ctx.signal.aborted) {
          throw ctx.signal.reason instanceof Error
            ? ctx.signal.reason
            : new RpcError(RPC_CODES.Canceled, "RPC call was canceled.");
        }
        return await compiled.definition.handler({
          input: validatedInput,
          ctx,
          signal: ctx.signal,
        });
      });

      const finalOutput = compiled.definition.outputSchema
        ? await validateRpcValue(compiled.definition.outputSchema, rawOutput, "output")
        : rawOutput;

      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.#events) {
        this.#emitEvent(RPC_EVENTS.CallCompleted, {
          procedure: compiled.path,
          kind,
          protocol: "sunx-rpc",
          durationMs,
          timestamp: Date.now(),
        });
      }
      if (this.#observers.length > 0) {
        this.#notifyObservers({
          procedure: compiled.path,
          kind,
          protocol: "sunx-rpc",
          outcome: "success",
          durationMs,
        });
      }
      safeLog(() =>
        this.#logger?.debug("RPC call completed", {
          event: "rpc.call.completed",
          procedure: compiled.path,
          kind,
          durationMs,
        }),
      );
      return finalOutput;
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      const durationMs = Math.max(0, performance.now() - startedAt);
      this.#recordFailure(kind, compiled.path, durationMs, normalized);
      throw normalized;
    }
  }

  async #decodeRequestInput(request: Request, method: string): Promise<unknown> {
    if (method === "GET") {
      const rawQuery = extractQueryParam(request.url, "input");
      if (rawQuery === null || rawQuery.length === 0) return undefined;
      if (rawQuery.length > this.#maxBodyBytes) {
        throw new RpcPayloadTooLargeError(this.#maxBodyBytes, rawQuery.length);
      }
      return this.codec.decode(rawQuery);
    }

    const bytes = await readLimitedBytes(
      request,
      this.#maxBodyBytes,
      (max, actual) => new RpcPayloadTooLargeError(max, actual),
    );
    if (bytes.byteLength === 0) return undefined;
    return this.codec.decode(bytes);
  }

  #createCallContext(args: {
    readonly procedure: string;
    readonly kind: "query" | "mutation" | "stream";
    readonly request: Request;
    readonly headers: Headers;
    readonly responseHeaders: Headers;
    readonly signal: AbortSignal;
    readonly meta: RpcProcedureMeta;
    readonly httpContext?: unknown;
    readonly getScope: () => ScopeContext;
  }): RpcCallContext {
    return createRpcCallContext({ ...args, protocol: "sunx-rpc" });
  }

  #trackActive(controller: AbortController, work: Promise<unknown>): void {
    trackActive(this.#activeControllers, this.#activeWork, controller, work);
  }

  #recordFailure(
    kind: "query" | "mutation" | "stream",
    procedure: string,
    durationMs: number,
    error: RpcError,
    chunks?: number,
  ): void {
    if (this.#events) {
      if (kind === "stream") {
        this.#emitEvent(RPC_EVENTS.StreamFailed, {
          procedure,
          protocol: "sunx-rpc",
          chunks: chunks ?? 0,
          durationMs,
          rpcCode: error.rpcCode,
          timestamp: Date.now(),
        });
      } else {
        this.#emitEvent(RPC_EVENTS.CallFailed, {
          procedure,
          kind,
          protocol: "sunx-rpc",
          durationMs,
          rpcCode: error.rpcCode,
          timestamp: Date.now(),
        });
      }
    }
    if (this.#observers.length > 0) {
      this.#notifyObservers({
        procedure,
        kind,
        protocol: "sunx-rpc",
        outcome: "error",
        durationMs,
        ...(chunks !== undefined ? { chunks } : {}),
        rpcCode: error.rpcCode,
        error,
      });
    }
    safeLog(() => {
      if (error.httpStatus >= 500) {
        this.#logger?.error(`RPC ${kind} "${procedure}" failed`, error, {
          event: kind === "stream" ? "rpc.stream.failed" : "rpc.call.failed",
          procedure,
          kind,
          rpcCode: error.rpcCode,
          durationMs,
        });
      } else {
        this.#logger?.warn(`RPC ${kind} "${procedure}" rejected`, {
          event: kind === "stream" ? "rpc.stream.failed" : "rpc.call.failed",
          procedure,
          kind,
          rpcCode: error.rpcCode,
          durationMs,
        });
      }
    });
  }

  #emitEvent<K extends keyof RpcEventPayloadMap>(event: K, payload: RpcEventPayloadMap[K]): void {
    emitRpcEvent(this.#events, event, payload);
  }

  #notifyObservers(observation: RpcObservation): void {
    notifyRpcObservers(this.#observers, observation);
  }

  #errorResponse(error: RpcError, headers: Headers): Response {
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(serializeRpcErrorEnvelope(error)), {
      status: error.httpStatus,
      headers,
    });
  }
}

Object.defineProperty(RpcServer.prototype, TELEMETRY_KIND, {
  value: "rpc",
  enumerable: false,
});

Object.defineProperty(RpcServer.prototype, TELEMETRY_ATTACH, {
  value(this: RpcServer<any>, observer: RpcObserver): void {
    rpcTelemetryAttachers.get(this)?.(observer);
  },
  enumerable: false,
});

/** 创建独立的 `RpcServer` 实例（无需 DI 容器即可运行）。 */
export function createRpcServer<TRouter extends RpcRouter<any>>(
  options: RpcServerOptions<TRouter>,
): RpcServer<TRouter> {
  return new RpcServer(options);
}

/** 将 `RpcServer` 包装为 `@sunxjs/http` 中间件的便捷函数。 */
export function rpcMiddleware(server: RpcServer<any>): RpcHttpMiddleware {
  return server.middleware();
}
