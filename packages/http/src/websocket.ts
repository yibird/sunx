// @sunxjs/transform-ignore
import type { ServerWebSocket } from "bun";
import type { ModuleRef, ScopeContext } from "@sunxjs/core";
import {
  getGatewayHandlerMetadata,
  getGatewayMetadata,
  type GatewayHandlerKind,
} from "./decorators/metadata.ts";
import { HttpDefinitionError } from "./errors.ts";
import { joinRoutePath } from "./routing/path.ts";
import type { StateKey, UpgradeContext } from "./types.ts";

export interface SocketContext<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly ws: ServerWebSocket<unknown>;
  readonly gateway: string;
  readonly path: string;
  readonly data: Readonly<D>;
  readonly state: Map<symbol, unknown>;
  get<T>(key: StateKey<T>): T | undefined;
  has(key: StateKey<unknown>): boolean;
  set<T>(key: StateKey<T>, value: T): void;
  delete(key: StateKey<unknown>): boolean;
  readonly scope: ScopeContext;
  readonly signal: AbortSignal;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

const EMPTY_DATA: Readonly<Record<string, unknown>> = Object.freeze({});

export interface GatewaySocketData {
  readonly gatewayId?: number;
  readonly gateway?: GatewayRuntime;
  readonly data?: Readonly<Record<string, unknown>>;
}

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
    this.data = ws.data.data ?? EMPTY_DATA;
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
  get<T>(k: StateKey<T>): T | undefined {
    return this.#state?.get(k) as T | undefined;
  }
  has(k: StateKey<unknown>): boolean {
    return this.#state?.has(k) ?? false;
  }
  set<T>(k: StateKey<T>, v: T): void {
    this.state.set(k, v);
  }
  delete(k: StateKey<unknown>): boolean {
    return this.#state?.delete(k) ?? false;
  }
  get scope(): ScopeContext {
    if (this.#closed) {
      throw new HttpDefinitionError(
        "Cannot access WebSocket DI scope after the socket connection has been disposed.",
      );
    }
    return (this.#scope ??= this.runtime.moduleRef.createScope("custom"));
  }
  send(data: string | Uint8Array | ArrayBuffer): void {
    this.ws.send(data);
  }
  close(code = 1000, reason = ""): void {
    this.ws.close(code, reason);
  }
  async dispose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort?.abort(new Error("WebSocket closed"));
    const s = this.#scope;
    this.#scope = undefined;
    if (s) await s.dispose();
  }
}

export const createSocketRuntime = (
  ws: ServerWebSocket<GatewaySocketData>,
  runtime?: GatewayRuntime,
): SocketContext & { dispose(): Promise<void> } =>
  new SocketRuntime(ws, runtime ?? ws.data.gateway!);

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
  const handlers = new Map<
    GatewayHandlerKind,
    (ctx: SocketContext, ...args: unknown[]) => unknown
  >();
  const seen = new Set<string>();
  for (
    let proto: object | null = type.prototype as object;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const prop of Object.getOwnPropertyNames(proto)) {
      if (prop === "constructor" || seen.has(prop)) continue;
      seen.add(prop);
      const method = Object.getOwnPropertyDescriptor(proto, prop)?.value;
      if (typeof method !== "function") continue;
      const kind = getGatewayHandlerMetadata(method);
      if (!kind) continue;
      if (handlers.has(kind))
        throw new HttpDefinitionError(`Gateway "${name}" declares more than one ${kind} handler.`);
      handlers.set(kind, (ctx, ...args) =>
        (method as (this: object, ...a: unknown[]) => unknown).call(instance, ctx, ...args),
      );
    }
  }
  if (!handlers.size) throw new HttpDefinitionError(`Gateway "${name}" declares no handlers.`);
  return {
    name,
    path: joinRoutePath(meta.path, "/"),
    moduleRef,
    moduleName,
    open: handlers.get("open") as GatewayRuntime["open"],
    message: handlers.get("message") as GatewayRuntime["message"],
    close: handlers.get("close") as GatewayRuntime["close"],
    ping: handlers.get("ping") as GatewayRuntime["ping"],
    pong: handlers.get("pong") as GatewayRuntime["pong"],
    upgrade: handlers.get("upgrade") as GatewayRuntime["upgrade"],
  };
}
