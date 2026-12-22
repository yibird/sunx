// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors.ts";
import type { UpgradeContext, UpgradeResult } from "../types.ts";
import type { SocketContext } from "../websocket.ts";
import { markGateway, markGatewayHandler, type GatewayHandlerKind } from "./metadata.ts";

export function WebSocket(path = "") {
  return <T extends abstract new (...args: never[]) => object>(target: T): T => {
    markGateway(target, path);
    return target;
  };
}

/** @deprecated Alias of `@WebSocket`. */
export const Gateway = WebSocket;

const wsEvent =
  <F extends Function>(kind: GatewayHandlerKind) =>
  () =>
  <H extends F>(value: H, ctx: ClassMethodDecoratorContext): H => {
    if (typeof ctx.name !== "string") {
      throw new HttpDefinitionError("WebSocket gateway handlers must use a string method name.");
    }
    markGatewayHandler(value, kind);
    return value;
  };

export const OnUpgrade = wsEvent<(ctx: UpgradeContext) => UpgradeResult<any>>("upgrade");
export const OnOpen = wsEvent<(ctx: SocketContext<any>) => void | Promise<void>>("open");
export const OnMessage =
  wsEvent<(ctx: SocketContext<any>, data: any) => void | Promise<void>>("message");
export const OnClose =
  wsEvent<(ctx: SocketContext<any>, code: number, reason: string) => void | Promise<void>>("close");
export const OnPing =
  wsEvent<(ctx: SocketContext<any>, data: Uint8Array) => void | Promise<void>>("ping");
export const OnPong =
  wsEvent<(ctx: SocketContext<any>, data: Uint8Array) => void | Promise<void>>("pong");
