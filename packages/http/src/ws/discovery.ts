// @sunxjs/transform-ignore
import type { ModuleRef } from "@sunxjs/core";
import { HttpDefinitionError } from "../errors/index.ts";
import { joinRoutePath } from "../routing/path.ts";
import { getGatewayHandlerMetadata, getGatewayMetadata } from "./decorator.ts";
import type { GatewayHandlerKind, GatewayRuntime, SocketContext } from "./types.ts";
import { isFunc } from "@sunxjs/core/internal";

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
      if (!isFunc(method)) continue;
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
