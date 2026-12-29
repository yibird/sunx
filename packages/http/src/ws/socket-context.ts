// @sunxjs/transform-ignore
import type { ServerWebSocket } from "bun";
import type { ScopeContext } from "@sunxjs/core";
import { HttpDefinitionError } from "../errors/index.ts";
import type { ContextStateMap, StateKey } from "../types.ts";
import type { GatewayRuntime, GatewaySocketData, SocketContext } from "./types.ts";

const EMPTY_DATA: Readonly<Record<string, unknown>> = Object.freeze({});
const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

class SocketRuntime implements SocketContext {
  readonly gateway: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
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
    this.params = ws.data.params ?? EMPTY_PARAMS;
    this.data = ws.data.data ?? EMPTY_DATA;
  }
  get signal(): AbortSignal {
    if (!this.#abort) {
      this.#abort = new AbortController();
      if (this.#closed) this.#abort.abort(new Error("WebSocket closed"));
    }
    return this.#abort.signal;
  }
  get state(): ContextStateMap {
    return (this.#state ??= new Map()) as ContextStateMap;
  }
  get<T>(k: StateKey<T>): T | undefined {
    return this.#state?.get(k) as T | undefined;
  }
  has<T>(k: StateKey<T>): boolean {
    return this.#state?.has(k) ?? false;
  }
  set<T>(k: StateKey<T>, v: NoInfer<T>): void {
    (this.#state ??= new Map()).set(k, v);
  }
  delete<T>(k: StateKey<T>): boolean {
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
): SocketRuntime => new SocketRuntime(ws, runtime ?? ws.data.gateway!);
