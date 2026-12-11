import type { ServerWebSocket } from "bun";
import type { ModuleRef, ScopeContext } from "@sunx/core";
import { HttpDefinitionError } from "../error/errors.ts";
import type { StateKey, UpgradeContext } from "../types.ts";
import type { SocketContext } from "./context.ts";
import {
  getGatewayHandlerMetadata,
  getGatewayMetadata,
  joinRoutePath,
  type GatewayHandlerKind,
} from "../route/metadata.ts";

const EMPTY_SOCKET_DATA: Readonly<Record<string, unknown>> = Object.freeze({});

/** 附加在 Bun `ServerWebSocket.data` 上的内部路由元数据。 */
export interface GatewaySocketData {
  readonly gateway: GatewayRuntime;
  /** `@OnUpgrade` 透传的自定义只读数据。 */
  readonly data?: Readonly<Record<string, unknown>>;
}

/** 启动期构建完成的 WebSocket Gateway 运行时派发表。 */
export interface GatewayRuntime {
  readonly name: string;
  readonly path: string;
  readonly moduleRef: ModuleRef;
  readonly moduleName: string;
  readonly open?: (ctx: SocketContext) => unknown;
  readonly message?: (ctx: SocketContext, data: string | Uint8Array) => unknown;
  readonly close?: (ctx: SocketContext, code: number, reason: string) => unknown;
  readonly ping?: (ctx: SocketContext, data: Uint8Array) => unknown;
  readonly pong?: (ctx: SocketContext, data: Uint8Array) => unknown;
  readonly upgrade?: (ctx: UpgradeContext) => unknown;
}

/** 单个 WebSocket 连接的运行时上下文；`state`、`scope` 与 `signal` 均按需懒创建。 */
class SocketRuntime implements SocketContext {
  readonly gateway: string;
  readonly path: string;
  readonly data: Readonly<Record<string, unknown>>;
  #state: Map<symbol, unknown> | undefined;
  #scope: ScopeContext | undefined;
  #abort: AbortController | undefined;
  #closed = false;

  constructor(
    readonly ws: ServerWebSocket<GatewaySocketData>,
    readonly runtime: GatewayRuntime,
  ) {
    this.gateway = runtime.name;
    this.path = runtime.path;
    this.data = ws.data.data ?? EMPTY_SOCKET_DATA;
  }

  get signal(): AbortSignal {
    if (!this.#abort) {
      this.#abort = new AbortController();
      if (this.#closed) this.#abort.abort(new Error("WebSocket closed"));
    }
    return this.#abort.signal;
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

  get scope(): ScopeContext {
    return (this.#scope ??= this.runtime.moduleRef.createScope("custom"));
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.ws.send(data);
  }

  close(code = 1000, reason = ""): void {
    this.ws.close(code, reason);
  }

  /** 幂等中止连接信号并释放懒创建的连接作用域。 */
  async dispose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort?.abort(new Error("WebSocket closed"));
    const scope = this.#scope;
    this.#scope = undefined;
    if (scope) await scope.dispose();
  }
}

/** 为刚建立的 WebSocket 连接创建独立的 `SocketContext` 与销毁入口。 */
export function createSocketRuntime(
  ws: ServerWebSocket<GatewaySocketData>,
): SocketContext & { dispose(): Promise<void> } {
  return new SocketRuntime(ws, ws.data.gateway);
}

/** 从 Gateway 实例读取装饰器元数据并构建启动期 dispatch 表。 */
export function discoverGateway(
  instance: object,
  name: string,
  moduleRef: ModuleRef,
  moduleName: string,
): GatewayRuntime {
  const type = instance.constructor as Function;
  const meta = getGatewayMetadata(type);
  if (!meta)
    throw new HttpDefinitionError(
      `"${name}" is registered as a WebSocket endpoint but is not decorated with @WebSocket.`,
    );
  const prototype = type.prototype as object;
  const handlers = new Map<
    GatewayHandlerKind,
    (ctx: SocketContext, ...args: unknown[]) => unknown
  >();
  for (const property of Object.getOwnPropertyNames(prototype)) {
    if (property === "constructor") continue;
    // 通过属性描述符读取原型成员，避免触发 getter 产生副作用。
    const method = Object.getOwnPropertyDescriptor(prototype, property)?.value;
    if (typeof method !== "function") continue;
    const kind = getGatewayHandlerMetadata(method);
    if (!kind) continue;
    if (handlers.has(kind))
      throw new HttpDefinitionError(`Gateway "${name}" declares more than one ${kind} handler.`);
    handlers.set(kind, (ctx, ...args) =>
      (method as (this: object, ...args: unknown[]) => unknown).call(instance, ctx, ...args),
    );
  }
  if (handlers.size === 0) throw new HttpDefinitionError(`Gateway "${name}" declares no handlers.`);
  const at = (kind: GatewayHandlerKind) => handlers.get(kind);
  return {
    name,
    path: joinRoutePath(meta.path, "/"),
    moduleRef,
    moduleName,
    open: at("open") as GatewayRuntime["open"],
    message: at("message") as GatewayRuntime["message"],
    close: at("close") as GatewayRuntime["close"],
    ping: at("ping") as GatewayRuntime["ping"],
    pong: at("pong") as GatewayRuntime["pong"],
    upgrade: at("upgrade") as GatewayRuntime["upgrade"],
  };
}
