import type { EventBus, Logger, ModuleRef } from "@sunxjs/core";
import type {
  RpcCallContext,
  RpcInterceptor,
  RpcObserver,
  RpcProcedureMeta,
} from "../../contracts.ts";
import { RpcConfigurationError } from "../../errors.ts";
import type { RpcEventPayloadMap } from "../../events.ts";

export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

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

export interface CompiledConnectMethod {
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
