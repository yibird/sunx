import { afterEach, expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  type Application,
  type ProviderLike,
  type Logger,
} from "@sunxjs/core";
import {
  Controller,
  defineController,
  ManagedStream,
  HttpFactory,
  WebSocket as WebSocketEndpoint,
  HttpModule,
  HttpServer,
  OnClose,
  OnMessage,
  OnOpen,
  OnPing,
  OnPong,
  OnUpgrade,
  Sse,
  SseStream,
  type HttpContext,
  type SocketContext,
} from "../index.ts";
import { localMetadata } from "./support.ts";

const apps: Application[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

let activeStream: SseStream | undefined;

@Controller("/stream")
class StreamController {
  @Sse("/events")
  events(): SseStream {
    const stream = new SseStream({ heartbeat: 0 });
    activeStream = stream;
    stream.send({ id: "1", event: "tick", data: { tick: 1 } });
    return stream;
  }

  @Sse("/generated")
  async *generated(): AsyncIterable<{ data: string }> {
    yield { data: "one" };
    yield { data: "two" };
  }
}
localMetadata(StreamController);

@WebSocketEndpoint("/chat")
class ChatGateway {
  opened = 0;

  @OnUpgrade()
  upgrade(ctx: { request: Request }) {
    const reject = ctx.request.headers.get("x-reject");
    if (reject === "1") return new Response("no", { status: 401 });
    if (reject === "2") throw new Error("upgrade boom");
    if (reject === "3") return false;
    return true;
  }

  @OnOpen()
  open(): void {
    this.opened++;
  }

  @OnMessage()
  message(ctx: { send(data: string): void }, data: string): void {
    ctx.send(`echo:${data}`);
  }
}
localMetadata(ChatGateway);

const SOCKET_VALUE = createToken<{ id: number }>("socket-value");
const OPENED = Symbol("opened");
let openedSockets = 0;
let socketIds = 0;
let closedSocket: { code: number; reason: string } | undefined;

@WebSocketEndpoint("/scoped")
class ScopedGateway {
  @OnOpen()
  open(ctx: SocketContext): void {
    openedSockets++;
    ctx.state.set(OPENED, true);
  }

  @OnMessage()
  async message(ctx: SocketContext, data: string | Uint8Array): Promise<void> {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (text === "ping-me") {
      ctx.ws.ping("check");
      return;
    }
    if (text === "close") {
      ctx.close(4_000, "bye");
      return;
    }
    if (text === "throw") {
      throw new Error("handler failed");
    }
    const first = await ctx.scope.resolve(SOCKET_VALUE);
    const second = await ctx.scope.resolve(SOCKET_VALUE);
    ctx.send(
      JSON.stringify({
        id: first.id,
        same: first === second,
        opened: ctx.state.get(OPENED),
        aborted: ctx.signal.aborted,
        gateway: ctx.gateway,
        path: ctx.path,
      }),
    );
  }

  @OnPing()
  ping(ctx: SocketContext, data: Uint8Array): void {
    ctx.send(`ping:${new TextDecoder().decode(data)}`);
  }

  @OnPong()
  pong(ctx: SocketContext, data: Uint8Array): void {
    ctx.send(`pong:${new TextDecoder().decode(data)}`);
  }

  @OnClose()
  close(_ctx: SocketContext, code: number, reason: string): void {
    closedSocket = { code, reason };
  }
}
localMetadata(ScopedGateway);

function start(controller: object, gateway?: object, extraProviders: readonly ProviderLike[] = []) {
  const providers: object[] = [controller];
  if (gateway) providers.push(gateway);
  const feature = defineModule({
    name: "Streams",
    providers: [...providers, ...extraProviders] as never,
  });
  const http = HttpModule.forRoot({
    controllers: [{ controller: controller as never, module: feature }],
    ...(gateway ? { gateways: [{ gateway: gateway as never, module: feature }] } : {}),
    server: { port: 0 },
  });
  const app = createApp({ name: "Root", imports: [feature, http] });
  apps.push(app);
  return { app, feature, http };
}

async function startServer(
  controller: object,
  gateway?: object,
  extraProviders: readonly ProviderLike[] = [],
) {
  const setup = start(controller, gateway, extraProviders);
  await setup.app.init();
  await setup.app.start();
  return { ...setup, server: setup.app.get(HttpServer) };
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
    ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
  });
}

async function openSocket(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
  });
  return ws;
}

async function closeSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((resolve) => {
    ws.addEventListener("close", () => resolve(), { once: true });
    setTimeout(resolve, 500);
  });
  ws.close();
  await closed;
}

test("serves SSE streams with headers and events and closes them on request cancel", async () => {
  const { server } = await startServer(StreamController);
  const response = await fetch(`${server.url!}/stream/events`);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  let text = "";
  const decoder = new TextDecoder();
  while (!text.includes('data: {"tick":1}')) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  expect(text).toContain("id: 1");
  expect(text).toContain("event: tick");
  await reader.cancel();
  for (let attempt = 0; attempt < 50 && !activeStream?.closed; attempt++) await Bun.sleep(10);
  expect(activeStream?.closed).toBe(true);
});

test("serves an AsyncIterable SSE route", async () => {
  const { server } = await startServer(StreamController);
  const response = await fetch(`${server.url!}/stream/generated`);
  const text = await response.text();
  expect(text).toContain("data: one");
  expect(text).toContain("data: two");
});

test("upgrades WebSocket gateways and dispatches messages", async () => {
  const { server } = await startServer(StreamController, ChatGateway);
  expect(server.gatewayPaths).toEqual(["/chat"]);
  const ws = new WebSocket(`${server.url!.replace(/\/$/, "").replace(/^http/, "ws")}/chat`);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
    });
    ws.send("hello");
    const echoed = await new Promise<string>((resolve, reject) => {
      ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
      ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
    });
    expect(echoed).toBe("echo:hello");
  } finally {
    ws.close();
    await new Promise<void>((resolve) => {
      ws.addEventListener("close", () => resolve(), { once: true });
      setTimeout(resolve, 500);
    });
  }
});

test("allows upgrade hooks to reject a WebSocket", async () => {
  const { server } = await startServer(StreamController, ChatGateway);
  const response = await fetch(`${server.url!}/chat`, { headers: { "x-reject": "1" } });
  expect(response.status).toBe(401);
  expect(await response.text()).toBe("no");

  const thrown = await fetch(`${server.url!}/chat`, { headers: { "x-reject": "2" } });
  expect(thrown.status).toBe(500);
  expect(await thrown.text()).toBe("Upgrade failed");

  const denied = await fetch(`${server.url!}/chat`, { headers: { "x-reject": "3" } });
  expect(denied.status).toBe(403);
  expect(await denied.text()).toBe("Forbidden");
});

test("gateway contexts expose state, module scopes, ping/pong and close hooks", async () => {
  openedSockets = 0;
  socketIds = 0;
  closedSocket = undefined;
  const { server } = await startServer(StreamController, ScopedGateway, [
    { provide: SOCKET_VALUE, scope: "scoped", useFactory: () => ({ id: ++socketIds }) },
  ]);
  const base = `${server.url!.replace(/\/$/, "").replace(/^http/, "ws")}/scoped`;
  const first = await openSocket(base);
  const second = await openSocket(base);

  const firstMessage = nextMessage(first);
  first.send("who");
  const firstInfo = JSON.parse(await firstMessage);
  const secondMessage = nextMessage(second);
  second.send("who");
  const secondInfo = JSON.parse(await secondMessage);
  expect(openedSockets).toBe(2);
  expect(firstInfo).toEqual({
    id: 1,
    same: true,
    opened: true,
    aborted: false,
    gateway: "ScopedGateway",
    path: "/scoped",
  });
  expect(secondInfo.id).toBe(2);
  expect(secondInfo.same).toBe(true);

  const pong = nextMessage(first);
  first.send("ping-me");
  expect(await pong).toBe("pong:check");

  const ping = nextMessage(first);
  first.ping("check");
  expect(await ping).toBe("ping:check");

  first.send("throw");
  await Bun.sleep(20);
  const afterFailure = nextMessage(first);
  first.send("who");
  expect(JSON.parse(await afterFailure).aborted).toBe(false);

  const closed = new Promise<CloseEvent>((resolve) => {
    first.addEventListener("close", (event) => resolve(event as CloseEvent), { once: true });
  });
  first.send("close");
  const closeEvent = await closed;
  expect(closeEvent.code).toBe(4_000);
  expect(closeEvent.reason).toBe("bye");
  for (let attempt = 0; attempt < 50 && !closedSocket; attempt++) await Bun.sleep(10);
  const observed: unknown = closedSocket;
  expect(observed).toEqual({ code: 4_000, reason: "bye" });

  await closeSocket(second);
});

test("drain closes an open SSE stream", async () => {
  const { app, server } = await startServer(StreamController);
  const response = await fetch(`${server.url!}/stream/events`);
  const reader = response.body!.getReader();
  await reader.read();
  await app.stop();
  const closed = await Promise.race([
    reader.read().then((result) => result.done),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
  ]);
  expect(closed).toBe(true);
  await app.close();
});

test("drain aborts input.signal for @Sse async generator routes", async () => {
  let sawAbort = false;
  let generatorFinalized = false;
  const startedGen = Promise.withResolvers<void>();

  @Controller("/sse-drain")
  class SseDrainController {
    @Sse("/watch")
    async *watch(input: HttpContext): AsyncIterable<{ data: string }> {
      try {
        yield { data: "ready" };
        startedGen.resolve();
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) {
            sawAbort = true;
            resolve();
            return;
          }
          input.signal.addEventListener(
            "abort",
            () => {
              sawAbort = true;
              resolve();
            },
            { once: true },
          );
        });
      } finally {
        generatorFinalized = true;
      }
    }
  }
  localMetadata(SseDrainController);

  const { app, server } = await startServer(SseDrainController);
  const response = await fetch(`${server.url!}/sse-drain/watch`);
  const reader = response.body!.getReader();
  await reader.read();
  await startedGen.promise;

  await app.stop();
  for (let i = 0; i < 50 && (!sawAbort || !generatorFinalized); i++) await Bun.sleep(10);
  expect(sawAbort).toBe(true);
  expect(generatorFinalized).toBe(true);
  await reader.cancel().catch(() => undefined);
  await app.close();
});

test("async @OnClose keeps ctx.scope and ctx.signal alive until handler completes", async () => {
  const WS_SCOPED = createToken<{ tag: string }>("ws-async-close-scoped");
  let scopeDisposed = false;
  let signalAbortedDuringClose: boolean | undefined;
  let resolvedDuringClose: string | undefined;
  let disposedDuringClose: boolean | undefined;
  const closeFinished = Promise.withResolvers<void>();

  @WebSocketEndpoint("/async-close")
  class AsyncCloseGateway {
    @OnClose()
    async onClose(ctx: SocketContext): Promise<void> {
      await Bun.sleep(25);
      signalAbortedDuringClose = ctx.signal.aborted;
      disposedDuringClose = scopeDisposed;
      const value = await ctx.scope.resolve(WS_SCOPED);
      resolvedDuringClose = value.tag;
      closeFinished.resolve();
    }
  }
  localMetadata(AsyncCloseGateway);

  const { server } = await startServer(StreamController, AsyncCloseGateway, [
    {
      provide: WS_SCOPED,
      scope: "scoped",
      useFactory: () => ({
        tag: "alive",
        dispose() {
          scopeDisposed = true;
        },
      }),
    },
  ]);

  const ws = await openSocket(
    `${server.url!.replace(/\/$/, "").replace(/^http/, "ws")}/async-close`,
  );
  await closeSocket(ws);
  await closeFinished.promise;
  for (let i = 0; i < 50 && !scopeDisposed; i++) await Bun.sleep(10);

  expect(signalAbortedDuringClose).toBe(false);
  expect(disposedDuringClose).toBe(false);
  expect(resolvedDuringClose).toBe("alive");
  expect(scopeDisposed).toBe(true);
});

test("gateway handles non-WS HTTP 400, binary frames, sync handler errors, drain while connected, and idle drain", async () => {
  const receivedBinary: number[][] = [];
  let drainCloseFinished = false;
  let drainStarted = false;

  @WebSocketEndpoint("/ws-edge")
  class EdgeGateway {
    @OnMessage()
    onMessage(ctx: SocketContext, payload: string | Uint8Array): void {
      if (payload instanceof Uint8Array) {
        receivedBinary.push([...payload]);
        ctx.send("bin-ok");
        return;
      }
      if (payload === "sync-throw") throw new Error("sync ws error");
    }

    @OnClose()
    async onClose(): Promise<void> {
      if (drainStarted) {
        await Bun.sleep(20);
        drainCloseFinished = true;
      }
    }
  }
  localMetadata(EdgeGateway);

  // 未监听状态下直接调用 drain() 为安全空操作
  const idleMod = defineModule({ name: "IdleHttp" });
  const idleApp = createApp(
    defineModule({
      name: "IdleRoot",
      imports: [idleMod, HttpModule.forRoot({ server: { port: 0 } })],
    }),
  );
  await idleApp.init();
  const idleServer = idleApp.get(HttpServer);
  await idleServer.drain();
  expect(idleServer.state).toBe("idle");
  await idleApp.close();

  const { app, server } = await startServer(StreamController, EdgeGateway);
  // 监听中调用 setPort 拒绝
  expect(() => (server as unknown as { setPort(port: number): void }).setPort(1234)).toThrow();

  // 普通 HTTP GET 请求 WebSocket 网关返回 400
  const plainHttp = await fetch(`${server.url!}/ws-edge`);
  expect(plainHttp.status).toBe(400);

  const ws = await openSocket(`${server.url!.replace(/\/$/, "").replace(/^http/, "ws")}/ws-edge`);
  const ack = nextMessage(ws);
  ws.send(new Uint8Array([7, 8, 9]));
  expect(await ack).toBe("bin-ok");
  expect(receivedBinary).toEqual([[7, 8, 9]]);

  // 同步抛错被捕获隔离，连接不断开
  ws.send("sync-throw");
  await Bun.sleep(15);

  // 带活跃 WS 连接执行优雅 drain，等待异步 @OnClose 清理完成
  drainStarted = true;
  await server.drain();
  expect(drainCloseFinished).toBe(true);
  expect(server.state).toBe("stopped");
  await app.close();

  // WS 连接作用域 dispose() 失败时记录日志但不崩溃
  const BAD_WS_SCOPED = createToken<object>("bad-ws-scoped");
  const wsClosed = Promise.withResolvers<void>();
  @WebSocketEndpoint("/ws-bad-dispose")
  class BadDisposeGateway {
    @OnOpen()
    async onOpen(ctx: SocketContext): Promise<void> {
      await ctx.scope.resolve(BAD_WS_SCOPED);
    }
    @OnClose()
    onClose(): void {
      wsClosed.resolve();
    }
  }
  localMetadata(BadDisposeGateway);
  const { server: badServer } = await startServer(StreamController, BadDisposeGateway, [
    {
      provide: BAD_WS_SCOPED,
      scope: "scoped",
      useFactory: () => ({
        dispose() {
          throw new Error("ws dispose boom");
        },
      }),
    },
  ]);
  const badWs = await openSocket(
    `${badServer.url!.replace(/\/$/, "").replace(/^http/, "ws")}/ws-bad-dispose`,
  );
  await Bun.sleep(15);
  await closeSocket(badWs);
  await wsClosed.promise;
  await Bun.sleep(15);
});

function streamFixture() {
  const events: unknown[] = [];
  const logger: Logger = {
    level: "error",
    debug() {},
    info() {},
    warn() {},
    error(_message, cause, data) {
      events.push([data?.event, data?.kind, cause]);
    },
    child() {
      return logger;
    },
  };
  const releases: string[] = [];
  const lease = {
    provide: "stream-lease",
    scope: "scoped" as const,
    useFactory: () => ({
      dispose() {
        releases.push("dispose");
      },
    }),
  };
  const start = (ctrl: ReturnType<typeof defineController>, timeout = 1000) =>
    HttpFactory.create(
      {
        providers: [lease, ctrl],
        imports: [
          HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 }, shutdown: { timeout } }),
        ],
      },
      { logger, banner: false },
    );
  return { start, events, releases };
}

test("managed byte streams pull on demand and keep the scope through EOF", async () => {
  const { start, releases, events } = streamFixture();
  let pulls = 0;
  const ctrl = defineController((r) => {
    r.get("/bytes", async (ctx) => {
      await ctx.scope.resolve("stream-lease");
      return new ManagedStream(
        new ReadableStream<Uint8Array>(
          {
            pull(c) {
              expect(releases).toEqual([]);
              if (++pulls === 1) c.enqueue(new Uint8Array([65]));
              else c.close();
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 202, headers: { "x-bytes": "on" } },
      );
    });
  });
  await using app = await start(ctrl);
  const res = await app.inject("/bytes");
  expect(res.status).toBe(202);
  expect(res.headers.get("x-bytes")).toBe("on");
  expect(pulls).toBe(0);
  expect(releases).toEqual([]);
  expect(await res.text()).toBe("A");
  await app.close();
  expect(pulls).toBe(2);
  expect(releases).toEqual(["dispose"]);
  expect(events).toEqual([]);
});

for (const kind of ["sse", "bytes"]) {
  test(`${kind} producer error is logged once and releases scope`, async () => {
    const { start, releases, events } = streamFixture();
    const failure = new Error("producer stopped");
    const ctrl = defineController((r) => {
      if (kind === "sse")
        r.sse("/", async function* (ctx) {
          await ctx.scope.resolve("stream-lease");
          yield { data: "first" };
          throw failure;
        });
      else
        r.get("/", async (ctx) => {
          await ctx.scope.resolve("stream-lease");
          return new ManagedStream(
            new ReadableStream<Uint8Array>({
              pull() {
                throw failure;
              },
            }),
          );
        });
    });
    await using app = await start(ctrl);
    const res = await app.inject("/");
    expect(res.status).toBe(200);
    if (kind === "sse") expect(await res.text()).toContain("data: first");
    else await expect(res.text()).rejects.toThrow("producer stopped");
    await app.close();
    expect(events).toEqual([["http.stream.producerFailed", kind, failure]]);
    expect(releases).toEqual(["dispose"]);
  });
  test(`${kind} abort without reader cancellation closes the producer once`, async () => {
    const { start, releases, events } = streamFixture();
    let closed = 0;
    const ctrl = defineController((r) => {
      r.get("/", async (ctx) => {
        await ctx.scope.resolve("stream-lease");
        if (kind === "sse") {
          const s = new SseStream({ heartbeat: 0 });
          s.onClose(() => closed++);
          return s;
        }
        return new ManagedStream(
          new ReadableStream<Uint8Array>({
            cancel() {
              closed++;
            },
          }),
        );
      });
    });
    await using app = await start(ctrl);
    const ac = new AbortController();
    const res = await app.inject(new Request("http://localhost/", { signal: ac.signal }));
    ac.abort();
    expect(closed).toBe(1);
    await res.body?.cancel();
    await app.close();
    expect(closed).toBe(1);
    expect(releases).toEqual(["dispose"]);
    expect(events).toEqual([]);
  });
}

test("late managed stream after a 504 is cancelled rather than abandoned", async () => {
  const { start, releases, events } = streamFixture();
  const resume = Promise.withResolvers<void>();
  const ctrl = defineController((r) => {
    r.get("/late", { timeout: 20 }, async (ctx) => {
      await ctx.scope.resolve("stream-lease");
      await resume.promise;
      return new ManagedStream(
        new ReadableStream<Uint8Array>({
          cancel() {
            releases.push("cancel");
          },
        }),
      );
    });
  });
  await using app = await start(ctrl);
  const result = await app.inject("/late");
  resume.resolve();
  expect(result.status).toBe(504);
  await app.close();
  expect(releases).toEqual(["cancel", "dispose"]);
  expect(events).toEqual([]);
});

test("a stalled stream cancellation cannot hold drain beyond the shutdown deadline", async () => {
  const { start, releases } = streamFixture();
  const resume = Promise.withResolvers<void>();
  const ctrl = defineController((r) => {
    r.get("/hang", async (ctx) => {
      await ctx.scope.resolve("stream-lease");
      return new ManagedStream(new ReadableStream<Uint8Array>({ cancel: () => resume.promise }));
    });
  });
  const app = await start(ctrl, 30);
  try {
    await app.inject("/hang");
    await expect(app.close()).rejects.toBeInstanceOf(AggregateError);
    expect(app.server.state).toBe("stopped");
  } finally {
    resume.resolve();
    await app.close().catch(() => undefined);
  }
  expect(releases).toEqual(["dispose"]);
});

test("TCP managed stream forwards a client disconnect to cancel and logs a cleanup failure", async () => {
  const { start, releases, events } = streamFixture();
  const cancelled = Promise.withResolvers<void>();
  const failure = new Error("cancel cleanup");
  const ctrl = defineController((r) => {
    r.get("/bytes", { middleware: [async (_ctx, next) => await next()] }, async (ctx) => {
      await ctx.scope.resolve("stream-lease");
      return new ManagedStream(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(65536));
          },
          async cancel() {
            cancelled.resolve();
            throw failure;
          },
        }),
      );
    });
  });
  await using app = await start(ctrl);
  const s = await app.listen();
  const ac = new AbortController();
  const res = await fetch(new URL("/bytes", s.url!), {
    signal: AbortSignal.any([ac.signal, AbortSignal.timeout(1500)]),
  });
  const reader = res.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  ac.abort();
  await reader.cancel().catch(() => undefined);
  await cancelled.promise;
  await app.close();
  expect(releases).toEqual(["dispose"]);
  expect(events).toEqual([["http.stream.cleanupFailed", "bytes", failure]]);
});

test("drain waits for cancellation of unread managed streams before releasing their scope", async () => {
  const { start, releases, events } = streamFixture();
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const ctrl = defineController((r) => {
    r.get("/", async (ctx) => {
      await ctx.scope.resolve("stream-lease");
      return new ManagedStream(
        new ReadableStream<Uint8Array>({
          async cancel() {
            entered.resolve();
            await resume.promise;
            releases.push("cancel");
          },
        }),
      );
    });
  });
  await using app = await start(ctrl);
  await app.inject("/");
  const draining = app.drain();
  try {
    await entered.promise;
    expect(app.server.draining).toBe(true);
    expect(releases).toEqual([]);
  } finally {
    resume.resolve();
    await draining;
  }
  expect(releases).toEqual(["cancel", "dispose"]);
  expect(events).toEqual([]);
});
