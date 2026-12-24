# Server-Sent Events (`@Sse`)

Server-Sent Events (SSE) is a one-way server-to-client event stream. `@sunxjs/http` declares SSE routes with `@Sse` and provides:

- The same middleware stack, input validation (`params`, `query`, `headers`), and `responseHeaders` as regular HTTP routes.
- Exemption from standard HTTP request timeouts.
- Request-scope disposal deferred until the stream closes, so long-lived connections do not retain a finished request context.
- A single, ordered shutdown path for all active streams during application draining.

## Declaration and return values

`@Sse(path?, schemas?)` declares a `GET` route with a fixed `200` status code. A handler may return one of three types:

1. **`AsyncIterable<SseEvent>` (recommended)**: The framework wraps an `async *` generator with `SseStream.from()`.
2. **`SseStream`**: Manual control over pushes, heartbeats, comment frames, and close callbacks.
3. **`Response`**: Full manual response control; the handler owns the stream format.

## Stream ownership and errors

`SseStream` and wrapped iterators respond to request cancellation. To keep the request scope alive for a regular HTTP byte stream, return `new ManagedStream(source, init)` with a `ReadableStream<Uint8Array>` and optional `ResponseInit`. It reads on demand and cleans up on EOF, cancellation or failure. Create a fresh stream per request and consume or cancel the body even in injected tests. A raw `Response` still passes through unchanged; its producer owns cleanup.

A committed HTTP status cannot be rewritten. The framework logs `http.stream.producerFailed` for producer failures and `http.stream.cleanupFailed` for failed cancellation cleanup. Normal disconnects are not producer failures. Drain closes managed streams and waits for cleanup within `shutdown.timeout`. Pass `ctx.signal` to cancellable downstream operations.

## Pattern 1: Async generator

The generator produces one event frame per `yield`. When the client disconnects, the stream is closed, or the server drains, the framework calls `iterator.return()` to terminate the generator.

```ts
import { Controller, Sse, defineRouteSchemas, type RouteContext, type SseEvent } from "@sunxjs/http";
import { z } from "zod";

const streamSchema = defineRouteSchemas({
  query: z.object({
    channel: z.string().default("general"),
  }),
});

@Controller("/events")
export class EventsController {
  @Sse("/feed", streamSchema)
  async *feed(ctx: RouteContext<typeof streamSchema>): AsyncIterable<SseEvent> {
    // Resume on reconnect: browser EventSource sends Last-Event-ID automatically
    const lastId = Number(ctx.headers.get("last-event-id") ?? "0");
    let seq = Number.isFinite(lastId) ? lastId : 0;

    // ctx.signal aborts on client disconnect, request timeout, or server drain
    try {
      while (!ctx.signal.aborted) {
        seq += 1;
        yield {
          id: String(seq), // Event ID used by the client for resume
          event: "message", // Event name for EventSource.addEventListener
          retry: 3_000, // Suggested client reconnect delay (ms)
          data: { channel: ctx.query.channel, seq, ts: Date.now() },
        };
        await Bun.sleep(1_000);
      }
    } finally {
      // SseStream.from() reliably calls iterator.return(), so release resources here
      console.log(`SSE feed closed for channel=${ctx.query.channel}`);
    }
  }
}
```

## Pattern 2: Manual `SseStream`

When subscribing to an event bus or Redis Pub/Sub, or when a custom heartbeat interval is required, construct `SseStream` directly or call `SseStream.from(iterable, options)`.

```ts
import { Controller, Sse, SseStream, type RouteContext } from "@sunxjs/http";

@Controller("/notifications")
export class NotificationsController {
  constructor(private readonly bus: NotificationBus) {}

  @Sse("/stream")
  stream(ctx: RouteContext): SseStream {
    // Send a heartbeat comment every 15s by default; heartbeat: 0 disables it
    const stream = new SseStream({ heartbeat: 15_000 });
    const resumeFrom = ctx.headers.get("last-event-id");

    // Replay events missed while the client was disconnected
    if (resumeFrom) {
      for (const missed of this.bus.since(resumeFrom)) {
        stream.send({ id: missed.id, event: "notification", data: missed.payload });
      }
    }

    // Forward new bus events to the current connection
    const unsubscribe = this.bus.subscribe((item) => {
      stream.send({ id: item.id, event: "notification", data: item.payload });
    });

    // Clean up the subscription on disconnect, explicit close, or server drain
    stream.onClose(() => {
      unsubscribe();
    });

    return stream;
  }
}
```

## Frame encoding, heartbeats, and backpressure

| Capability | Behavior |
| --- | --- |
| **Frame validation** | `id` rejects `\r` / `\n` / `\0`; `event` rejects `\r` / `\n`; `retry` must be a non-negative integer. String `data` splits on `\r\n` / `\r` / `\n` into separate `data:` lines; other values are serialized with `JSON.stringify`. |
| **Initial probe** | Construction immediately enqueues an empty comment frame `: \n\n` so reverse proxies can confirm the stream is established. |
| **Heartbeat** | A reusable constant comment frame is sent every `15_000ms` by default; `heartbeat: 0` disables it. |
| **Backpressure** | `SseStream.from()` pauses pulling when `controller.desiredSize <= 0`. A single-slot cancel mechanism avoids the repeated `Promise.race` chains that leak on high-frequency long connections. |
| **Cancellation** | Closing the stream releases backpressure and calls `iterator.return()` immediately, guaranteeing the generator's `finally` block runs. |
| **`Last-Event-ID`** | Read on reconnect via `ctx.headers.get("last-event-id")`; the most recent successfully sent ID is available as `stream.lastEventId`. |
| **Scope disposal** | An `@Sse` route's `ctx.scope` stays alive past handler return and is disposed after `stream.onClose` fires. |

## Lifecycle and graceful draining

When the application enters `draining` (via `SIGTERM`, `app.drain()`, or `app.close()`):

1. New SSE requests receive `503`.
2. Every active `SseStream` has its request `ctx.signal` aborted and `stream.close()` called, which fires user `onClose` callbacks and disposes deferred request scopes.
3. If `shutdown.timeout` elapses, remaining streams are force-closed and `HttpShutdownTimeoutError` is thrown.
