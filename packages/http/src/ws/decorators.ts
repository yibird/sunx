import { HttpDefinitionError } from "../error/errors.ts";
import { markGateway, markGatewayHandler, type GatewayHandlerKind } from "../route/metadata.ts";
import type { UpgradeContext, UpgradeResult } from "../types.ts";
import type { SocketContext } from "./context.ts";

/**
 * 标记一个 class Provider 为 WebSocket 端点及其挂载路径（如 `@WebSocket("/chat")`）；
 * 路径会与 HTTP 路由及已注册端点做冲突校验。
 */
export function WebSocket(path = "") {
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    markGateway(target, path);
    return target;
  };
}

/**
 * `@WebSocket` 的旧名称，等价于 `@WebSocket`。
 * @deprecated 请改用 `@WebSocket`；该别名将在下一个主版本移除。
 */
export const Gateway = WebSocket;

/** 创建 WebSocket 事件处理器方法装饰器；每个 Gateway 每种事件最多声明一次。 */
function bindGatewayHandler<H extends Function>(
  kind: GatewayHandlerKind,
  value: H,
  context: ClassMethodDecoratorContext,
): H {
  if (typeof context.name !== "string") {
    throw new HttpDefinitionError("WebSocket gateway handlers must use a string method name.");
  }
  markGatewayHandler(value, kind);
  return value;
}

/** 升级握手钩子：返回 `true`/`undefined` 放行，`false` 返回 403，返回 `Response` 直接响应，或返回 `{ allow, data? }` 透传数据。 */
export function OnUpgrade() {
  return <H extends (ctx: UpgradeContext) => UpgradeResult<any>>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => bindGatewayHandler("upgrade", value, context);
}

/** 连接建立完成回调，接收 `SocketContext`。 */
export function OnOpen() {
  return <H extends (ctx: SocketContext<any>) => void | Promise<void>>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => bindGatewayHandler("open", value, context);
}

/** 收到文本（`string`）或二进制（`Uint8Array`）消息回调。 */
export function OnMessage() {
  return <H extends (ctx: SocketContext<any>, data: any) => void | Promise<void>>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => bindGatewayHandler("message", value, context);
}

/** 连接关闭回调，接收 `(ctx, code, reason)`；支持异步并在结束后再释放连接作用域。 */
export function OnClose() {
  return <
    H extends (ctx: SocketContext<any>, code: number, reason: string) => void | Promise<void>,
  >(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => bindGatewayHandler("close", value, context);
}

/** 收到客户端 Ping 控制帧回调。 */
export function OnPing() {
  return <H extends (ctx: SocketContext<any>, data: Uint8Array) => void | Promise<void>>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => bindGatewayHandler("ping", value, context);
}

/** 收到客户端 Pong 控制帧回调。 */
export function OnPong() {
  return <H extends (ctx: SocketContext<any>, data: Uint8Array) => void | Promise<void>>(
    value: H,
    context: ClassMethodDecoratorContext,
  ): H => bindGatewayHandler("pong", value, context);
}
