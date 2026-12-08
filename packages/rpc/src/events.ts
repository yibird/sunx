import type { RpcErrorCode, RpcStatusCode } from "./errors.ts";

/** `@sunx/rpc` 稳定事件名常量（通过 `@sunx/core` `EventBus` 发布）。 */
export const RPC_EVENTS = Object.freeze({
  CallStarted: "rpc.call.started",
  CallCompleted: "rpc.call.completed",
  CallFailed: "rpc.call.failed",
  StreamStarted: "rpc.stream.started",
  StreamCompleted: "rpc.stream.completed",
  StreamFailed: "rpc.stream.failed",
} as const);

export type RpcEventName = (typeof RPC_EVENTS)[keyof typeof RPC_EVENTS];

export type RpcProtocolKind = "sunx-rpc" | "connect" | "grpc-web";

export interface RpcCallStartedEvent {
  readonly procedure: string;
  readonly kind: "query" | "mutation";
  readonly protocol: RpcProtocolKind;
  readonly timestamp: number;
}

export interface RpcCallCompletedEvent {
  readonly procedure: string;
  readonly kind: "query" | "mutation";
  readonly protocol: RpcProtocolKind;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface RpcCallFailedEvent {
  readonly procedure: string;
  readonly kind: "query" | "mutation";
  readonly protocol: RpcProtocolKind;
  readonly durationMs: number;
  readonly code: RpcErrorCode;
  readonly rpcCode: RpcStatusCode;
  readonly timestamp: number;
}

export interface RpcStreamStartedEvent {
  readonly procedure: string;
  readonly protocol: RpcProtocolKind;
  readonly timestamp: number;
}

export interface RpcStreamCompletedEvent {
  readonly procedure: string;
  readonly protocol: RpcProtocolKind;
  readonly chunks: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface RpcStreamFailedEvent {
  readonly procedure: string;
  readonly protocol: RpcProtocolKind;
  readonly chunks: number;
  readonly durationMs: number;
  readonly code: RpcErrorCode;
  readonly rpcCode: RpcStatusCode;
  readonly timestamp: number;
}

export interface RpcEventPayloadMap {
  [RPC_EVENTS.CallStarted]: RpcCallStartedEvent;
  [RPC_EVENTS.CallCompleted]: RpcCallCompletedEvent;
  [RPC_EVENTS.CallFailed]: RpcCallFailedEvent;
  [RPC_EVENTS.StreamStarted]: RpcStreamStartedEvent;
  [RPC_EVENTS.StreamCompleted]: RpcStreamCompletedEvent;
  [RPC_EVENTS.StreamFailed]: RpcStreamFailedEvent;
}
