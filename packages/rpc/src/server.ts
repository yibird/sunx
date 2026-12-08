import {
  packageLogger,
  type EventBus,
  type Logger,
  type ModuleRef,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type ScopeContext,
} from "@sunx/core";
import { createRpcClient, type RpcClient, type RpcClientOptions } from "./client.ts";
import { defaultJsonRpcCodec, type RpcCodec } from "./codec.ts";
import {
  readLimitedBytes,
  type RpcCallContext,
  type RpcInterceptor,
  type RpcObservation,
  type RpcObserver,
  type RpcProcedureMeta,
  type RpcStateKey,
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
  RpcTimeoutError,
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

const DEFAULT_PREFIX = "/rpc";
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const EMPTY_SCOPE_ERROR =
  "No @sunx/core ModuleRef is attached to this standalone RpcServer; use RpcModule.forRoot() or pass moduleRef to access ctx.scope.";

const textEncoder = new TextEncoder();

export type RpcServerState = "ready" | "draining" | "closed";

/** `createRpcServer()` / `RpcModule.forRoot()` 服务端配置选项。 */
export interface RpcServerOptions<TRouter extends RpcRouter<any> = RpcRouter<any>> {
  /** 已定义的根路由树。 */
  readonly router: TRouter;
  /** HTTP 挂载前缀，默认 `"/rpc"`。 */
  readonly prefix?: string;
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
  /** 可选 `@sunx/core` Logger（由 `RpcModule` 自动注入）。 */
  readonly logger?: Logger;
  /** 可选 `@sunx/core` EventBus（由 `RpcModule` 自动注入；支持通用 `EventBus` 或窄化 `EventBus<RpcEventPayloadMap>`）。 */
  readonly events?: EventBus<RpcEventPayloadMap> | EventBus;
  /** 可选 `@sunx/core` ModuleRef，用于按需创建每请求 `ScopeContext`。 */
  readonly moduleRef?: ModuleRef;
  /** 优雅停机等待在途调用与活跃流收敛的上限（毫秒），默认 `10_000`。 */
  readonly shutdownTimeoutMs?: number;
}

/** 供 `@sunx/http` 鸭子类型兼容的中间件接口（零硬依赖 `@sunx/http`）。 */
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
  if (raw.length === 0 || raw === "/") return "";
  const leading = raw.startsWith("/") ? raw : `/${raw}`;
  const cleaned = leading.replace(/\/+$/, "");
  if (cleaned.includes("..") || cleaned.includes("?") || cleaned.includes("#")) {
    throw new RpcConfigurationError(`Invalid RPC prefix "${raw}".`);
  }
  return cleaned;
}

function extractPathname(url: string): string {
  const schemeEnd = url.indexOf("://");
  const pathStart = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  const queryIdx = url.indexOf("?", pathStart);
  const hashIdx = url.indexOf("#", pathStart);
  let end = url.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return url.slice(pathStart, end) || "/";
}

function extractQueryParam(url: string, name: string): string | null {
  const queryIdx = url.indexOf("?");
  if (queryIdx === -1) return null;
  const hashIdx = url.indexOf("#", queryIdx);
  const query = hashIdx === -1 ? url.slice(queryIdx + 1) : url.slice(queryIdx + 1, hashIdx);
  return new URLSearchParams(query).get(name);
}

function composeInterceptors<T>(
  interceptors: readonly RpcInterceptor[],
  ctx: RpcCallContext,
  terminal: () => Promise<T>,
): Promise<T> {
  if (interceptors.length === 0) return terminal();
  let index = -1;
  const dispatch = (i: number): Promise<T> => {
    if (i <= index) {
      return Promise.reject(
        new RpcError(RPC_CODES.Internal, "RPC interceptor invoked next() multiple times."),
      );
    }
    index = i;
    const fn = interceptors[i];
    if (!fn) return terminal();
    try {
      return Promise.resolve(fn(ctx, () => dispatch(i + 1)));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return dispatch(0);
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

/**
 * `@sunx/rpc` 核心服务端：
 * - 支持独立 `server.fetch(request)`、挂载 `@sunx/http` `server.middleware()` 与进程内直调 `server.call()`；
 * - 实现 `@sunx/core` `OnApplicationShutdown` / `OnModuleDestroy` / `Symbol.asyncDispose`，停机时自动排空活跃调用与流。
 */
export class RpcServer<TRouter extends RpcRouter<any> = RpcRouter<any>>
  implements OnApplicationShutdown, OnModuleDestroy
{
  readonly prefix: string;
  readonly codec: RpcCodec;
  readonly #table: Map<string, CompiledRpcProcedure>;
  readonly #maxBodyBytes: number;
  readonly #timeoutMs: number;
  readonly #exposeInternalErrors: boolean;
  readonly #interceptors: readonly RpcInterceptor[];
  readonly #observers: readonly RpcObserver[];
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
    this.#table = flattenRpcRouter(options.router);
    this.prefix = normalizePrefix(options.prefix);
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

    const observers: RpcObserver[] = [];
    if (options.observer) observers.push(options.observer);
    if (options.observers) observers.push(...options.observers);
    this.#observers = Object.freeze(observers);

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

  /** 返回可直接挂载到 `@sunx/http`（`app.use()` 或 `HttpModule.forRoot({ middleware })`）的中间件。 */
  middleware(): RpcHttpMiddleware {
    return {
      handle: async (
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
          httpCtx.signal,
          httpCtx.scope,
          httpCtx,
        );
      },
    };
  }

  /** 标准 Web Fetch 处理器（可直接传给 `Bun.serve({ fetch })` 或用于零端口内存测试）。 */
  readonly fetch = (request: Request): Promise<Response> => {
    const pathname = extractPathname(request.url);
    const procName = this.matchProcedurePath(pathname);
    if (procName === undefined) {
      const err = new RpcProcedureNotFoundError(pathname);
      return Promise.resolve(this.#errorResponse(err, new Headers()));
    }
    return this.#handleHttpRequest(request, procName, request.signal, undefined, undefined);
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
    const cleanupSignal = this.#bindAbort(controller, options.signal, this.#timeoutMs);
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
    const closeReason = new RpcClosedError("RPC server is shutting down.");
    for (const ac of this.#activeControllers) {
      if (!ac.signal.aborted) ac.abort(closeReason);
    }
    if (this.#activeWork.size === 0) return;

    const pending = Promise.allSettled([...this.#activeWork]);
    if (timeoutMs <= 0) {
      await pending;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          if (typeof (timer as { unref?: () => void }).unref === "function") {
            (timer as { unref: () => void }).unref();
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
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
    externalSignal: AbortSignal | undefined,
    externalScope: ScopeContext | undefined,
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
        externalSignal,
        httpContext,
      );
    }

    const controller = new AbortController();
    const cleanupSignal = this.#bindAbort(
      controller,
      externalSignal ?? request.signal,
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
        if (externalScope) return externalScope;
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
    externalSignal: AbortSignal | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const controller = new AbortController();
    const cleanupSignal = this.#bindAbort(controller, externalSignal ?? request.signal, 0);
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
    this.#emitEvent(RPC_EVENTS.StreamStarted, {
      procedure: compiled.path,
      protocol: "sunx-rpc",
      timestamp: Date.now(),
    });

    // 先校验输入并跑完前置拦截器获取到可迭代源；若鉴权或入参失败，直接返回标准 HTTP 4xx/5xx 而非 200 SSE！
    let source: AsyncIterable<unknown> | Iterable<unknown>;
    try {
      const validatedInput = compiled.definition.inputSchema
        ? await validateRpcValue(compiled.definition.inputSchema, rawInput, "input")
        : rawInput;

      const chain = [...this.#interceptors, ...compiled.definition.interceptors];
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
    let activeIterator: AsyncIterator<unknown> | Iterator<unknown> | undefined;

    const finalizeStream = async (error?: RpcError): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (error) {
        this.#recordFailure("stream", compiled.path, durationMs, error, chunks);
      } else {
        this.#emitEvent(RPC_EVENTS.StreamCompleted, {
          procedure: compiled.path,
          protocol: "sunx-rpc",
          chunks,
          durationMs,
          timestamp: Date.now(),
        });
        this.#notifyObservers({
          procedure: compiled.path,
          kind: "stream",
          protocol: "sunx-rpc",
          outcome: "success",
          durationMs,
          chunks,
        });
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

    const body = new ReadableStream<Uint8Array>({
      start: async (streamController) => {
        try {
          activeIterator =
            Symbol.asyncIterator in source
              ? (source as AsyncIterable<unknown>)[Symbol.asyncIterator]()
              : (source as Iterable<unknown>)[Symbol.iterator]();

          while (!ctx.signal.aborted) {
            const step = await activeIterator.next();
            if (step.done) break;
            const value = outputSchema
              ? await validateRpcValue(outputSchema, step.value, "output")
              : step.value;
            const encoded = codec.encode(value);
            const text = typeof encoded === "string" ? encoded : new TextDecoder().decode(encoded);
            streamController.enqueue(formatSseFrame("data", text));
            chunks++;
          }

          if (!ctx.signal.aborted) {
            streamController.enqueue(formatSseFrame("end", "{}"));
          }
          try {
            streamController.close();
          } catch {
            // 流已被客户端取消
          }
          await finalizeStream();
        } catch (error) {
          const normalized = normalizeRpcError(error, { exposeInternalMessage: exposeInternal });
          try {
            const envelope = JSON.stringify(serializeRpcErrorEnvelope(normalized));
            streamController.enqueue(formatSseFrame("error", envelope));
            streamController.close();
          } catch {
            // 客户端已断开
          }
          await finalizeStream(normalized);
        }
      },
      cancel: async () => {
        if (!controller.signal.aborted) {
          controller.abort(
            new RpcError(RPC_CODES.Canceled, "Client disconnected from RPC stream."),
          );
        }
        try {
          await activeIterator?.return?.();
        } catch {
          // 忽略迭代器清理异常
        }
        await finalizeStream();
      },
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

    this.#emitEvent(RPC_EVENTS.CallStarted, {
      procedure: compiled.path,
      kind,
      protocol: "sunx-rpc",
      timestamp: Date.now(),
    });

    try {
      const validatedInput = compiled.definition.inputSchema
        ? await validateRpcValue(compiled.definition.inputSchema, rawInput, "input")
        : rawInput;

      const chain = [...this.#interceptors, ...compiled.definition.interceptors];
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
      this.#emitEvent(RPC_EVENTS.CallCompleted, {
        procedure: compiled.path,
        kind,
        protocol: "sunx-rpc",
        durationMs,
        timestamp: Date.now(),
      });
      this.#notifyObservers({
        procedure: compiled.path,
        kind,
        protocol: "sunx-rpc",
        outcome: "success",
        durationMs,
      });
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
    let state: Map<symbol, unknown> | undefined;
    return {
      procedure: args.procedure,
      kind: args.kind,
      protocol: "sunx-rpc",
      request: args.request,
      headers: args.headers,
      responseHeaders: args.responseHeaders,
      signal: args.signal,
      meta: args.meta,
      ...(args.httpContext !== undefined ? { httpContext: args.httpContext } : {}),
      get scope(): ScopeContext {
        return args.getScope();
      },
      get<T>(key: RpcStateKey<T>): T | undefined {
        return state?.get(key) as T | undefined;
      },
      set<T>(key: RpcStateKey<T>, value: T): void {
        if (!state) state = new Map();
        state.set(key, value);
      },
    };
  }

  #bindAbort(
    controller: AbortController,
    externalSignal: AbortSignal | undefined,
    timeoutMs: number,
  ): () => void {
    const cleanups: Array<() => void> = [];
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        const onAbort = () => controller.abort(externalSignal.reason);
        externalSignal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => externalSignal.removeEventListener("abort", onAbort));
      }
    }
    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new RpcTimeoutError(timeoutMs));
        }
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
      cleanups.push(() => clearTimeout(timer));
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }

  #trackActive(controller: AbortController, work: Promise<unknown>): void {
    this.#activeControllers.add(controller);
    this.#activeWork.add(work);
    const cleanup = () => {
      this.#activeControllers.delete(controller);
      this.#activeWork.delete(work);
    };
    work.then(cleanup, cleanup);
  }

  #recordFailure(
    kind: "query" | "mutation" | "stream",
    procedure: string,
    durationMs: number,
    error: RpcError,
    chunks?: number,
  ): void {
    if (kind === "stream") {
      this.#emitEvent(RPC_EVENTS.StreamFailed, {
        procedure,
        protocol: "sunx-rpc",
        chunks: chunks ?? 0,
        durationMs,
        code: error.code,
        rpcCode: error.rpcCode,
        timestamp: Date.now(),
      });
    } else {
      this.#emitEvent(RPC_EVENTS.CallFailed, {
        procedure,
        kind,
        protocol: "sunx-rpc",
        durationMs,
        code: error.code,
        rpcCode: error.rpcCode,
        timestamp: Date.now(),
      });
    }
    this.#notifyObservers({
      procedure,
      kind,
      protocol: "sunx-rpc",
      outcome: "error",
      durationMs,
      ...(chunks !== undefined ? { chunks } : {}),
      errorCode: error.code,
      rpcCode: error.rpcCode,
      error,
    });
    safeLog(() => {
      if (error.httpStatus >= 500) {
        this.#logger?.error(`RPC ${kind} "${procedure}" failed`, error, {
          event: kind === "stream" ? "rpc.stream.failed" : "rpc.call.failed",
          procedure,
          kind,
          code: error.code,
          rpcCode: error.rpcCode,
          durationMs,
        });
      } else {
        this.#logger?.warn(`RPC ${kind} "${procedure}" rejected`, {
          event: kind === "stream" ? "rpc.stream.failed" : "rpc.call.failed",
          procedure,
          kind,
          code: error.code,
          rpcCode: error.rpcCode,
          durationMs,
        });
      }
    });
  }

  #emitEvent<K extends keyof RpcEventPayloadMap>(event: K, payload: RpcEventPayloadMap[K]): void {
    if (!this.#events) return;
    try {
      (this.#events as unknown as EventBus).emit(event, Object.freeze(payload));
    } catch {
      // 旁路事件隔离
    }
  }

  #notifyObservers(observation: RpcObservation): void {
    if (this.#observers.length === 0) return;
    const frozen = Object.freeze(observation);
    for (const observer of this.#observers) {
      try {
        const res = observer.onCall?.(frozen);
        if (res && typeof (res as Promise<unknown>).catch === "function") {
          void (res as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // 旁路观测隔离
      }
    }
  }

  #errorResponse(error: RpcError, headers: Headers): Response {
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(serializeRpcErrorEnvelope(error)), {
      status: error.httpStatus,
      headers,
    });
  }
}

/** 创建独立的 `RpcServer` 实例（无需 DI 容器即可运行）。 */
export function createRpcServer<TRouter extends RpcRouter<any>>(
  options: RpcServerOptions<TRouter>,
): RpcServer<TRouter> {
  return new RpcServer(options);
}

/** 将 `RpcServer` 包装为 `@sunx/http` 中间件的便捷函数。 */
export function rpcMiddleware(server: RpcServer<any>): RpcHttpMiddleware {
  return server.middleware();
}
