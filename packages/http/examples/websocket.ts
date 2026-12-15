import { defineModule } from "@sunxjs/core";
import {
  WebSocket,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  type SocketContext,
  type UpgradeContext,
} from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@WebSocket("/chat")
class ChatGateway {
  @OnUpgrade()
  upgrade(ctx: UpgradeContext): boolean | Response {
    const token = new URL(ctx.request.url).searchParams.get("token");
    return token === "demo" ? true : new Response("provide ?token=demo", { status: 401 });
  }

  @OnOpen()
  open(ctx: SocketContext): void {
    ctx.send(JSON.stringify({ type: "welcome", path: ctx.path }));
  }

  @OnMessage()
  message(ctx: SocketContext, data: string | Uint8Array): void {
    if (typeof data === "string") {
      ctx.send(JSON.stringify({ type: "echo", data }));
      return;
    }
    ctx.send(data);
  }

  @OnClose()
  close(_ctx: SocketContext, code: number, reason: string): void {
    console.log(`[chat] closed code=${code} reason=${reason}`);
  }
}

const feature = defineModule({
  name: "WebSocket",
  providers: [ChatGateway],
});

await serveExample({
  name: "WebSocket",
  feature,
  gateways: [ChatGateway],
});
