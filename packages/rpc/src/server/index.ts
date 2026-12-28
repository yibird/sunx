import {
  packageLogger,
  type EventBus,
  type Logger,
  type ModuleRef,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type ScopeContext,
} from "@sunxjs/core";
import { createRpcClient } from "../client/index.ts";
import type { RpcClient, RpcClientOptions } from "../client/types.ts";
import { defaultJsonRpcCodec, type RpcCodec } from "../codec.ts";
import type { RpcInterceptor, RpcObserver } from "../contracts.ts";
import {
  normalizeRpcError,
  RpcClosedError,
  RpcConfigurationError,
  RpcMethodNotAllowedError,
  RpcProcedureNotFoundError,
} from "../errors.ts";
import type { RpcEventPayloadMap } from "../events.ts";
import { flattenRpcRouter, type CompiledRpcProcedure, type RpcRouter } from "../procedure.ts";
import { bindAbort, drainActiveWork } from "../lifecycle.ts";
import { extractPathname } from "../request.ts";
import { RpcCalls, EMPTY_SCOPE_ERROR } from "./calls.ts";
import type {
  RpcServerState,
  RpcServerOptions,
  RpcHttpContextLike,
  RpcHttpMiddleware,
  RpcDirectCallOptions,
  IsGenericRouter,
  UnaryProcedureMap,
  DirectCallArgs,
} from "./types.ts";
import { normalizePrefix } from "./http.ts";
import { isBoolean, isFunc, isNumber, isString } from "@sunxjs/core/internal";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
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
  readonly #calls: RpcCalls;

  readonly prefix: string;
  readonly autoMount: boolean;
  readonly codec: RpcCodec;
  readonly #table: Map<string, CompiledRpcProcedure>;
  readonly #chains = new Map<string, readonly RpcInterceptor[]>();
  readonly #maxBodyBytes: number;
  readonly #timeout: number;
  readonly #exposeInternalErrors: boolean;
  readonly #interceptors: readonly RpcInterceptor[];
  readonly #observers: RpcObserver[];
  readonly #observerSources = new Set<unknown>();
  readonly #logger: Logger | undefined;
  readonly #events: EventBus<RpcEventPayloadMap> | undefined;
  readonly #moduleRef: ModuleRef | undefined;
  readonly #shutdownTimeout: number;

  #state: RpcServerState = "ready";
  readonly #activeControllers = new Set<AbortController>();
  readonly #activeWork = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;

  constructor(options: RpcServerOptions<TRouter>) {
    if (!options || typeof options !== "object") {
      throw new RpcConfigurationError("RpcServer options must be an object.");
    }
    if (options.autoMount !== undefined && !isBoolean(options.autoMount)) {
      throw new RpcConfigurationError("RpcServer autoMount must be a boolean.");
    }
    this.#table = flattenRpcRouter(options.router);
    if (options.prefix !== undefined && options.path !== undefined) {
      const normalizedPrefix = normalizePrefix(options.prefix);
      const normalizedPath = normalizePrefix(options.path);
      if (normalizedPrefix !== normalizedPath) {
        throw new RpcConfigurationError(
          `RpcServer received conflicting "prefix" ("${options.prefix}") and "path" ("${options.path}") options.`,
        );
      }
      this.prefix = normalizedPrefix;
    } else {
      this.prefix = normalizePrefix(options.prefix ?? options.path);
    }
    this.autoMount = options.autoMount ?? true;
    this.codec = options.codec ?? defaultJsonRpcCodec;
    if (
      !isString(this.codec.name) ||
      !isString(this.codec.contentType) ||
      !isFunc(this.codec.encode) ||
      !isFunc(this.codec.decode)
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

    const timeout = options.timeout ?? 0;
    if (!isNumber(timeout) || !Number.isFinite(timeout) || timeout < 0) {
      throw new RpcConfigurationError("RpcServer timeout must be a non-negative finite number.");
    }
    this.#timeout = timeout;
    this.#exposeInternalErrors = options.exposeInternalErrors === true;

    const interceptors = options.interceptors ?? [];
    for (const fn of interceptors) {
      if (!isFunc(fn)) {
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
      if (!observer || typeof observer !== "object" || !isFunc(observer.onCall)) {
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

    const shutdownTimeout = options.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    if (!isNumber(shutdownTimeout) || !Number.isFinite(shutdownTimeout) || shutdownTimeout < 0) {
      throw new RpcConfigurationError(
        "RpcServer shutdownTimeout must be a non-negative finite number.",
      );
    }
    this.#shutdownTimeout = shutdownTimeout;

    this.#calls = new RpcCalls({
      codec: this.codec,
      chains: this.#chains,
      maxBodyBytes: this.#maxBodyBytes,
      exposeInternalErrors: this.#exposeInternalErrors,
      observers: this.#observers,
      logger: this.#logger,
      events: this.#events,
      moduleRef: this.#moduleRef,
      activeControllers: this.#activeControllers,
      activeWork: this.#activeWork,
    });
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
      return Promise.resolve(this.#calls.errorResponse(err, new Headers()));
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
    const cleanupSignal = bindAbort(controller, options.signal, this.#timeout);
    const responseHeaders = new Headers();
    let ownedScope: ScopeContext | undefined;

    const ctx = this.#calls.createCallContext({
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

    const work = this.#calls.executeUnary(compiled, input, ctx);
    this.#calls.trackActive(controller, work);
    try {
      return await work;
    } finally {
      cleanupSignal();
      if (ownedScope) {
        await ownedScope.dispose().catch(() => undefined);
      }
    }
  }

  /** 进入排空态：拒绝新请求，中止流信号并等待所有在途调用与流结束（受 `shutdownTimeout` 保护）。 */
  async drain(timeout = this.#shutdownTimeout): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "draining";
    await drainActiveWork({
      activeControllers: this.#activeControllers,
      activeWork: this.#activeWork,
      timeout,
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
      return this.#calls.errorResponse(new RpcClosedError(), responseHeaders);
    }

    const compiled = this.#table.get(procedureName);
    if (!compiled) {
      return this.#calls.errorResponse(
        new RpcProcedureNotFoundError(procedureName),
        responseHeaders,
      );
    }

    const method = request.method.toUpperCase();
    const kind = compiled.definition.kind;

    if (kind === "mutation" && method !== "POST") {
      responseHeaders.set("allow", "POST");
      return this.#calls.errorResponse(
        new RpcMethodNotAllowedError(method, ["POST"]),
        responseHeaders,
      );
    }
    if ((kind === "query" || kind === "stream") && method !== "GET" && method !== "POST") {
      responseHeaders.set("allow", "GET, POST");
      return this.#calls.errorResponse(
        new RpcMethodNotAllowedError(method, ["GET", "POST"]),
        responseHeaders,
      );
    }

    let rawInput: unknown;
    try {
      rawInput = await this.#calls.decodeRequestInput(request, method);
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      return this.#calls.errorResponse(normalized, responseHeaders);
    }

    if (kind === "stream") {
      return this.#calls.handleStreamRequest(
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
      this.#timeout,
    );
    let ownedScope: ScopeContext | undefined;

    const ctx = this.#calls.createCallContext({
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

    const work = this.#calls.executeUnary(compiled, rawInput, ctx);
    this.#calls.trackActive(controller, work);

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
      return this.#calls.errorResponse(normalized, responseHeaders);
    } finally {
      cleanupSignal();
      if (ownedScope) {
        await ownedScope.dispose().catch(() => undefined);
      }
    }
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
