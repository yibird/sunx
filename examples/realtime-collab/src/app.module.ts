import { defineModule } from "@sunxjs/core";
import {
  defineController,
  HttpModule,
  OnMessage,
  OnOpen,
  SseStream,
  WebSocket,
  type SocketContext,
} from "@sunxjs/http";
import { MemoryWebSocketPubSub } from "@sunxjs/http/pubsub";

@WebSocket("/collab")
export class CollabGateway {
  @OnOpen()
  onOpen(ctx: SocketContext) {
    const room =
      new URL(ctx.ws.data ? "http://x" : "http://x").searchParams.get("room") ?? "default";
    ctx.ws.subscribe(`room:${room}`);
  }

  @OnMessage()
  onMessage(ctx: SocketContext, payload: string | Uint8Array) {
    ctx.send(payload);
  }
}

export const FeedController = defineController({ name: "FeedController", path: "/api" }, (r) => {
  r.sse("/events", (ctx) => {
    const stream = new SseStream();
    stream.send({ event: "connected", data: JSON.stringify({ session: ctx.session.id }) });
    return stream;
  });
  r.post("/session", (ctx) => {
    ctx.session.set("user", "collab-member");
    return { ok: true, id: ctx.session.id };
  });
});

export function createRealtimeModule(pubsub = new MemoryWebSocketPubSub()) {
  return {
    pubsub,
    module: defineModule({
      name: "RealtimeCollabRoot",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          websocket: { pubsub },
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [CollabGateway, FeedController],
    }),
  };
}
