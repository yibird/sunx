import {
  packageLogger,
  type EventBus,
  type Logger,
  type ModuleRef,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type ScopeContext,
} from "@sunxjs/core";
import type { RpcInterceptor, RpcObserver } from "../../contracts.ts";
import {
  normalizeRpcError,
  RpcClosedError,
  RpcConfigurationError,
  RpcError,
  RpcProcedureNotFoundError,
  RpcUnsupportedProtocolError,
} from "../../errors.ts";
import { RPC_CODES } from "../../status.ts";
import type { RpcEventPayloadMap } from "../../events.ts";
import type { RpcHttpContextLike, RpcHttpMiddleware } from "../../server/types.ts";
import { bindAbort, drainActiveWork } from "../../lifecycle.ts";
import { extractPathname, normalizePrefixCore } from "../../request.ts";
import {
  detectConnectProtocol,
  encodeConnectErrorJson,
  isNativeGrpcContentType,
} from "../protocol.ts";
import { ConnectCalls } from "./calls.ts";
import {
  asyncIterableToReadableStream,
  capitalizeMethod,
  decodeConnectInput,
  nativeGrpcRejectedResponse,
  protocolErrorResponse,
  requestBodyToAsyncIterable,
} from "./framing.ts";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  defineConnectService,
  type CompiledConnectMethod,
  type ConnectRouterLike,
  type ConnectServerOptions,
  type ConnectUniversalHandlerLike,
} from "./types.ts";

/**
 * Connect & gRPC-Web 协议服务端：
 * - 零第三方运行时依赖即可完整运行 Connect Unary/Streaming 与 gRPC-Web（二进制 & Base64 文本）；
 * - 若同时传入 `routes`（配合 `@connectrpc/connect`），可直接托管 `.proto` 生成服务；
 * - 遇到原生 `application/grpc` 自动返回 `415 Unsupported Media Type` 并说明原因。
 */
export class ConnectServer implements OnApplicationShutdown, OnModuleDestroy {
  readonly #calls: ConnectCalls;

  readonly prefix: string;
  readonly autoMount: boolean;
  readonly #nativeMethods = new Map<string, CompiledConnectMethod>();
  readonly #routesFactory: ((router: ConnectRouterLike) => void) | undefined;
  readonly #createConnectRouter: (() => ConnectRouterLike) | undefined;
  #externalHandlers: Map<string, ConnectUniversalHandlerLike> | undefined;
  #externalInitPromise: Promise<Map<string, ConnectUniversalHandlerLike>> | undefined;

  readonly #maxBodyBytes: number;
  readonly #timeoutMs: number;
  readonly #exposeInternalErrors: boolean;
  readonly #interceptors: readonly RpcInterceptor[];
  readonly #observers: readonly RpcObserver[];
  readonly #logger: Logger | undefined;
  readonly #events: EventBus<RpcEventPayloadMap> | undefined;
  readonly #moduleRef: ModuleRef | undefined;
  readonly #shutdownTimeoutMs: number;

  #state: "ready" | "draining" | "closed" = "ready";
  readonly #activeControllers = new Set<AbortController>();
  readonly #activeWork = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;

  constructor(options: ConnectServerOptions) {
    if (!options || typeof options !== "object") {
      throw new RpcConfigurationError("ConnectServer options must be an object.");
    }
    if (
      (!options.services || options.services.length === 0) &&
      typeof options.routes !== "function"
    ) {
      throw new RpcConfigurationError(
        "ConnectServer requires at least one service in `services` or a `routes` callback.",
      );
    }
    if (options.autoMount !== undefined && typeof options.autoMount !== "boolean") {
      throw new RpcConfigurationError("ConnectServer autoMount must be a boolean.");
    }
    this.prefix = normalizePrefixCore(options.prefix ?? "");
    this.autoMount = options.autoMount ?? true;
    this.#routesFactory = options.routes;
    this.#createConnectRouter = options.createConnectRouter;

    this.#interceptors = Object.freeze([...(options.interceptors ?? [])]);

    for (const rawService of options.services ?? []) {
      const service = defineConnectService(rawService);
      for (const [methodName, def] of Object.entries(service.methods)) {
        const canonicalMethod = capitalizeMethod(methodName);
        const procedure = `${service.typeName}/${canonicalMethod}`;
        const fullPath = `${this.prefix}/${procedure}`;
        if (this.#nativeMethods.has(fullPath)) {
          throw new RpcConfigurationError(`Duplicate Connect RPC method "${procedure}".`);
        }
        const defInterceptors = def.interceptors ?? [];
        const chain =
          this.#interceptors.length === 0
            ? defInterceptors
            : defInterceptors.length === 0
              ? this.#interceptors
              : Object.freeze([...this.#interceptors, ...defInterceptors]);
        const compiled: CompiledConnectMethod = Object.freeze({
          fullPath,
          procedure,
          definition: def,
          chain,
        });
        this.#nativeMethods.set(fullPath, compiled);
        // 同时兼容原大小写方法名（如 `getUser` 与 `GetUser`）
        const rawPath = `${this.prefix}/${service.typeName}/${methodName}`;
        if (!this.#nativeMethods.has(rawPath)) {
          this.#nativeMethods.set(rawPath, compiled);
        }
      }
    }

    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
      throw new RpcConfigurationError("ConnectServer maxBodyBytes must be a positive integer.");
    }
    this.#maxBodyBytes = maxBodyBytes;
    this.#timeoutMs = options.timeoutMs ?? 0;
    this.#exposeInternalErrors = options.exposeInternalErrors === true;

    const observers: RpcObserver[] = [];
    if (options.observer) observers.push(options.observer);
    if (options.observers) observers.push(...options.observers);
    this.#observers = Object.freeze(observers);

    this.#logger = options.logger ? packageLogger(options.logger, "rpc") : undefined;
    this.#events = options.events as EventBus<RpcEventPayloadMap> | undefined;
    this.#moduleRef = options.moduleRef;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

    this.#calls = new ConnectCalls({
      timeoutMs: this.#timeoutMs,
      exposeInternalErrors: this.#exposeInternalErrors,
      observers: this.#observers,
      logger: this.#logger,
      events: this.#events,
      moduleRef: this.#moduleRef,
      activeControllers: this.#activeControllers,
      activeWork: this.#activeWork,
    });
  }

  get state(): "ready" | "draining" | "closed" {
    return this.#state;
  }

  /** 已注册的零依赖 Connect 方法列表（去重后）。 */
  get methods(): readonly string[] {
    const unique = new Set<string>();
    for (const item of this.#nativeMethods.values()) unique.add(item.procedure);
    return Object.freeze([...unique]);
  }

  /** 返回可直接挂载到 `@sunxjs/http` 的 `HttpMiddleware`（非 Connect 路径自动交还 `next()`）。 */
  middleware(): RpcHttpMiddleware {
    const handle = async (
      httpCtx: RpcHttpContextLike,
      next: () => Promise<Response>,
    ): Promise<Response> => {
      const pathname = httpCtx.path;
      if (this.prefix.length > 0 && !pathname.startsWith(`${this.prefix}/`)) {
        return next();
      }
      const request = httpCtx.request ?? httpCtx.req;
      const handled = await this.#tryHandle(
        request,
        pathname,
        () => httpCtx.signal,
        () => httpCtx.scope,
        httpCtx,
      );
      if (handled !== undefined) return handled;
      return next();
    };
    return this.prefix.length > 0 ? { pathPrefix: this.prefix, handle } : { handle };
  }

  /** 标准 Web Fetch 处理器，可直接用于 `Bun.serve` 或零端口单测。 */
  readonly fetch = async (request: Request): Promise<Response> => {
    const pathname = extractPathname(request.url);
    const handled = await this.#tryHandle(
      request,
      pathname,
      () => request.signal,
      undefined,
      undefined,
    );
    if (handled !== undefined) return handled;
    const err = new RpcProcedureNotFoundError(pathname);
    return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  };

  async drain(timeoutMs = this.#shutdownTimeoutMs): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "draining";
    await drainActiveWork({
      activeControllers: this.#activeControllers,
      activeWork: this.#activeWork,
      timeoutMs,
      reason: new RpcClosedError("Connect RPC server is shutting down."),
    });
  }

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
  // Internal Dispatch
  // --------------------------------------------------------------------------

  async #tryHandle(
    request: Request,
    pathname: string,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    getExternalScope: (() => ScopeContext | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response | undefined> {
    const contentType = request.headers.get("content-type");

    // 1. 优先检查零依赖内置服务表
    const native = this.#nativeMethods.get(pathname);
    if (native) {
      if (isNativeGrpcContentType(contentType)) {
        return nativeGrpcRejectedResponse(contentType ?? "application/grpc");
      }
      return this.#handleNativeMethod(
        native,
        request,
        getExternalSignal,
        getExternalScope,
        httpContext,
      );
    }

    // 2. 若配置了外部 `@connectrpc/connect` 路由，按路径匹配外部 UniversalHandler
    if (this.#routesFactory) {
      const handlers = await this.#ensureExternalHandlers();
      const relativePath =
        this.prefix.length > 0 && pathname.startsWith(`${this.prefix}/`)
          ? pathname.slice(this.prefix.length)
          : this.prefix.length === 0
            ? pathname
            : undefined;
      const extHandler = relativePath !== undefined ? handlers.get(relativePath) : undefined;
      if (extHandler) {
        if (isNativeGrpcContentType(contentType)) {
          return nativeGrpcRejectedResponse(contentType ?? "application/grpc");
        }
        return this.#invokeExternalHandler(extHandler, request, relativePath!, getExternalSignal);
      }
    }

    // 3. 兜底：若路径符合当前 prefix 且请求头明确声明原生 `application/grpc`，同样给出 415 清晰提示
    if (
      isNativeGrpcContentType(contentType) &&
      (this.prefix.length === 0 || pathname.startsWith(`${this.prefix}/`))
    ) {
      return nativeGrpcRejectedResponse(contentType ?? "application/grpc");
    }

    return undefined;
  }

  async #ensureExternalHandlers(): Promise<Map<string, ConnectUniversalHandlerLike>> {
    if (this.#externalHandlers) return this.#externalHandlers;
    if (!this.#externalInitPromise) {
      this.#externalInitPromise = (async () => {
        let factory = this.#createConnectRouter;
        if (!factory) {
          try {
            const mod = (await import("@connectrpc/connect" as string)) as {
              createConnectRouter?: () => ConnectRouterLike;
            };
            factory = mod.createConnectRouter;
          } catch (error) {
            throw new RpcConfigurationError(
              'ConnectServer `routes` requires optional peer dependency "@connectrpc/connect". Install it via `bun add @connectrpc/connect @bufbuild/protobuf` or use zero-dependency `services: [defineConnectService(...)]`.',
              { cause: error },
            );
          }
        }
        if (typeof factory !== "function") {
          throw new RpcConfigurationError(
            'Invalid "@connectrpc/connect" module: missing createConnectRouter().',
          );
        }
        const router = factory();
        this.#routesFactory!(router);
        const map = new Map<string, ConnectUniversalHandlerLike>();
        for (const handler of router.handlers) {
          map.set(handler.requestPath, handler);
        }
        this.#externalHandlers = map;
        return map;
      })();
    }
    return this.#externalInitPromise;
  }

  async #invokeExternalHandler(
    handler: ConnectUniversalHandlerLike,
    request: Request,
    procedurePath: string,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
  ): Promise<Response> {
    if (this.#state !== "ready") {
      const err = new RpcClosedError();
      return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8", "retry-after": "1" },
      });
    }
    const startedAt = performance.now();
    const procedure = procedurePath.startsWith("/") ? procedurePath.slice(1) : procedurePath;
    const protocol = (request.headers.get("content-type") ?? "").toLowerCase().includes("grpc-web")
      ? "grpc-web"
      : "connect";
    const controller = new AbortController();
    const cleanup = bindAbort(controller, getExternalSignal?.() ?? request.signal, this.#timeoutMs);
    const work = handler({
      url: request.url,
      method: request.method,
      header: request.headers,
      body: requestBodyToAsyncIterable(request),
      signal: controller.signal,
    });
    this.#calls.trackActive(controller, work);
    try {
      const res = await work;
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.#observers.length > 0) {
        this.#calls.notifyObservers({
          procedure,
          kind: "mutation",
          protocol,
          outcome: res.status >= 400 ? "error" : "success",
          durationMs,
        });
      }
      return new Response(
        res.body ? asyncIterableToReadableStream(res.body, controller.signal) : null,
        {
          status: res.status,
          headers: res.header,
        },
      );
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.#observers.length > 0) {
        this.#calls.notifyObservers({
          procedure,
          kind: "mutation",
          protocol,
          outcome: "error",
          durationMs,
          rpcCode: normalized.rpcCode,
          error: normalized,
        });
      }
      return new Response(encodeConnectErrorJson(normalized) as Bun.BodyInit, {
        status: normalized.httpStatus,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    } finally {
      cleanup();
    }
  }

  async #handleNativeMethod(
    compiled: CompiledConnectMethod,
    request: Request,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    getExternalScope: (() => ScopeContext | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    if (this.#state !== "ready") {
      const err = new RpcClosedError();
      return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8", "retry-after": "1" },
      });
    }

    const method = request.method.toUpperCase();
    if (method !== "POST") {
      const err = new RpcError(
        RPC_CODES.InvalidArgument,
        `Connect/gRPC-Web requires POST, received ${method}.`,
        {
          httpStatus: 405,
        },
      );
      return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
        status: 405,
        headers: { "content-type": "application/json; charset=utf-8", allow: "POST" },
      });
    }

    const contentType = request.headers.get("content-type");
    const detected = detectConnectProtocol(contentType, compiled.definition.kind);
    if (!detected) {
      const err = new RpcUnsupportedProtocolError(
        contentType ?? "<missing>",
        `Unsupported Content-Type "${contentType ?? ""}" for Connect ${compiled.definition.kind} method "${compiled.procedure}".`,
      );
      return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
        status: 415,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    let decodedInput: unknown;
    try {
      decodedInput = await decodeConnectInput(
        request,
        detected,
        compiled.definition.input,
        this.#maxBodyBytes,
      );
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      return protocolErrorResponse(detected, normalized, new Headers());
    }

    if (compiled.definition.kind === "server_streaming") {
      return this.#calls.executeConnectStream(
        compiled,
        decodedInput,
        detected,
        request,
        getExternalSignal,
        httpContext,
      );
    }

    return this.#calls.executeConnectUnary(
      compiled,
      decodedInput,
      detected,
      request,
      getExternalSignal,
      getExternalScope,
      httpContext,
    );
  }
}

/** 创建独立的 `ConnectServer` 实例（可直接用于 `Bun.serve` 或单测）。 */
export function createConnectServer(options: ConnectServerOptions): ConnectServer {
  return new ConnectServer(options);
}

/** 一步创建挂载到 `@sunxjs/http` 中间件链的 Connect / gRPC-Web 中间件（与 `dunx` 的 `ConnectMiddleware` 体验一致）。 */
export function connectMiddleware(
  optionsOrServer: ConnectServer | ConnectServerOptions,
): RpcHttpMiddleware {
  const server =
    optionsOrServer instanceof ConnectServer ? optionsOrServer : new ConnectServer(optionsOrServer);
  return server.middleware();
}
