import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  HttpFactory,
  HttpModule,
  OnMessage,
  OnOpen,
  OnUpgrade,
  WebSocket,
  type SocketContext,
  type UpgradeContext,
} from "../index.ts";
import {
  BroadcastChannelWebSocketPubSub,
  MemoryWebSocketPubSub,
  RedisWebSocketPubSub,
  type WebSocketPubSubAdapter,
  type WebSocketPubSubMessage,
} from "../src/ws/pubsub.ts";

@WebSocket("/chat")
class ChatGateway {
  @OnOpen()
  onOpen(ctx: SocketContext) {
    ctx.ws.subscribe("room:1");
  }

  @OnMessage()
  onMessage(ctx: SocketContext, msg: string | Uint8Array) {
    ctx.send(msg);
  }
}

async function createNode(pubsub: WebSocketPubSubAdapter) {
  const app = await HttpFactory.create(
    defineModule({
      name: "ChatNode",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          websocket: { pubsub },
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [ChatGateway],
    }),
    { logger: false },
  );
  const srv = await app.listen(0);
  return { app, srv };
}

test("two HttpServer nodes broadcast text & binary WS topics across MemoryWebSocketPubSub and tear down cleanly", async () => {
  const bus = new MemoryWebSocketPubSub();
  const n1 = await createNode(bus);
  const n2 = await createNode(bus);
  const ws1 = new globalThis.WebSocket(`ws://127.0.0.1:${n1.srv.port}/chat`);
  const ws2 = new globalThis.WebSocket(`ws://127.0.0.1:${n2.srv.port}/chat`);
  ws1.binaryType = "arraybuffer";
  ws2.binaryType = "arraybuffer";
  try {
    await Promise.all([
      new Promise<void>((res, rej) => {
        ws1.onopen = () => res();
        ws1.onerror = rej;
      }),
      new Promise<void>((res, rej) => {
        ws2.onopen = () => res();
        ws2.onerror = rej;
      }),
    ]);

    const got1: (string | Uint8Array)[] = [];
    const got2: (string | Uint8Array)[] = [];
    ws1.onmessage = (e) =>
      got1.push(e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : String(e.data));
    ws2.onmessage = (e) =>
      got2.push(e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : String(e.data));

    const localCount = await n1.app.server.publishAll("room:1", "hello-all");
    expect(localCount).toBeGreaterThan(0);
    await n1.app.server.publishAll("room:1", new Uint8Array([9, 8, 7]));
    await Bun.sleep(40);
    expect(got1[0]).toBe("hello-all");
    expect(got2[0]).toBe("hello-all");
    expect([...(got1[1] as Uint8Array)]).toEqual([9, 8, 7]);
    expect([...(got2[1] as Uint8Array)]).toEqual([9, 8, 7]);

    // Closing node 2 unsubscribes it cleanly; node 1 continues publishing without error
    ws2.close();
    await n2.app.close();
    await n1.app.server.publishAll("room:1", "after-close");
    await Bun.sleep(30);
    expect(got1[2]).toBe("after-close");
  } finally {
    ws1.close();
    await n1.app.close();
    bus.close();
  }
});

test("HttpModule validates websocket option and isolates failing pubsub.publish()", async () => {
  await expect(
    HttpFactory.create(
      defineModule({
        name: "BadWsOpt",
        imports: [
          HttpModule.forRoot({
            websocket: { invalidKey: true } as never,
          }),
        ],
      }),
      { logger: false },
    ),
  ).rejects.toThrow(/unknown option "invalidKey"/);

  await expect(
    HttpFactory.create(
      defineModule({
        name: "BadPubSub",
        imports: [
          HttpModule.forRoot({
            websocket: { pubsub: {} as WebSocketPubSubAdapter },
          }),
        ],
      }),
      { logger: false },
    ),
  ).rejects.toThrow(/publish\(\) and subscribe\(\)/);

  const failingBus: WebSocketPubSubAdapter = {
    publish: () => Promise.reject(new Error("bus-down")),
    subscribe: () => () => {},
  };
  const node = await createNode(failingBus);
  const ws = new globalThis.WebSocket(`ws://127.0.0.1:${node.srv.port}/chat`);
  try {
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = rej;
    });
    const got: string[] = [];
    ws.onmessage = (e) => got.push(String(e.data));
    node.app.server.publish("room:1", "local-ok");
    await Bun.sleep(40);
    expect(got).toEqual(["local-ok"]);
  } finally {
    ws.close();
    await node.app.close();
  }
});

test("RedisWebSocketPubSub round-trips payloads, ignores malformed JSON, and ref-counts unsubscribe", async () => {
  let listener: ((message: string, channel: string) => void) | undefined;
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const pub = {
    async publish(channel: string, message: string) {
      listener?.(message, channel);
      return 1;
    },
  };
  const sub = {
    async subscribe(_channel: string, fn: (message: string, channel: string) => void) {
      subscribeCalls++;
      listener = fn;
    },
    async unsubscribe() {
      unsubscribeCalls++;
      listener = undefined;
    },
  };

  const adapter = new RedisWebSocketPubSub(pub, sub, { channel: "test:ws" });
  const receivedA: WebSocketPubSubMessage[] = [];
  const receivedB: WebSocketPubSubMessage[] = [];
  const offA = await adapter.subscribe((msg) => receivedA.push(msg));
  const offB = await adapter.subscribe((msg) => receivedB.push(msg));
  expect(subscribeCalls).toBe(1);

  listener?.("{not-valid-json", "test:ws");
  await adapter.publish({ origin: "a", topic: "room", payload: "hi" });
  await adapter.publish({ origin: "a", topic: "bin", payload: new Uint8Array([1, 2, 3]) });

  expect(receivedA.length).toBe(2);
  expect(receivedB.length).toBe(2);
  expect(receivedA[0]).toEqual({ origin: "a", topic: "room", payload: "hi" });
  expect([...(receivedA[1]?.payload as Uint8Array)]).toEqual([1, 2, 3]);

  await offA();
  expect(unsubscribeCalls).toBe(0);
  await offB();
  expect(unsubscribeCalls).toBe(1);
});

test("BroadcastChannelWebSocketPubSub delivers cross-instance messages", async () => {
  const ch = `sunx-test-${crypto.randomUUID()}`;
  const a = new BroadcastChannelWebSocketPubSub(ch);
  const b = new BroadcastChannelWebSocketPubSub(ch);
  try {
    const got: WebSocketPubSubMessage[] = [];
    b.subscribe((m) => got.push(m));
    a.publish({ origin: "n1", topic: "t", payload: "bc-msg" });
    await Bun.sleep(20);
    expect(got).toEqual([{ origin: "n1", topic: "t", payload: "bc-msg" }]);
  } finally {
    a.close();
    b.close();
  }
});

test("dynamic @WebSocket('/ws/rooms/:roomId/users/:userId') exposes decoded ctx.params in @OnUpgrade, @OnOpen, and @OnMessage", async () => {
  let upgradeParams: Readonly<Record<string, string>> | undefined;

  @WebSocket("/ws/rooms/:roomId/users/:userId")
  class RoomUserGateway {
    @OnUpgrade()
    onUpgrade(ctx: UpgradeContext<{ readonly roomId: string; readonly userId: string }>) {
      upgradeParams = ctx.params;
      return { allow: true, data: { tag: `${ctx.params.roomId}:${ctx.params.userId}` } };
    }

    @OnOpen()
    onOpen(
      ctx: SocketContext<
        { readonly tag: string },
        { readonly roomId: string; readonly userId: string }
      >,
    ) {
      ctx.send(JSON.stringify({ kind: "open", params: ctx.params, tag: ctx.data.tag }));
    }

    @OnMessage()
    onMessage(
      ctx: SocketContext<
        { readonly tag: string },
        { readonly roomId: string; readonly userId: string }
      >,
      msg: string | Uint8Array,
    ) {
      ctx.send(JSON.stringify({ kind: "msg", room: ctx.params.roomId, msg: String(msg) }));
    }
  }

  const app = await HttpFactory.create(
    defineModule({
      name: "DynWsParamsRoot",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [RoomUserGateway],
    }),
    { logger: false },
  );
  const srv = await app.listen(0);
  const ws = new globalThis.WebSocket(`ws://127.0.0.1:${srv.port}/ws/rooms/room%20alpha/users/u-9`);
  try {
    const msgs: unknown[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = (e) => {
        msgs.push(JSON.parse(String(e.data)));
        if (msgs.length === 1) ws.send("ping");
        if (msgs.length === 2) resolve();
      };
      ws.onerror = reject;
    });

    expect(upgradeParams).toEqual({ roomId: "room alpha", userId: "u-9" });
    expect(msgs).toEqual([
      { kind: "open", params: { roomId: "room alpha", userId: "u-9" }, tag: "room alpha:u-9" },
      { kind: "msg", room: "room alpha", msg: "ping" },
    ]);
  } finally {
    ws.close();
    await app.close();
  }
});
