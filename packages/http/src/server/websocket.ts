// @sunxjs/transform-ignore
import type { BunRequest, Server, ServerWebSocket } from "bun";
import type { Logger } from "@sunxjs/core";
import { parseQuery, resolveClientIp, type CompiledTrustedProxies } from "../context/ip.ts";
import { CookieJar } from "../cookies.ts";
import {
  createSocketRuntime,
  type GatewayRuntime,
  type GatewaySocketData,
  type SocketContext,
} from "../websocket.ts";
import type { UpgradeContext, UpgradeDecision } from "../types.ts";
import { isThenable, unavailable } from "./utils.ts";
import type { SocketEvent } from "./types.ts";

export type TrackedSocketContext = SocketContext & { dispose(): Promise<void> };

/** Minimal host contract decoupling WebSocket upgrade/lifecycle logic from `HttpServer` privates. */
export interface WebSocketRuntimeHost {
  readonly logger: Logger;
  readonly trustedProxies: CompiledTrustedProxies;
  readonly gatewayRuntimes: readonly GatewayRuntime[];
  isAcceptingUpgrades(): boolean;
  ensureSocketMaps(): {
    readonly sockets: Map<ServerWebSocket<GatewaySocketData>, TrackedSocketContext>;
    readonly cleanups: Set<Promise<void>>;
  };
}

/**
 * Handles the HTTP upgrade handshake for a `@Gateway` route.
 * Runs the optional `@OnUpgrade` hook with lazy `query`/`cookies`/`ip`, rejects upgrades while
 * draining or stopped, and attaches frozen custom `UpgradeDecision.data` onto the socket payload.
 */
export async function handleGatewayUpgrade(
  host: WebSocketRuntimeHost,
  gw: GatewayRuntime,
  gwId: number,
  req: BunRequest,
  srv: Server<GatewaySocketData>,
): Promise<Response | undefined> {
  if (!host.isAcceptingUpgrades()) return unavailable();
  let customData: Readonly<Record<string, unknown>> | undefined;
  try {
    const upgradeFn = gw.upgrade;
    if (upgradeFn) {
      let query: URLSearchParams | undefined,
        cookies: CookieJar | undefined,
        ipDone = false,
        ipVal: string | undefined;
      const trusted = host.trustedProxies;
      const uctx: UpgradeContext = {
        request: req,
        gateway: gw.name,
        path: gw.path,
        headers: req.headers,
        get query() {
          return (query ??= parseQuery(req.url));
        },
        get cookies() {
          return (cookies ??= new CookieJar(req));
        },
        get ip() {
          if (!ipDone) {
            ipDone = true;
            ipVal = resolveClientIp(req, srv.requestIP(req)?.address, trusted);
          }
          return ipVal;
        },
      };
      const res = await upgradeFn(uctx);
      if (res instanceof Response) return res;
      if (res === false) return new Response("Forbidden", { status: 403 });
      if (res && typeof res === "object" && "allow" in res) {
        const dec = res as UpgradeDecision;
        if (!dec.allow) return new Response("Forbidden", { status: 403 });
        if (dec.data && typeof dec.data === "object") customData = Object.freeze({ ...dec.data });
      }
    }
  } catch (cause) {
    host.logger.error("WebSocket upgrade rejected by handler", cause, {
      event: "http.ws.upgradeRejected",
      gateway: gw.name,
      path: gw.path,
    });
    return new Response("Upgrade failed", { status: 500 });
  }
  // Re-check drain gate after async upgrade hook completes to avoid accepting during shutdown.
  if (!host.isAcceptingUpgrades()) return unavailable();
  return srv.upgrade(req, {
    data: { gatewayId: gwId, data: customData },
  })
    ? undefined
    : new Response("WebSocket upgrade failed", { status: 400 });
}

function invokeSocket(
  host: WebSocketRuntimeHost,
  kind: SocketEvent,
  ctx: SocketContext,
  ws: ServerWebSocket<GatewaySocketData>,
  ...args: unknown[]
): Promise<void> | undefined {
  const rt =
    ws.data.gatewayId !== undefined ? host.gatewayRuntimes[ws.data.gatewayId] : ws.data.gateway;
  if (!rt) return undefined;
  const h = rt[kind];
  if (!h) return undefined;
  const logErr = (c: unknown) =>
    host.logger.error(`WebSocket ${kind} handler failed`, c, {
      event: "http.ws.handlerFailed",
      gateway: rt.name,
      kind,
    });
  try {
    const fn = h as (...a: unknown[]) => unknown;
    const res = fn(ctx, ...args);
    if (isThenable(res)) return Promise.resolve(res).then(() => undefined, logErr);
  } catch (c) {
    logErr(c);
  }
  return undefined;
}

/**
 * Builds the `Bun.serve()` `websocket` handler table, tracking per-socket DI scopes and pending
 * close-handler disposal promises so graceful shutdown can await every socket cleanup.
 */
export function createWebSocketHandler(host: WebSocketRuntimeHost) {
  const { sockets, cleanups } = host.ensureSocketMaps();
  const bytes = (d: Buffer) => (d instanceof Uint8Array ? d : new Uint8Array(d));
  return {
    open: (ws: ServerWebSocket<GatewaySocketData>) => {
      const rt =
        ws.data.gatewayId !== undefined ? host.gatewayRuntimes[ws.data.gatewayId] : ws.data.gateway;
      if (!rt) return;
      const ctx = createSocketRuntime(ws, rt);
      sockets.set(ws, ctx);
      void invokeSocket(host, "open", ctx, ws);
    },
    message: (ws: ServerWebSocket<GatewaySocketData>, m: string | Buffer) => {
      const ctx = sockets.get(ws);
      if (ctx) void invokeSocket(host, "message", ctx, ws, typeof m === "string" ? m : bytes(m));
    },
    close: (ws: ServerWebSocket<GatewaySocketData>, code: number, reason: string) => {
      const ctx = sockets.get(ws);
      sockets.delete(ws);
      if (!ctx) return;
      const pending = invokeSocket(host, "close", ctx, ws, code, reason);
      const drop = () =>
        ctx.dispose().catch((c) =>
          host.logger.error("WebSocket scope dispose failed", c, {
            event: "http.ws.scopeDisposeFailed",
          }),
        );
      const cleanup = pending ? pending.finally(drop) : drop();
      cleanups.add(cleanup);
      void cleanup.finally(() => cleanups.delete(cleanup));
    },
    ping: (ws: ServerWebSocket<GatewaySocketData>, d: Buffer) => {
      const c = sockets.get(ws);
      if (c) void invokeSocket(host, "ping", c, ws, bytes(d));
    },
    pong: (ws: ServerWebSocket<GatewaySocketData>, d: Buffer) => {
      const c = sockets.get(ws);
      if (c) void invokeSocket(host, "pong", c, ws, bytes(d));
    },
  };
}

/** Sends WebSocket close code `1001` (Going Away) to all tracked connections during drain/teardown. */
export function closeTrackedSockets(
  sockets: Map<ServerWebSocket<GatewaySocketData>, TrackedSocketContext> | undefined,
  reason: string,
): void {
  if (!sockets?.size) return;
  for (const s of [...sockets.keys()]) {
    try {
      s.close(1001, reason);
    } catch {
      /* already closed */
    }
  }
}
