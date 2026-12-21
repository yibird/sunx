import {
  packageLogger,
  type EventBus,
  type Logger,
  type ModuleRef,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type ScopeContext,
} from "@sunxjs/core";
import {
  readLimitedBytes,
  type RpcCallContext,
  type RpcInterceptor,
  type RpcObservation,
  type RpcObserver,
  type RpcProcedureMeta,
} from "../contracts.ts";
import {
  normalizeRpcError,
  RPC_CODES,
  RpcClosedError,
  RpcCodecError,
  RpcConfigurationError,
  RpcError,
  RpcPayloadTooLargeError,
  RpcProcedureNotFoundError,
  RpcUnsupportedProtocolError,
} from "../errors.ts";
import { RPC_EVENTS, type RpcEventPayloadMap } from "../events.ts";
import type { RpcHttpContextLike, RpcHttpMiddleware } from "../server.ts";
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
  normalizePrefixCore,
} from "../shared.ts";
import {
  decodeBase64Bytes,
  decodeEnvelopeFrames,
  detectConnectProtocol,
  encodeBase64Bytes,
  encodeConnectEndStreamFrame,
  encodeConnectErrorJson,
  encodeEnvelopeFrame,
  encodeGrpcWebTrailerFrame,
  isNativeGrpcContentType,
  type DetectedConnectProtocol,
} from "./protocol.ts";

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * 鸭子类型兼容 `@bufbuild/protobuf` 的消息编解码器：
 * 既可直接对接 `toBinary`/`fromBinary`/`toJson`/`fromJson`，也可在纯 JSON 模式下省略。
 */
export interface ConnectMessageCodec<T = unknown> {
  readonly fromBinary?: (bytes: Uint8Array) => T;
  readonly toBinary?: (value: T) => Uint8Array;
  readonly fromJson?: (json: unknown) => T;
  readonly toJson?: (value: T) => unknown;
}

export interface ConnectUnaryMethodDefinition<TReq = any, TRes = any> {
  readonly kind: "unary";
  readonly input?: ConnectMessageCodec<TReq>;
  readonly output?: ConnectMessageCodec<TRes>;
  readonly meta?: RpcProcedureMeta;
  readonly interceptors?: readonly RpcInterceptor[];
  readonly handler: (request: TReq, ctx: RpcCallContext) => TRes | Promise<TRes>;
}

export interface ConnectServerStreamMethodDefinition<TReq = any, TRes = any> {
  readonly kind: "server_streaming";
  readonly input?: ConnectMessageCodec<TReq>;
  readonly output?: ConnectMessageCodec<TRes>;
  readonly meta?: RpcProcedureMeta;
  readonly interceptors?: readonly RpcInterceptor[];
  readonly handler: (
    request: TReq,
    ctx: RpcCallContext,
  ) => AsyncIterable<TRes> | Iterable<TRes> | Promise<AsyncIterable<TRes> | Iterable<TRes>>;
}

export type ConnectMethodDefinition =
  ConnectUnaryMethodDefinition<any, any> | ConnectServerStreamMethodDefinition<any, any>;

/** 声明一个 Connect / gRPC-Web 服务（支持 `acme.user.v1.UserService` 完整 Protobuf 命名空间）。 */
export interface ConnectServiceDefinition<
  TMethods extends Readonly<Record<string, ConnectMethodDefinition>> = Readonly<
    Record<string, ConnectMethodDefinition>
  >,
> {
  /** Protobuf 完整服务名（例如 `"acme.user.v1.UserService"`）。 */
  readonly typeName: string;
  /** 方法表：键名为 Protobuf 方法名（例如 `"GetUser"` 或 `"getUser"`，同时按原名与首字母大写兼容匹配）。 */
  readonly methods: TMethods;
}

/** 可选对接官方 `@connectrpc/connect` 的最小结构化 UniversalHandler 契约（零硬依赖）。 */
export interface ConnectUniversalHandlerLike {
  readonly requestPath: string;
  (request: {
    readonly url: string;
    readonly method: string;
    readonly header: Headers;
    readonly body: AsyncIterable<Uint8Array>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly status: number;
    readonly header?: Headers;
    readonly body?: AsyncIterable<Uint8Array>;
  }>;
}

/** 可选 `@connectrpc/connect` 路由回调契约（与 `dunx` 的 `ConnectMiddleware` 风格对齐）。 */
export interface ConnectRouterLike {
  service(service: unknown, implementation: Record<string, unknown>, options?: unknown): unknown;
  rpc(service: unknown, method: unknown, implementation: unknown, options?: unknown): unknown;
  readonly handlers: readonly ConnectUniversalHandlerLike[];
}

export interface ConnectServerOptions {
  /** 通过 `defineConnectService()` 声明的零依赖 Connect / gRPC-Web 服务列表。 */
  readonly services?: readonly ConnectServiceDefinition[];
  /**
   * 可选官方 `@connectrpc/connect` 路由回调（需在业务项目中安装 `@connectrpc/connect` 与 `@bufbuild/protobuf`）。
   * 回调内直接调用 `router.service(UserService, impl)` 即可将 `.proto` 生成的服务挂载到 `Bun.serve` 中间件链。
   */
  readonly routes?: (router: ConnectRouterLike) => void;
  /** 可选显式传入 `@connectrpc/connect` 的 `createConnectRouter` 工厂（便于自定义版本或单元测试注入）。 */
  readonly createConnectRouter?: () => ConnectRouterLike;
  /** 可选路径前缀（默认 `""`，按 Connect 规范挂载在根路径 `/<typeName>/<Method>`）。 */
  readonly prefix?: string;
  /** 是否允许 `@sunxjs/http` 自动挂载 `ConnectMiddleware`（默认 `true`）。 */
  readonly autoMount?: boolean;
  /** 单次请求体字节上限，默认 4 MiB。 */
  readonly maxBodyBytes?: number;
  /** Unary 调用超时时间（毫秒），默认 0（不额外限时）。 */
  readonly timeoutMs?: number;
  /** 是否向外暴露未识别的内部错误消息，默认 `false`。 */
  readonly exposeInternalErrors?: boolean;
  /** 全局 RPC 拦截器（作用于内置 `services` 处理器）。 */
  readonly interceptors?: readonly RpcInterceptor[];
  /** 可选单观测器。 */
  readonly observer?: RpcObserver;
  /** 可选多观测器列表。 */
  readonly observers?: readonly RpcObserver[];
  /** 可选 `@sunxjs/core` Logger。 */
  readonly logger?: Logger;
  /** 可选 `@sunxjs/core` EventBus。 */
  readonly events?: EventBus<RpcEventPayloadMap> | EventBus;
  /** 可选 `@sunxjs/core` ModuleRef（用于按需创建每请求 `ScopeContext`）。 */
  readonly moduleRef?: ModuleRef;
  /** 停机排空超时时间（毫秒），默认 `10_000`。 */
  readonly shutdownTimeoutMs?: number;
}

interface CompiledConnectMethod {
  readonly fullPath: string;
  readonly procedure: string;
  readonly definition: ConnectMethodDefinition;
  readonly chain: readonly RpcInterceptor[];
}

/** 构造类型安全的 Connect Unary 方法定义（自动省略手写 `kind: "unary" as const` 并推导请求/响应类型）。 */
export function defineConnectUnary<TReq = unknown, TRes = unknown>(
  definition: Omit<ConnectUnaryMethodDefinition<TReq, TRes>, "kind">,
): ConnectUnaryMethodDefinition<TReq, TRes> {
  if (!definition || typeof definition.handler !== "function") {
    throw new RpcConfigurationError("defineConnectUnary() requires a handler function.");
  }
  return Object.freeze({
    ...definition,
    kind: "unary" as const,
  });
}

/** 构造类型安全的 Connect Server-Streaming 方法定义（自动推导请求与流元素类型）。 */
export function defineConnectServerStream<TReq = unknown, TRes = unknown>(
  definition: Omit<ConnectServerStreamMethodDefinition<TReq, TRes>, "kind">,
): ConnectServerStreamMethodDefinition<TReq, TRes> {
  if (!definition || typeof definition.handler !== "function") {
    throw new RpcConfigurationError("defineConnectServerStream() requires a handler function.");
  }
  return Object.freeze({
    ...definition,
    kind: "server_streaming" as const,
  });
}

/** 构造符合 Connect / gRPC-Web 协议规范的服务定义对象，保留方法表类型。 */
export function defineConnectService<
  const TMethods extends Readonly<Record<string, ConnectMethodDefinition>>,
>(definition: ConnectServiceDefinition<TMethods>): ConnectServiceDefinition<TMethods> {
  if (
    !definition ||
    typeof definition.typeName !== "string" ||
    definition.typeName.trim().length === 0
  ) {
    throw new RpcConfigurationError(
      "defineConnectService() requires a non-empty service typeName.",
    );
  }
  if (!definition.methods || typeof definition.methods !== "object") {
    throw new RpcConfigurationError(
      `Connect service "${definition.typeName}" must define a methods object.`,
    );
  }
  for (const [name, method] of Object.entries(definition.methods)) {
    if (!method || (method.kind !== "unary" && method.kind !== "server_streaming")) {
      throw new RpcConfigurationError(
        `Connect method "${definition.typeName}/${name}" must have kind "unary" or "server_streaming".`,
      );
    }
    if (typeof method.handler !== "function") {
      throw new RpcConfigurationError(
        `Connect method "${definition.typeName}/${name}" requires a handler function.`,
      );
    }
  }
  return Object.freeze({
    typeName: definition.typeName.trim(),
    methods: Object.freeze({ ...definition.methods }) as TMethods,
  });
}

function capitalizeMethod(name: string): string {
  return name.length > 0 ? name[0]!.toUpperCase() + name.slice(1) : name;
}

function nativeGrpcRejectedResponse(contentType: string): Response {
  const err = new RpcUnsupportedProtocolError(
    contentType,
    `Native gRPC ("${contentType}") requires HTTP/2 response trailers, which Bun.serve does not natively support. ` +
      `Use Connect ("application/json", "application/proto", "application/connect+proto") or gRPC-Web ("application/grpc-web+proto", "application/grpc-web-text") instead.`,
  );
  return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
    status: 415,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function requestBodyToAsyncIterable(request: Request): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      if (!request.body) return;
      const reader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

function asyncIterableToReadableStream(
  iterable: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  return createBackpressuredReadableStream({
    source: iterable,
    signal,
    transform: (chunk) => chunk,
    onError: (error, controller) => {
      controller.error(error);
    },
  });
}

/**
 * Connect & gRPC-Web 协议服务端：
 * - 零第三方运行时依赖即可完整运行 Connect Unary/Streaming 与 gRPC-Web（二进制 & Base64 文本）；
 * - 若同时传入 `routes`（配合 `@connectrpc/connect`），可直接托管 `.proto` 生成服务；
 * - 遇到原生 `application/grpc` 自动返回 `415 Unsupported Media Type` 并说明原因。
 */
export class ConnectServer implements OnApplicationShutdown, OnModuleDestroy {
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
    this.#trackActive(controller, work);
    try {
      const res = await work;
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.#observers.length > 0) {
        this.#notifyObservers({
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
        this.#notifyObservers({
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
      decodedInput = await this.#decodeConnectInput(request, detected, compiled.definition.input);
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      return this.#protocolErrorResponse(detected, normalized, new Headers());
    }

    if (compiled.definition.kind === "server_streaming") {
      return this.#executeConnectStream(
        compiled,
        decodedInput,
        detected,
        request,
        getExternalSignal,
        httpContext,
      );
    }

    return this.#executeConnectUnary(
      compiled,
      decodedInput,
      detected,
      request,
      getExternalSignal,
      getExternalScope,
      httpContext,
    );
  }

  async #decodeConnectInput(
    request: Request,
    detected: DetectedConnectProtocol,
    codec: ConnectMessageCodec | undefined,
  ): Promise<unknown> {
    const rawBytes = await readLimitedBytes(
      request,
      this.#maxBodyBytes,
      (max, actual) => new RpcPayloadTooLargeError(max, actual),
    );

    let payloadBytes: Uint8Array;
    if (detected.streaming) {
      const wireBytes = detected.base64 ? decodeBase64Bytes(rawBytes) : rawBytes;
      const frames = decodeEnvelopeFrames(wireBytes, this.#maxBodyBytes);
      payloadBytes = frames[0]?.data ?? new Uint8Array(0);
    } else {
      payloadBytes = rawBytes;
    }

    if (detected.format === "proto") {
      if (!codec?.fromBinary) {
        throw new RpcCodecError(
          `Binary protobuf codec (input.fromBinary) is not configured for "${detected.wire}" request.`,
          { httpStatus: 415 },
        );
      }
      try {
        return codec.fromBinary(payloadBytes);
      } catch (error) {
        throw new RpcCodecError(
          `Failed to decode protobuf request: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    // JSON format
    const text = textDecoder.decode(payloadBytes).trim();
    let jsonValue: unknown = {};
    if (text.length > 0) {
      try {
        jsonValue = JSON.parse(text);
      } catch (error) {
        throw new RpcCodecError(
          `Invalid JSON in Connect/gRPC-Web payload: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    if (codec?.fromJson) {
      try {
        return codec.fromJson(jsonValue);
      } catch (error) {
        throw new RpcCodecError(
          `Failed to parse Connect JSON message: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    return jsonValue;
  }

  #encodeConnectMessage(
    value: unknown,
    detected: DetectedConnectProtocol,
    codec: ConnectMessageCodec | undefined,
  ): Uint8Array {
    if (detected.format === "proto") {
      if (!codec?.toBinary) {
        throw new RpcCodecError(
          `Binary protobuf codec (output.toBinary) is not configured for "${detected.wire}" response.`,
          { httpStatus: 500 },
        );
      }
      return codec.toBinary(value);
    }
    const jsonVal = codec?.toJson ? codec.toJson(value) : value;
    return textEncoder.encode(JSON.stringify(jsonVal ?? {}));
  }

  async #executeConnectUnary(
    compiled: CompiledConnectMethod,
    input: unknown,
    detected: DetectedConnectProtocol,
    request: Request,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    getExternalScope: (() => ScopeContext | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const responseHeaders = new Headers();
    const controller = new AbortController();
    const cleanupSignal = bindAbort(
      controller,
      getExternalSignal?.() ?? request.signal,
      this.#timeoutMs,
    );
    let ownedScope: ScopeContext | undefined;
    const startedAt = performance.now();

    const ctx = this.#createCallContext({
      procedure: compiled.procedure,
      kind: "mutation",
      protocol: detected.family,
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta ?? Object.freeze({}),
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
        throw new RpcConfigurationError("No @sunxjs/core ModuleRef attached to ConnectServer.");
      },
    });

    if (this.#events) {
      this.#emitEvent(RPC_EVENTS.CallStarted, {
        procedure: compiled.procedure,
        kind: "mutation",
        protocol: detected.family,
        timestamp: Date.now(),
      });
    }

    const def = compiled.definition as ConnectUnaryMethodDefinition;
    const work = composeInterceptors(compiled.chain, ctx, async () => def.handler(input, ctx));
    this.#trackActive(controller, work);

    try {
      const output = await work;
      const msgBytes = this.#encodeConnectMessage(output, detected, def.output);
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.#events) {
        this.#emitEvent(RPC_EVENTS.CallCompleted, {
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          durationMs,
          timestamp: Date.now(),
        });
      }
      if (this.#observers.length > 0) {
        this.#notifyObservers({
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          outcome: "success",
          durationMs,
        });
      }

      responseHeaders.set("content-type", detected.responseContentType);

      if (detected.family === "grpc-web") {
        const dataFrame = encodeEnvelopeFrame(0x00, msgBytes);
        const trailerFrame = encodeGrpcWebTrailerFrame();
        const combined = new Uint8Array(dataFrame.byteLength + trailerFrame.byteLength);
        combined.set(dataFrame, 0);
        combined.set(trailerFrame, dataFrame.byteLength);
        const wireOut = detected.base64 ? encodeBase64Bytes(combined) : combined;
        return new Response(wireOut as Bun.BodyInit, { status: 200, headers: responseHeaders });
      }

      if (detected.streaming) {
        const dataFrame = encodeEnvelopeFrame(0x00, msgBytes);
        const endFrame = encodeConnectEndStreamFrame();
        const combined = new Uint8Array(dataFrame.byteLength + endFrame.byteLength);
        combined.set(dataFrame, 0);
        combined.set(endFrame, dataFrame.byteLength);
        return new Response(combined as Bun.BodyInit, { status: 200, headers: responseHeaders });
      }

      return new Response(msgBytes as Bun.BodyInit, { status: 200, headers: responseHeaders });
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.#events) {
        this.#emitEvent(RPC_EVENTS.CallFailed, {
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          durationMs,
          rpcCode: normalized.rpcCode,
          timestamp: Date.now(),
        });
      }
      if (this.#observers.length > 0) {
        this.#notifyObservers({
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          outcome: "error",
          durationMs,
          rpcCode: normalized.rpcCode,
          error: normalized,
        });
      }
      if (normalized.httpStatus >= 500) {
        try {
          this.#logger?.error(`Connect RPC "${compiled.procedure}" failed.`, error, {
            event: RPC_EVENTS.CallFailed,
            procedure: compiled.procedure,
            protocol: detected.family,
            rpcCode: normalized.rpcCode,
            durationMs,
          });
        } catch {
          // 日志属于纯旁路，绝不影响主流程错误响应
        }
      }
      return this.#protocolErrorResponse(detected, normalized, responseHeaders);
    } finally {
      cleanupSignal();
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
    }
  }

  async #executeConnectStream(
    compiled: CompiledConnectMethod,
    input: unknown,
    detected: DetectedConnectProtocol,
    request: Request,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const responseHeaders = new Headers();
    const controller = new AbortController();
    const cleanupSignal = bindAbort(controller, getExternalSignal?.() ?? request.signal, 0);
    let ownedScope: ScopeContext | undefined;
    const startedAt = performance.now();

    const ctx = this.#createCallContext({
      procedure: compiled.procedure,
      kind: "stream",
      protocol: detected.family,
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta ?? Object.freeze({}),
      httpContext,
      getScope: () => {
        if (!ownedScope) {
          if (!this.#moduleRef) {
            throw new RpcConfigurationError("No @sunxjs/core ModuleRef attached to ConnectServer.");
          }
          ownedScope = this.#moduleRef.createScope("request");
        }
        return ownedScope;
      },
    });

    if (this.#events) {
      this.#emitEvent(RPC_EVENTS.StreamStarted, {
        procedure: compiled.procedure,
        protocol: detected.family,
        timestamp: Date.now(),
      });
    }

    const def = compiled.definition as ConnectServerStreamMethodDefinition;
    let source: AsyncIterable<unknown> | Iterable<unknown>;
    try {
      source = await composeInterceptors(compiled.chain, ctx, async () => def.handler(input, ctx));
    } catch (error) {
      cleanupSignal();
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.#exposeInternalErrors,
      });
      if (normalized.httpStatus >= 500) {
        try {
          this.#logger?.error(`Connect RPC stream "${compiled.procedure}" failed.`, error, {
            event: RPC_EVENTS.StreamFailed,
            procedure: compiled.procedure,
            protocol: detected.family,
            rpcCode: normalized.rpcCode,
            durationMs: Math.max(0, performance.now() - startedAt),
          });
        } catch {
          // 日志属于纯旁路，绝不影响主流程错误响应
        }
      }
      return this.#protocolErrorResponse(detected, normalized, responseHeaders);
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.#trackActive(controller, donePromise);

    let chunks = 0;
    let settled = false;

    const finalize = async (error?: unknown): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (error) {
        const normalized = normalizeRpcError(error, {
          exposeInternalMessage: this.#exposeInternalErrors,
        });
        if (this.#events) {
          this.#emitEvent(RPC_EVENTS.StreamFailed, {
            procedure: compiled.procedure,
            protocol: detected.family,
            chunks,
            durationMs,
            rpcCode: normalized.rpcCode,
            timestamp: Date.now(),
          });
        }
        if (this.#observers.length > 0) {
          this.#notifyObservers({
            procedure: compiled.procedure,
            kind: "stream",
            protocol: detected.family,
            outcome: "error",
            durationMs,
            chunks,
            rpcCode: normalized.rpcCode,
            error: normalized,
          });
        }
      } else {
        if (this.#events) {
          this.#emitEvent(RPC_EVENTS.StreamCompleted, {
            procedure: compiled.procedure,
            protocol: detected.family,
            chunks,
            durationMs,
            timestamp: Date.now(),
          });
        }
        if (this.#observers.length > 0) {
          this.#notifyObservers({
            procedure: compiled.procedure,
            kind: "stream",
            protocol: detected.family,
            outcome: "success",
            durationMs,
            chunks,
          });
        }
      }
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
      resolveDone();
    };

    const encodeWire = (frame: Uint8Array): Uint8Array =>
      detected.base64 ? encodeBase64Bytes(frame) : frame;

    const body = createBackpressuredReadableStream({
      source,
      signal: ctx.signal,
      transform: (value) => {
        const msgBytes = this.#encodeConnectMessage(value, detected, def.output);
        return encodeWire(encodeEnvelopeFrame(0x00, msgBytes));
      },
      onChunkEnqueued: () => {
        chunks++;
      },
      onComplete: (sc) => {
        sc.enqueue(
          encodeWire(
            detected.family === "grpc-web"
              ? encodeGrpcWebTrailerFrame()
              : encodeConnectEndStreamFrame(),
          ),
        );
      },
      onError: (error, sc) => {
        const normalized = normalizeRpcError(error, {
          exposeInternalMessage: this.#exposeInternalErrors,
        });
        try {
          sc.enqueue(
            encodeWire(
              detected.family === "grpc-web"
                ? encodeGrpcWebTrailerFrame(normalized.rpcCode, normalized.message)
                : encodeConnectEndStreamFrame(normalized),
            ),
          );
          sc.close();
        } catch {
          // 客户端已断开
        }
      },
      onCancelAbort: () => {
        if (!controller.signal.aborted) {
          controller.abort(new RpcError(RPC_CODES.Canceled, "Client canceled Connect stream."));
        }
      },
      onFinalize: finalize,
    });

    responseHeaders.set("content-type", detected.responseContentType);
    responseHeaders.set("cache-control", "no-cache, no-transform");
    return new Response(body, { status: 200, headers: responseHeaders });
  }

  #protocolErrorResponse(
    detected: DetectedConnectProtocol,
    error: RpcError,
    headers: Headers,
  ): Response {
    if (detected.family === "grpc-web") {
      headers.set("content-type", detected.responseContentType);
      const trailer = encodeGrpcWebTrailerFrame(error.rpcCode, error.message);
      const wire = detected.base64 ? encodeBase64Bytes(trailer) : trailer;
      // gRPC-Web 协议在 HTTP 200 + trailer frame 中携带 grpc-status 与 grpc-message
      return new Response(wire as Bun.BodyInit, { status: 200, headers });
    }
    if (detected.streaming) {
      headers.set("content-type", detected.responseContentType);
      return new Response(encodeConnectEndStreamFrame(error) as Bun.BodyInit, {
        status: 200,
        headers,
      });
    }
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(encodeConnectErrorJson(error) as Bun.BodyInit, {
      status: error.httpStatus,
      headers,
    });
  }

  #createCallContext(args: {
    readonly procedure: string;
    readonly kind: "mutation" | "stream";
    readonly protocol: "connect" | "grpc-web";
    readonly request: Request;
    readonly headers: Headers;
    readonly responseHeaders: Headers;
    readonly signal: AbortSignal;
    readonly meta: RpcProcedureMeta;
    readonly httpContext?: unknown;
    readonly getScope: () => ScopeContext;
  }): RpcCallContext {
    return createRpcCallContext(args);
  }

  #trackActive(controller: AbortController, work: Promise<unknown>): void {
    trackActive(this.#activeControllers, this.#activeWork, controller, work);
  }

  #emitEvent<K extends keyof RpcEventPayloadMap>(event: K, payload: RpcEventPayloadMap[K]): void {
    emitRpcEvent(this.#events, event, payload);
  }

  #notifyObservers(observation: RpcObservation): void {
    notifyRpcObservers(this.#observers, observation);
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
