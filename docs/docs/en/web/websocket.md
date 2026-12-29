# WebSocket Endpoints (`@WebSocket`)

`@WebSocket(path)` registers a standard class Provider as a WebSocket endpoint. Like `@Controller`, endpoints support constructor DI and default app-wide auto-discovery; their paths are checked at startup against all HTTP routes and other endpoints, throwing `HttpDefinitionError` on collision.

> The previous `@Gateway` name is still exported as a deprecated alias with identical behavior. New code should use `@WebSocket`.
>
> The decorator shares its name with the runtime global `WebSocket` class. If the same module also opens client connections with `new WebSocket(...)`, import the decorator under an alias: `import { WebSocket as WebSocketEndpoint } from "@sunxjs/http"`.

Every connection owns an isolated `SocketContext`: `data` (read-only data forwarded during the handshake), `state`, `signal`, and a module-scoped DI scope. When the connection closes, the framework aborts `ctx.signal` and disposes `ctx.scope`.

## Declaration and lifecycle decorators

Each event decorator may be used at most once per endpoint class, and a class must declare at least one handler:

| Decorator | Signature | Fires when |
| --- | --- | --- |
| `@OnUpgrade()` | `(ctx: UpgradeContext) => UpgradeResult` | Before the HTTP upgrade handshake; use it for authentication and context forwarding |
| `@OnOpen()` | `(ctx: SocketContext) => void \| Promise<void>` | The WebSocket connection is open |
| `@OnMessage()` | `(ctx: SocketContext, data: string \| Uint8Array) => void \| Promise<void>` | A text or binary message arrives |
| `@OnClose()` | `(ctx: SocketContext, code: number, reason: string) => void \| Promise<void>` | The connection closes; async handlers complete before the connection scope is disposed |
| `@OnPing()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | A client Ping control frame arrives |
| `@OnPong()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | A client Pong control frame arrives |

## `@OnUpgrade` authentication and data forwarding

`@OnUpgrade` receives an `UpgradeContext` with `request`, `gateway`, `path`, `headers`, plus lazily parsed `query`, `cookies`, and a `trustedProxies`-aware `ip`. The return value controls admission and the read-only data forwarded to the connection:

| Return value | Runtime behavior |
| --- | --- |
| `true` or `undefined` | Allows the upgrade; `ctx.data` is a frozen empty object `{}` |
| `{ allow: true, data }` | Allows the upgrade and forwards a shallow-frozen copy of `data` to `SocketContext.data` |
| `false` or `{ allow: false }` | Rejects the upgrade with `403 Forbidden` |
| `Response` instance | Sends that exact response (for example `401 Unauthorized` with custom headers) |
| Thrown error | Logs `event: "http.ws.upgradeRejected"` and returns `500 Upgrade failed` |

## Complete example: chat gateway

```ts
import {
  WebSocket,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  createStateKey,
  type SocketContext,
  type UpgradeContext,
  type UpgradeResult,
} from "@sunxjs/http";

// Typed per-connection state keys
const JOINED_AT = createStateKey<number>("ws:joinedAt");
const CURRENT_ROOM = createStateKey<string>("ws:room");

@WebSocket("/ws/chat")
export class ChatGateway {
  constructor(private readonly auth: AuthService) {}

  @OnUpgrade()
  async upgrade(ctx: UpgradeContext): Promise<UpgradeResult<{ userId: string }>> {
    // Try the Authorization header, a query parameter, then a cookie
    const token =
      ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      ctx.query.get("token") ??
      ctx.cookies.get("session");

    const session = token ? await this.auth.verify(token) : null;
    if (!session) {
      return new Response("Unauthorized", { status: 401 });
    }

    // Forward the authenticated identity to every subsequent socket event
    return {
      allow: true,
      data: {
        userId: session.userId,
        username: session.username,
        room: ctx.query.get("room") ?? "lobby",
      },
    };
  }

  @OnOpen()
  open(ctx: SocketContext) {
    const room = String(ctx.data.room);
    ctx.set(JOINED_AT, Date.now());
    ctx.set(CURRENT_ROOM, room);

    // Subscribe to the room topic via Bun's native ServerWebSocket pub/sub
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

    // Switch rooms: unsubscribe from the old topic and subscribe to the new one
    if (msg.action === "switch" && msg.room) {
      ctx.ws.unsubscribe(`room:${room}`);
      ctx.ws.subscribe(`room:${msg.room}`);
      ctx.set(CURRENT_ROOM, msg.room);
      return;
    }

    // Broadcast to other subscribers of the same room topic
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
    // ctx.scope and ctx.signal remain valid while async @OnClose runs;
    // the framework aborts ctx.signal and disposes ctx.scope after it returns
  }
}
```

## `SocketContext` reference

| Member | Type | Description |
| --- | --- | --- |
| `ctx.ws` | `ServerWebSocket<Data>` | Underlying Bun WebSocket with native `subscribe`, `unsubscribe`, and `publish` |
| `ctx.send(data)` | `(string \| Uint8Array \| ArrayBuffer) => void` | Sends a text or binary frame to this connection |
| `ctx.close(code?, reason?)` | `(number?, string?) => void` | Closes the connection (default code `1000`) |
| `ctx.data` | `Readonly<Record<string, unknown>>` | Frozen read-only data forwarded by `@OnUpgrade` |
| `ctx.state` | `ContextStateMap` | Lazy per-connection mutable state map (typed for `StateKey<T>`, also supports plain `symbol` keys) |
| `ctx.get(key)` | `<T>(key: StateKey<T>) => T \| undefined` | Reads a typed connection state value created via `createStateKey<T>()` |
| `ctx.has(key)` | `<T>(key: StateKey<T>) => boolean` | Returns whether the given state key is set |
| `ctx.set(key, value)` | `<T>(key: StateKey<T>, value: NoInfer<T>) => void` | Sets a typed connection state value (lazily initializes `state` on first write) |
| `ctx.delete(key)` | `<T>(key: StateKey<T>) => boolean` | Deletes the given state key and returns whether it existed |
| `ctx.scope` | `ScopeContext` | Lazy `"custom"` DI scope with the gateway module's visibility; disposed after `@OnClose` completes |
| `ctx.signal` | `AbortSignal` | Aborted when the connection closes and is disposed; use it to cancel downstream work |
| `ctx.gateway` | `string` | Endpoint class name |
| `ctx.path` | `string` | Normalized mount path |

## Publishing to topics from HTTP routes

`HttpModule` exports `HttpServer`, so any HTTP controller, queue consumer, or scheduled job can inject it to push messages to WebSocket clients subscribed to a topic:

```ts
import { Controller, HttpServer, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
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
  announce(ctx: RouteContext<typeof announceSchema, "/:room/announce">) {
    // Returns the number of bytes sent; 0 when there are no subscribers
    const bytesSent = this.server.publish(
      `room:${ctx.params.room}`,
      JSON.stringify({ type: "announcement", text: ctx.body.text }),
    );
    return { deliveredBytes: bytesSent };
  }
}
```

Outside DI classes, call `app.publish(topic, data, compress?)`, which forwards to `server.publish()` and returns `0` if the server is not listening.

## Connection lifecycle and graceful draining

When the application enters `draining`:

1. New WebSocket upgrade requests check the drain state both before and after `@OnUpgrade`, returning `503` while draining.
2. Every active connection is closed with code `1001` (`"server shutting down"`), and the framework waits for all async `@OnClose` handlers and their `ctx.scope.dispose()` calls to complete.
3. If `shutdown.timeout` elapses, remaining connections are force-closed, signals are aborted, and `HttpShutdownTimeoutError` is thrown so shutdown never hangs.
