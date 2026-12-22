// @sunxjs/transform-ignore
import type { BunRequest, Server, ServerWebSocket, WebSocketHandler } from "bun";
import { isThenableObject } from "@sunxjs/core/internal";
import { createSocketRuntime } from "./socket-context.ts";
import type { GatewayRuntime, GatewaySocketData, SocketEvent } from "./types.ts";
import { handleGatewayUpgrade, type UpgradeHost } from "./upgrade.ts";

type Socket = ServerWebSocket<GatewaySocketData>;
type TrackedSocket = ReturnType<typeof createSocketRuntime>;

const bytes = (data: Buffer) => (data instanceof Uint8Array ? data : new Uint8Array(data));

/** Owns the live connections and outstanding close handlers for one Bun server. */
export class WebSocketRuntime {
  readonly #host: UpgradeHost;
  readonly #gateways: readonly GatewayRuntime[];
  readonly #sockets = new Map<Socket, TrackedSocket>();
  readonly #cleanups = new Set<Promise<void>>();

  constructor(host: UpgradeHost, gateways: readonly GatewayRuntime[]) {
    this.#host = host;
    this.#gateways = gateways;
  }

  upgradeHandler(id: number) {
    const gateway = this.#gateways[id]!;
    return (req: BunRequest, server: Server<GatewaySocketData>) =>
      handleGatewayUpgrade(this.#host, gateway, id, req, server);
  }

  #invoke(kind: SocketEvent, ctx: TrackedSocket, ...args: unknown[]): Promise<void> | undefined {
    const handler = ctx.runtime[kind];
    if (!handler) return undefined;
    const logErr = (c: unknown) =>
      this.#host.logger.error(`WebSocket ${kind} handler failed`, c, {
        event: "http.ws.handlerFailed",
        gateway: ctx.gateway,
        kind,
      });
    try {
      const fn = handler as (...a: unknown[]) => unknown;
      const res = fn(ctx, ...args);
      if (isThenableObject(res)) return Promise.resolve(res).then(() => undefined, logErr);
    } catch (c) {
      logErr(c);
    }
    return undefined;
  }

  readonly handler: WebSocketHandler<GatewaySocketData> = {
    open: (ws) => {
      const { gatewayId, gateway } = ws.data;
      const runtime = gatewayId === undefined ? gateway : this.#gateways[gatewayId];
      if (!runtime) return;
      const ctx = createSocketRuntime(ws, runtime);
      this.#sockets.set(ws, ctx);
      void this.#invoke("open", ctx);
    },
    message: (ws, message) => {
      const ctx = this.#sockets.get(ws);
      if (ctx)
        void this.#invoke("message", ctx, typeof message === "string" ? message : bytes(message));
    },
    ping: (ws, data) => {
      const ctx = this.#sockets.get(ws);
      if (ctx) void this.#invoke("ping", ctx, bytes(data));
    },
    pong: (ws, data) => {
      const ctx = this.#sockets.get(ws);
      if (ctx) void this.#invoke("pong", ctx, bytes(data));
    },
    close: (ws, code, reason) => {
      const ctx = this.#sockets.get(ws);
      if (!ctx) return;
      this.#sockets.delete(ws);
      const pending = this.#invoke("close", ctx, code, reason);
      const drop = () =>
        ctx.dispose().catch((c) =>
          this.#host.logger.error("WebSocket scope dispose failed", c, {
            event: "http.ws.scopeDisposeFailed",
          }),
        );
      const cleanup = pending ? pending.finally(drop) : drop();
      this.#cleanups.add(cleanup);
      void cleanup.finally(() => this.#cleanups.delete(cleanup));
    },
  };

  closeAll(reason: string): void {
    for (const ws of [...this.#sockets.keys()]) {
      try {
        ws.close(1001, reason);
      } catch {
        /* already closed */
      }
    }
  }

  async waitForCleanups(): Promise<void> {
    while (this.#cleanups.size > 0) await Promise.allSettled([...this.#cleanups]);
  }

  async dispose(reason: string, includePendingCleanups: boolean): Promise<void> {
    // A timed-out shutdown must not wait again for a blocked close handler.
    if (includePendingCleanups) this.closeAll(reason);
    const contexts = [...this.#sockets.values()];
    const pending = includePendingCleanups ? [...this.#cleanups] : [];
    this.#sockets.clear();
    this.#cleanups.clear();
    await Promise.allSettled([...contexts.map((ctx) => ctx.dispose()), ...pending]);
  }
}
