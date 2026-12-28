import { defineModule, Injectable } from "@sunxjs/core";
import {
  Controller,
  defineController,
  Get,
  HttpFactory,
  HttpModule,
  OnMessage,
  OnOpen,
  Post,
  SseStream,
  WebSocket,
  type HttpContext,
  type RouteContext,
  type SocketContext,
} from "@sunxjs/http";
import { createHttpClient, defineHttpContract } from "@sunxjs/http/client";
import { MemoryWebSocketPubSub } from "@sunxjs/http/pubsub";
import { typebox } from "@sunxjs/http/typebox";
import { Type } from "@sinclair/typebox";
import { z } from "zod";

const CreateOrderBody = Type.Object({
  item: Type.String({ minLength: 1 }),
  qty: Type.Number({ minimum: 1 }),
});

const OrderResponse = Type.Object({
  id: Type.String(),
  item: Type.String(),
  qty: Type.Number(),
});

export const ordersContract = defineHttpContract({
  healthz: { method: "GET", path: "/healthz", response: z.object({ ok: z.boolean() }) },
  getOrder: {
    method: "GET",
    path: "/api/orders/:id",
    response: z.object({ id: z.string(), item: z.string(), qty: z.number() }),
  },
  createOrder: {
    method: "POST",
    path: "/api/orders",
    body: z.object({ item: z.string(), qty: z.number() }),
    response: z.object({ id: z.string(), item: z.string(), qty: z.number() }),
  },
});

@Injectable()
export class OrderRepo {
  readonly #items = new Map<string, { id: string; item: string; qty: number }>([
    ["o-1", { id: "o-1", item: "Sunx Book", qty: 2 }],
  ]);
  get(id: string) {
    return this.#items.get(id);
  }
  create(item: string, qty: number) {
    const rec = { id: `o-${this.#items.size + 1}`, item, qty };
    this.#items.set(rec.id, rec);
    return rec;
  }
}

const createOrderOpts = {
  path: "/",
  body: typebox(CreateOrderBody),
  response: typebox(OrderResponse),
} as const;

@Controller("/api/orders")
@Injectable(OrderRepo)
export class OrdersController {
  constructor(private readonly repo: OrderRepo) {}

  @Get("/:id")
  find(ctx: HttpContext<{ id: string }>) {
    const order = this.repo.get(ctx.params.id);
    if (!order) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    return { ...order, internalSecret: "stripped-when-validated" };
  }

  @Post(createOrderOpts)
  create(ctx: RouteContext<typeof createOrderOpts>) {
    return { ...this.repo.create(ctx.valid.body.item, ctx.valid.body.qty), extra: "strip-me" };
  }
}

export const SystemController = defineController({ name: "SystemController", path: "/" }, (r) => {
  r.get("/healthz", { static: true }, () => ({ ok: true }));
  r.post("/session/login", (ctx) => {
    ctx.session.set("user", "alice");
    ctx.cookies.set("theme", "dark", { httpOnly: false, path: "/" });
    return { user: "alice" };
  });
  r.get("/session/me", (ctx) => ({
    user: ctx.session.get("user") ?? null,
    theme: ctx.cookies.get("theme") ?? null,
  }));
  r.sse("/events", () => {
    const s = new SseStream();
    s.send({ event: "ready", data: { ts: Date.now() } });
    return s;
  });
});

@WebSocket("/ws")
export class NotificationsGateway {
  static inject = [];
  @OnOpen()
  onOpen(ctx: SocketContext) {
    ctx.ws.subscribe("alerts");
  }
  @OnMessage()
  onMessage(ctx: SocketContext, msg: string | Uint8Array) {
    ctx.send(msg);
  }
}

export function createDemoHttpModule(pubsub = new MemoryWebSocketPubSub()) {
  return {
    pubsub,
    mod: defineModule({
      name: "HttpDemoRoot",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          timeout: 10_000,
          pool: { maxPerRoute: 128, idleLowWater: 16, idleShrinkMs: 30_000 },
          websocket: { pubsub },
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [OrderRepo, OrdersController, SystemController, NotificationsGateway],
    }),
  };
}

if (import.meta.main) {
  const { mod } = createDemoHttpModule();
  const app = await HttpFactory.create(mod);
  app.enableShutdownHooks();
  const srv = await app.listen(Number(process.env.PORT ?? 3000));
  const client = createHttpClient(ordersContract, { baseUrl: srv.url! });
  console.log("Health:", (await client.healthz()).data);
  console.log("Routes:", app.server.inspectRoutes());
}
