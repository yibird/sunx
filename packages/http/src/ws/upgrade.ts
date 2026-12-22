// @sunxjs/transform-ignore
import type { BunRequest, Server } from "bun";
import type { Logger } from "@sunxjs/core";
import { parseQuery, resolveClientIp, type CompiledTrustedProxies } from "../context/ip.ts";
import { CookieJar } from "../cookies/index.ts";
import { unavailable } from "../errors/index.ts";
import type {
  GatewayRuntime,
  GatewaySocketData,
  UpgradeContext,
  UpgradeDecision,
} from "./types.ts";

export interface UpgradeHost {
  readonly logger: Logger;
  readonly trustedProxies: CompiledTrustedProxies;
  isAcceptingUpgrades(): boolean;
}

/**
 * Handles the HTTP upgrade handshake for a `@WebSocket` route.
 * Runs the optional `@OnUpgrade` hook with lazy `query`/`cookies`/`ip`, rejects upgrades while
 * draining or stopped, and attaches frozen custom `UpgradeDecision.data` onto the socket payload.
 */
export async function handleGatewayUpgrade(
  host: UpgradeHost,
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
