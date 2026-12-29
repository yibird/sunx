// @sunxjs/transform-ignore
import type { BunRequest, ServerWebSocket } from "bun";
import type { InjectionToken, ModuleInput, ModuleRef, ScopeContext } from "@sunxjs/core";
import type { CookieJar } from "../cookies/index.ts";
import type { ContextStateMap, StateKey } from "../types.ts";

export interface GatewayEntry {
  readonly gateway: InjectionToken<object>;
  readonly module?: ModuleInput;
}
export type GatewayInput = InjectionToken<object> | GatewayEntry;

export type SocketEvent = "open" | "message" | "close" | "ping" | "pong";

export type GatewayHandlerKind = SocketEvent | "upgrade";

export interface UpgradeContext<
  P extends Readonly<Record<string, string>> = Readonly<Record<string, string>>,
> {
  readonly request: BunRequest;
  readonly gateway: string;
  readonly path: string;
  /** 动态 WebSocket 路径参数（如 `@WebSocket("/ws/rooms/:roomId")` 中的 `{ roomId }`）。 */
  readonly params: P;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly cookies: CookieJar;
  readonly ip: string | undefined;
}
export interface UpgradeDecision<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly allow: boolean;
  readonly data?: D;
}
export type UpgradeResult<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> =
  | boolean
  | Response
  | UpgradeDecision<D>
  | undefined
  | Promise<boolean | Response | UpgradeDecision<D> | undefined>;

export interface SocketContext<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  P extends Readonly<Record<string, string>> = Readonly<Record<string, string>>,
> {
  readonly ws: ServerWebSocket<unknown>;
  readonly gateway: string;
  readonly path: string;
  /** 动态 WebSocket 路径参数（如 `@WebSocket("/ws/rooms/:roomId")` 中的 `{ roomId }`）。 */
  readonly params: P;
  readonly data: Readonly<D>;
  readonly state: ContextStateMap;
  get<T>(key: StateKey<T>): T | undefined;
  has<T>(key: StateKey<T>): boolean;
  set<T>(key: StateKey<T>, value: NoInfer<T>): void;
  delete<T>(key: StateKey<T>): boolean;
  readonly scope: ScopeContext;
  readonly signal: AbortSignal;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface GatewaySocketData {
  readonly gatewayId?: number;
  readonly gateway?: GatewayRuntime;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly params?: Readonly<Record<string, string>>;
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
