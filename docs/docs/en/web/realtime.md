# SSE & WebSocket

`@sunx/http` natively supports two long-lived realtime transports: unidirectional **Server-Sent Events (`@Sse`)** and Bun-native bidirectional **WebSocket Gateways (`@Gateway`)**. Both are exempt from standard HTTP request timeouts and integrate directly with request/connection DI scopes and graceful shutdown draining.

## Server-Sent Events (`@Sse`)

`@Sse(path?, schemas?)` declares a `GET` SSE route with a fixed `200` status code. It supports the same middleware stack, input validation (`params`, `query`, `headers`), and `responseHeaders` as regular HTTP routes.

An `@Sse` handler may return any of three types:
1. **`AsyncIterable<SseEvent>` (recommended)**: Write an `async *` generator; the framework wraps it automatically with `SseStream.from()`.
2. **`SseStream`**: Manually push events, comments, and attach `onClose` cleanup hooks.
3. **`Response`**: Full manual response control.

### Pattern 1: Async Generator (`AsyncIterable<SseEvent>`)

```ts
import { Controller, Sse, defineRouteSchemas, type Input, type SseEvent } from "@sunx/http";
import { z } from "zod";

const streamSchema = defineRouteSchemas({
  query: z.object({
    channel: z.string().default("general"),
  }),
});

@Controller("/events")
export class EventsController {
  @Sse("/feed", streamSchema)
  async *feed(input: Input<typeof streamSchema>): AsyncIterable<SseEvent> {
    // Support resume-on-reconnect via the standard Last-Event-ID header
    const lastId = Number(input.headers.get("last-event-id") ?? "0");
    let seq = Number.isFinite(lastId) ? lastId : 0;

    try {
      while (!input.signal.aborted) {
        seq += 1;
        yield {
          id: String(seq),
          event: "message",
          retry: 3_000,
          data: { channel: input.query.channel, seq, ts: Date.now() },
        };
        await Bun.sleep(1_000);
      }
    } finally {
      // SseStream.from() reliably calls iterator.return() on disconnect, close, or server drain
      console.log(`SSE feed closed for channel=${input.query.channel}`);
    }
  }
}
```

### Pattern 2: Manual `SseStream` and `SseStream.from()`

When subscribing to an event bus, Redis Pub/Sub, or customizing heartbeat intervals, construct `SseStream` directly or call `SseStream.from(iterable, options)`:

```ts
import { Controller, Sse, SseStream, type Input } from "@sunx/http";

@Controller("/notifications")
export class NotificationsController {
  constructor(private readonly bus: NotificationBus) {}

  @Sse("/stream")
  stream(input: Input): SseStream {
    const stream = new SseStream({ heartbeatMs: 15_000 });
    const resumeFrom = input.headers.get("last-event-id");

    // Replay missed events after client reconnection
    if (resumeFrom) {
      for (const missed of this.bus.since(resumeFrom)) {
        stream.send({ id: missed.id, event: "notification", data: missed.payload });
      }
    }

    const unsubscribe = this.bus.subscribe((item) => {
      stream.send({ id: item.id, event: "notification", data: item.payload });
    });

    // Synchronously clean up when client disconnects, stream closes, or server drains
    stream.onClose(() => {
      unsubscribe();
    });

    return stream;
  }
}
```

### `SseStream` Semantics, Heartbeats & Backpressure

| Capability | Behavior |
| --- | --- |
| **Strict frame encoding** | Rejects CR/LF/NUL in `id`, CR/LF in `event`, and negative/non-integer `retry`. Multi-line strings split on `\r\n`/`\r`/`\n` into separate `data:` lines; non-strings serialize via `JSON.stringify` |
| **Initial comment & heartbeat** | Enqueues `: \n\n` immediately on construction so proxies confirm stream establishment; sends reusable constant heartbeat frames every `15_000ms` by default (`heartbeatMs: 0` disables) |
| **Backpressure & leak-free cancel** | `SseStream.from()` pauses pulling whenever `controller.desiredSize <= 0`. Uses a single-slot cancel wake mechanism instead of repeated `Promise.race` chains, unblocking backpressure and invoking `iterator.return()` immediately on close |
| **`Last-Event-ID`** | Read reconnecting clients' ID via `input.headers.get("last-event-id")`; inspect the last sent ID on the server via `stream.lastEventId` |
| **Deferred scope disposal** | An `@Sse` route's `input.scope` stays alive past handler return and disposes automatically when `stream.onClose` fires |

## WebSocket Gateways (`@Gateway`)

`@Gateway(path)` registers a standard class Provider as a WebSocket endpoint with full constructor DI and default app-wide auto-discovery. Gateway paths are checked at startup against all HTTP routes and other gateways, throwing `HttpDefinitionError` on collision.

### Lifecycle Decorators

Each event decorator may be used at most once per gateway, and a gateway must declare at least one handler:

| Decorator | Signature | Description |
| --- | --- | --- |
| `@OnUpgrade()` | `(ctx: UpgradeContext) => UpgradeResult` | HTTP handshake gate for authentication and attaching per-connection data |
| `@OnOpen()` | `(ctx: SocketContext) => void \| Promise<void>` | Fires once the WebSocket connection is open |
| `@OnMessage()` | `(ctx: SocketContext, data: string \| Uint8Array) => void \| Promise<void>` | Fires on incoming text (`string`) or binary (`Uint8Array`) messages |
| `@OnClose()` | `(ctx: SocketContext, code: number, reason: string) => void \| Promise<void>` | Fires when the socket closes; async handlers complete before connection scope disposal |
| `@OnPing()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | Fires on client Ping control frames |
| `@OnPong()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | Fires on client Pong control frames |

### `@OnUpgrade` Authentication & `SocketContext.data` Forwarding

`@OnUpgrade` receives `UpgradeContext` (`request`, `gateway`, `path`, `headers`, plus lazily parsed `query`, `cookies`, and `trustedProxies`-aware `ip`) and controls both admission and initial connection metadata:

| `@OnUpgrade` Return Value | Runtime Behavior |
| --- | --- |
| `true` or `undefined` | Allows upgrade; `ctx.data` is a frozen empty object `{}` |
| `{ allow: true, data: { ... } }` | Allows upgrade and forwards a shallow-frozen copy of `data` to `SocketContext.data` |
| `false` or `{ allow: false }` | Rejects upgrade with `403 Forbidden` |
| `Response` instance | Sends that exact `Response` (e.g. `401 Unauthorized` with custom headers) |
| Thrown error | Logs `event: "http.ws.upgradeRejected"` and returns `500 Upgrade failed` |

### Complete Chat Gateway Example

```ts
import {
  Gateway,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  createStateKey,
  type SocketContext,
  type UpgradeContext,
  type UpgradeResult,
} from "@sunx/http";

const JOINED_AT = createStateKey<number>("ws:joinedAt");
const CURRENT_ROOM = createStateKey<string>("ws:room");

@Gateway("/ws/chat")
export class ChatGateway {
  constructor(private readonly auth: AuthService) {}

  @OnUpgrade()
  async upgrade(ctx: UpgradeContext): Promise<UpgradeResult<{ userId: string }>> {
    const token =
      ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      ctx.query.get("token") ??
      ctx.cookies.get("session");

    const session = token ? await this.auth.verify(token) : null;
    if (!session) {
      return new Response("Unauthorized", { status: 401 });
    }

    // Forward authenticated identity into SocketContext.data for all lifecycle events
    return {
      allow: true,
      data: {
        userId: session.userId,
        username: session.username,
        room: url.searchParams.get("room") ?? "lobby",
      },
    };
  }

  @OnOpen()
  open(ctx: SocketContext) {
    const room = String(ctx.data.room);
    ctx.set(JOINED_AT, Date.now());
    ctx.set(CURRENT_ROOM, room);

    // Subscribe via Bun's native ServerWebSocket pub/sub
    ctx.ws.subscribe(`room:${room}`);
    ctx.send(JSON.stringify({ type: "welcome", room, user: ctx.data.username }));
    ctx.ws.publish(
      `room:${room}`,
      JSON.stringify({ type: "joined", user: ctx.data.username }),
    );
  }

  @OnMessage()
  async message(ctx: SocketContext, payload: string | Uint8Array) {
    if (typeof payload !== "string") return;

    const room = ctx.get(CURRENT_ROOM) ?? "lobby";
    const msg = JSON.parse(payload) as { action?: string; room?: string; text?: string };

    if (msg.action === "switch" && msg.room) {
      ctx.ws.unsubscribe(`room:${room}`);
      ctx.ws.subscribe(`room:${msg.room}`);
      ctx.set(CURRENT_ROOM, msg.room);
      return;
    }

    // Publish to other subscribers in the same room
    ctx.ws.publish(
      `room:${room}`,
      JSON.stringify({
        type: "chat",
        from: ctx.data.username,
        text: msg.text ?? "",
      }),
    );
  }

  @OnClose()
  async close(ctx: SocketContext, code: number, reason: string) {
    const room = ctx.get(CURRENT_ROOM);
    if (room) {
      ctx.ws.unsubscribe(`room:${room}`);
      ctx.ws.publish(
        `room:${room}`,
        JSON.stringify({ type: "left", user: ctx.data.username, code, reason }),
      );
    }
    // ctx.scope and ctx.signal remain active while async @OnClose runs;
    // once it settles, the framework aborts ctx.signal and disposes ctx.scope automatically
  }
}
```

### `SocketContext` Reference

Every WebSocket connection receives its own isolated `SocketContext`:

| Member | Type | Description |
| --- | --- | --- |
| `ctx.ws` | `ServerWebSocket<Data>` | Underlying Bun native WebSocket exposing `ctx.ws.subscribe(topic)`, `ctx.ws.unsubscribe(topic)`, and `ctx.ws.publish(topic, data)` |
| `ctx.send(data)` | `(string \| Uint8Array \| ArrayBuffer) => void` | Sends a text or binary frame to this connection |
| `ctx.close(code?, reason?)` | `(number?, string?) => void` | Closes the connection (default code `1000`) |
| `ctx.data` | `Readonly<Record<string, unknown>>` | Frozen read-only data forwarded from `@OnUpgrade`'s `{ allow: true, data }` |
| `ctx.state` / `ctx.get(key)` / `ctx.set(key, val)` | `Map<symbol, unknown>` / typed accessors | Lazy per-connection mutable state using `createStateKey<T>()` |
| `ctx.scope` | `ScopeContext` | Lazy `"custom"` DI scope with the gateway module's visibility; automatically disposed after `@OnClose` finishes |
| `ctx.signal` | `AbortSignal` | Lazy cancellation signal aborted when the connection closes and disposes |
| `ctx.gateway` / `ctx.path` | `string` | Gateway name and normalized mount path |

## Broadcasting From HTTP Routes (`app.publish()` / `server.publish()`)

Because `HttpModule` exports `HttpServer`, any HTTP controller, queue worker, or scheduled job can inject `HttpServer` (or call `app.publish()` from the entrypoint) to broadcast directly to Bun WebSocket topics:

```ts
import { Controller, HttpServer, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { z } from "zod";

const announceSchema = defineRouteSchemas({
  params: z.object({ room: z.string().min(1) }),
  body: z.object({ text: z.string().min(1) }),
});

@Controller("/rooms")
export class RoomsController {
  // HttpServer is exported by HttpModule and directly injectable
  constructor(private readonly server: HttpServer) {}

  @Post("/:room/announce", announceSchema)
  announce(input: Input<typeof announceSchema, "/:room/announce">) {
    const bytesSent = this.server.publish(
      `room:${input.params.room}`,
      JSON.stringify({ type: "announcement", text: input.body.text }),
    );
    return { deliveredBytes: bytesSent };
  }
}
```

Outside DI classes (for example in top-level bootstrap code or event listeners), call `app.publish(topic, data, compress?)`, which forwards to `server.publish()` and returns `0` if the server is not listening.

## Graceful Stream and WebSocket Draining

When the server enters `draining` (via `SIGTERM`, `app.drain()`, or `app.close()`):

1. **New connections rejected**: New HTTP/SSE requests receive `503`, and WebSocket upgrades double-check drain state both **before and after** async `@OnUpgrade`, returning `503` if draining.
2. **Long-lived connections closed cleanly after in-flight HTTP settles**:
   - Every active `SseStream` has its `ctx.signal` aborted and `stream.close()` called, firing user `onClose` callbacks and disposing deferred request scopes.
   - Every active WebSocket is closed with code `1001` (`"server shutting down"`), and the server waits for all async `@OnClose` handlers and their `ctx.scope.dispose()` calls to complete.
3. **Timeout safeguard**: If `shutdown.timeout` elapses, remaining connections are force-closed, all signals are aborted, remaining scopes are disposed, and `HttpShutdownTimeoutError` is thrown so shutdown never hangs indefinitely.
