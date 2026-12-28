// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import { normalizePrefix } from "../routing/path.ts";
import type { GatewayHandlerKind, SocketContext, UpgradeContext, UpgradeResult } from "./types.ts";
import { isString } from "@sunxjs/core/internal";

interface GatewayMetadata {
  readonly path: string;
}

const gateways = new WeakMap<Function, GatewayMetadata>();
const gatewayHandlers = new WeakMap<Function, GatewayHandlerKind>();

export const getGatewayMetadata = (t: Function): GatewayMetadata | undefined => gateways.get(t);
export const getGatewayHandlerMetadata = (t: Function): GatewayHandlerKind | undefined =>
  gatewayHandlers.get(t);

export function WebSocket(path = "") {
  return <T extends abstract new (...args: never[]) => object>(target: T): T => {
    gateways.set(target, { path: normalizePrefix(path) });
    return target;
  };
}

/** @deprecated Alias of `@WebSocket`. */
export const Gateway = WebSocket;

const wsEvent =
  <F extends Function>(kind: GatewayHandlerKind) =>
  () =>
  <H extends F>(value: H, ctx: ClassMethodDecoratorContext): H => {
    if (!isString(ctx.name)) {
      throw new HttpDefinitionError("WebSocket gateway handlers must use a string method name.");
    }
    if (gatewayHandlers.has(value)) {
      throw new HttpDefinitionError(
        `Handler "${value.name}" declares more than one gateway event.`,
      );
    }
    gatewayHandlers.set(value, kind);
    return value;
  };

export const OnUpgrade = wsEvent<(ctx: UpgradeContext<any>) => UpgradeResult<any>>("upgrade");
export const OnOpen = wsEvent<(ctx: SocketContext<any, any>) => void | Promise<void>>("open");
export const OnMessage =
  wsEvent<(ctx: SocketContext<any, any>, data: any) => void | Promise<void>>("message");
export const OnClose =
  wsEvent<(ctx: SocketContext<any, any>, code: number, reason: string) => void | Promise<void>>(
    "close",
  );
export const OnPing =
  wsEvent<(ctx: SocketContext<any, any>, data: Uint8Array) => void | Promise<void>>("ping");
export const OnPong =
  wsEvent<(ctx: SocketContext<any, any>, data: Uint8Array) => void | Promise<void>>("pong");
