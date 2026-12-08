---
title: Redaction, Transports & Tracing
---

# Redaction, Transports & Tracing

Once structured logging hits production, three real-world engineering challenges show up immediately:

1. **Zero Leaks & Payload Safety**: How do you guarantee passwords, tokens, and PII never hit disk while preventing circular references or giant objects from blowing up the log pipeline?
2. **High-Throughput Output**: How do you choose and configure Console, Rotating File, Stream, and Memory transports without stalling request hot paths?
3. **Cross-Async Correlation**: How do you follow a single `traceId` across an HTTP handler, nested `async/await` services, background queue jobs, scheduled tasks, and outgoing emails without threading `ctx` through every function signature?

This chapter covers all three in practical detail.

---

## 1. Single-Pass Redaction & Sanitization Guards (Stage 5)

Many logging setups run redaction and sanitization as separate deep clones, wasting CPU and occasionally missing sensitive fields tucked inside `Error` custom properties. `@sunx/logger` handles both in **one depth-first traversal** during Stage 5.

### 1.1 Built-In 23 Sensitive Keys (`DEFAULT_MASK_FIELDS`)

Redaction is enabled out of the box (pass `mask: false` to opt out). `DEFAULT_MASK_FIELDS` covers 23 common credential, auth header, cookie, payment, and PII field names:

- **Credentials & Secrets**: `password`, `passwd`, `pwd`, `passphrase`, `secret`, `token`, `accessToken`, `refreshToken`, `idToken`, `apiKey`, `privateKey`
- **Auth & Session Headers**: `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`
- **Payment & Identity**: `creditCard`, `cardNumber`, `cvv`, `cvc`, `ssn`, `pin`

Key matching is **case-insensitive and ignores `-` and `_`** — so `api_key`, `API-Key`, and `apiKey` all match reliably. Because it matches exact normalized key names, benign metrics like `tokenCount` or `passwordAgeDays` produce **zero false positives**.

### 1.2 Combining 4 Rule Types + Custom `censor` Partial Masking

You can layer exact `fields`, wildcard `paths`, `patterns`, and a custom `censor` callback (for partial phone/email masking) on top of the defaults:

```ts
import { createStructuredLogger, MemoryTransport } from "@sunx/logger";

const memory = new MemoryTransport();

const logger = createStructuredLogger({
  transports: [memory],
  mask: {
    includeDefaults: true, // default true (keeps all 23 DEFAULT_MASK_FIELDS)
    // 1. Extra exact key names (case & -/_ insensitive)
    fields: ["idCard", "bankAccount"],
    // 2. Dot-separated paths with linear-time wildcards (* single segment, ** zero or more; ReDoS-safe)
    paths: ["headers.x-internal-secret", "customers.*.phone", "customers.*.email", "**.privateNotes"],
    // 3. Key regexes (g/y flags are automatically stripped to prevent stateful lastIndex drift)
    patterns: [/secret$/i, /passwd/i],
    // 4. Static replacement value (default "[REDACTED]")
    replacement: "[REDACTED]",
    // 5. Custom censor callback (takes precedence over replacement; thrown errors fall back safely)
    censor: (value, _path, key) => {
      if (typeof value !== "string") return "[REDACTED]";

      // Partial phone masking: 13800138000 -> 138****8000
      if (key === "phone" && /^1\d{10}$/.test(value)) {
        return `${value.slice(0, 3)}****${value.slice(-4)}`;
      }
      // Partial email masking: alice@acme.dev -> a***@acme.dev
      if (key === "email" && value.includes("@")) {
        const [local, domain] = value.split("@");
        return `${local![0] ?? "*"}***@${domain}`;
      }
      return "[REDACTED]";
    },
  },
  // Structural bounds protecting pipelines from giant payloads or deep nesting
  sanitize: {
    maxDepth: 8,            // deeper values become "[MaxDepth]"
    maxStringLength: 16384, // truncates with "...[truncated]"
    maxArrayLength: 100,    // appends "...(+N more)" for Array / Set
    maxKeys: 100,           // appends "...truncatedKeys": N for objects / Map
  },
});

logger.info("Customer profile synced", {
  event: "customer.synced",
  tokenCount: 5, // benign metric — not redacted
  api_key: "sk_live_999",
  customers: [
    { phone: "13800138000", email: "alice@acme.dev", privateNotes: "VIP customer" },
  ],
});

// Resulting sanitized context:
// tokenCount: 5
// api_key: "[REDACTED]"
// customers: [{ phone: "138****8000", email: "a***@acme.dev", privateNotes: "[REDACTED]" }]
```

### 1.3 Shared References (DAGs) vs True Circular References

Naive cycle detectors keep a single flat `seen` set across the whole traversal, which mistakenly turns a normal object referenced in two sibling properties into `"[Circular]"`.

`@sunx/logger` tracks only the **active ancestor stack** in a `WeakSet` (adding on entry and deleting in `finally`):

```ts
const sharedAddress = { city: "San Francisco", zip: "94107" };
const cyclicNode: Record<string, unknown> = { id: 1 };
cyclicNode.self = cyclicNode; // true circular reference

logger.info("Order checked", {
  billingAddress: sharedAddress,  // serialized intact: { city: "San Francisco", zip: "94107" }
  shippingAddress: sharedAddress, // also serialized intact — never flagged as "[Circular]"!
  graph: cyclicNode,              // { id: 1, self: "[Circular]" }
});
```

### 1.4 Safe Non-JSON Conversions & Built-In Request Serializers

Stage 5 safely converts every non-JSON JavaScript native value in the same pass:

| Input Type | Sanitized Output |
|---|---|
| `Date` | ISO 8601 string (`"Invalid Date"` for NaN dates) |
| `RegExp` / `URL` | String (`URL` respects `maxStringLength`) |
| `BigInt` / `Symbol` | `.toString()` string |
| `NaN` / `Infinity` / `-Infinity` | String representation (finite numbers stay numbers) |
| `Function` | `"[Function: name]"` or `"[Function]"` |
| `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` | `"[Binary N bytes]"` |
| `Map` | Plain object (also obeys `mask` rules and `maxKeys`) |
| `Set` | Array (also obeys `maxArrayLength`) |
| `Error` / `AggregateError` | Projected via `serializeError()` with `name`, `message`, `code`, `stack`, `cause` chain, `errors`, and enumerable custom props |

You also get non-destructive `serializeRequest` and `serializeResponse` helpers for Web `Request` / `Response` objects:

```ts
import { createStructuredLogger, serializeRequest, serializeResponse } from "@sunx/logger";

const logger = createStructuredLogger({
  serializers: {
    req: serializeRequest,  // projects { method, url, headers } without reading body stream
    res: serializeResponse, // projects { status, statusText, headers } without reading body stream
  },
});
// Sensitive headers (authorization, cookie, x-api-key) are automatically redacted in Stage 5!
```

---

## 2. The 4 Built-In Transports

Every transport accepts its own `name`, `level`, and `format`. That means **one logger can print colorized `debug` logs to the terminal, write `info+` flat NDJSON to a rotating file, and mirror `error` logs into a dedicated alert file** at the same time.

| Transport | Destination | Default `name` | Async Flushing | Best For |
|---|---|---|---|---|
| `ConsoleTransport` | `process.stdout` / `process.stderr` (or custom `console`) | `"console"` | No (direct stream write) | 12-Factor container stdout/stderr, local color terminal |
| `FileTransport` | Disk file (append-only + rotation + archive pruning) | `"file"` | Yes (microtask batching + serialized drain) | Host/volume production logs, dedicated error log files |
| `StreamTransport` | Web `WritableStream` or Node/Bun writable stream | `"stream"` | Depends on stream | Pipes, sockets, gzip streams, custom collectors |
| `MemoryTransport` | In-memory array / bounded ring buffer | `"memory"` | No (zero I/O) | Unit test assertions, recent-log debug buffers |

### 2.1 `ConsoleTransport`

Follows 12-Factor conventions: writes `debug`, `info`, and `warn` to `process.stdout`, and `error` to `process.stderr` (configurable via `stderrLevels`). Writing directly to streams avoids `console.log`'s extra quoting and re-formatting:

```ts
import { ConsoleTransport, jsonFormat, prettyFormat } from "@sunx/logger";

const consoleTransport = new ConsoleTransport({
  name: "stdout",
  level: "debug",
  format: Bun.env.NODE_ENV === "production" ? jsonFormat() : prettyFormat(),
  stderrLevels: ["error"], // default ["error"]; e.g. ["warn", "error"]
});
```

### 2.2 `FileTransport` (Production Rotating File)

Engineered for high-throughput production services with four built-in safeguards:

- **Non-blocking hot path**: `write()` appends to an in-memory queue and coalesces multiple writes in the same event-loop tick via `queueMicrotask`. It flushes immediately at `highWaterMark` (default 64 KiB) or periodically on `flushIntervalMs` (default `1000` ms, `.unref()`'d so it never keeps the process alive) using a **single serialized drain loop**.
- **Backpressure guard (`maxBufferBytes`)**: If disk I/O stalls, buffered bytes are capped at `maxBufferBytes` (default 16 MiB, must be `>= highWaterMark`). Excess entries are dropped cleanly while incrementing `transport.droppedCount` and reporting a `LoggerTransportError` (`SXL1001`) to `onError`, preventing OOM crashes.
- **Append-only & Windows-safe rotation**: Opens active files in `"a"` mode so restarts never truncate existing logs. Before rotating, it **closes the active `FileHandle` prior to calling `rename()`**, guaranteeing clean rotation on both Windows and POSIX systems. On first sequence-based rotation, it scans existing archives once to resume sequence numbering.
- **Size + Daily rotation & pruning**: Supports `rotate.maxSize` (integer bytes or `"512kb"` / `"50mb"` / `"1gb"`, also exposed via `parseByteSize()`), `rotate.daily` with `timezone: "local" | "utc"` (caching day boundaries to avoid formatting dates on every line), and `rotate.maxFiles` to automatically prune the oldest archives.

```ts
import { FileTransport, jsonFormat } from "@sunx/logger";

const appFile = new FileTransport({
  name: "app-file",
  path: "./logs/app.log",
  format: jsonFormat(),
  highWaterMark: 64 * 1024,         // flush immediately once 64 KiB is queued
  maxBufferBytes: 16 * 1024 * 1024, // 16 MiB backpressure cap
  flushIntervalMs: 1000,            // 1s periodic flush (0 disables timer)
  mkdir: true,                      // auto-create parent directories (default true)
  rotate: {
    maxSize: "50mb",
    daily: true,
    timezone: "utc",
    maxFiles: 14,                   // keep up to 14 archived files (excluding active file)
  },
  onError: (err) => console.error("FileTransport error:", err),
});

// Common production pairing: route error logs into a dedicated alert file
const errorFile = new FileTransport({
  name: "error-file",
  level: "error",
  path: "./logs/error.log",
  format: jsonFormat(),
  rotate: { maxSize: "20mb", daily: true, maxFiles: 30 },
});
```

### 2.3 `StreamTransport`

Supports both Web `WritableStream<string | Uint8Array>` and Node/Bun writable streams (`write()`, with optional `flush()`, `end()`, `close()`). Defaults to `ownsStream: false` so `logger.close()` never closes externally shared streams like `process.stdout`:

```ts
import { StreamTransport, jsonFormat } from "@sunx/logger";

const streamTransport = new StreamTransport({
  name: "custom-pipe",
  stream: customWritableStream,
  format: jsonFormat(),
  encodeUtf8: true,  // default false; encodes strings as UTF-8 Uint8Array when true
  ownsStream: false, // default false; set true to close underlying stream on close()
});
```

### 2.4 `MemoryTransport`

Captures structured `LogEntry` objects and formatted strings in memory with zero I/O — great for test assertions or bounded ring buffers via `maxEntries`:

```ts
import { MemoryTransport } from "@sunx/logger";

const memory = new MemoryTransport({ maxEntries: 500 });
// Properties: memory.records ({ entry, formatted }[]), memory.entries, memory.lines, memory.size
// Helpers:    memory.findByEvent("order.created"), memory.findByLevel("error"), memory.clear()
```

---

## 3. Cross-Async Distributed Tracing in Practice

### What Is `AsyncLocalStorage`? (Plain English)

Picture a single HTTP request travelling through middleware, authentication, a controller, `OrderService`, `InventoryService`, and an outbound payment client — crossing half a dozen `await` calls along the way. Without async context propagation, you would have to pass `ctx` or `traceId` as an extra parameter into every single function just to keep your logs correlated.

Node/Bun's built-in **`AsyncLocalStorage` works like an invisible badge pinned to the request**: once you enter a scope at the request boundary with `runWithLogContext({ traceId, spanId, requestId }, fn)`, that badge automatically follows every `await`, timer, `Promise.all`, and singleton service call. Whenever your code calls `logger.info(...)`, `@sunx/logger` (`useAsyncContext: true` by default) automatically reads the badge and attaches `traceId`, `spanId`, `requestId`, and any fields added mid-request!

Three primitives cover every manual use case:

- `runWithLogContext(fields, fn)`: Opens a child async scope inheriting parent fields via shallow copy so inner updates never leak outward.
- `updateLogContext(fields)`: Updates the active scope **in place** (e.g., attaching `{ userId, tenantId }` after JWT verification); setting a key to `undefined` deletes it; returns `false` safely if called outside a scope.
- `getLogContext()`: Reads the active context dictionary (`undefined` when outside a scope).

### One-Line Cross-Module Trace Propagators

Across the Sunx ecosystem, you rarely need manual `runWithLogContext()` boilerplate — each module provides a one-line propagator spanning HTTP, Queue, Schedule, Email, and OpenTelemetry:

| Propagator | Import Path | Where to Wire | Behavior |
|---|---|---|---|
| `httpLogging(logger, opts?)` | `@sunx/logger/http` | `app.use(...)` or `HttpModule.forRoot({ middleware })` | Adopts outer OTel span or parses/mints W3C `traceparent` + safe `x-request-id` (default `Bun.randomUUIDv7()`), enters ALS, monitors timeouts/aborts via passive `ctx.onAbort()`, echoes response headers, and emits structured access logs; inspect inside routes via `getRequestTrace(ctx)` / `getRequestLogger(ctx)` |
| `queueTraceInterceptor(opts?)` | `@sunx/logger/queue` | `QueueModule.forRoot({ interceptors: [...] })` | `onEnqueue` injects `traceparent` and `x-request-id` from ALS; `wrapExecution` restores upstream `traceId`, mints a new `spanId`, and binds `queue`/`jobId`/`jobName`/`attempt` (works for both `@Processor` and `registerWorker`) |
| `scheduleTraceWrapper(opts?)` | `@sunx/logger` | `ScheduleModule.forRoot({ wrapExecution })` | Mints a fresh W3C `traceId`/`spanId` per scheduled run and binds `scheduleId`/`scheduleName`/`runId`/`attempt` |
| `emailTraceHook(opts?)` | `@sunx/logger` | `EmailModule.forRoot({ onBeforeSend })` | Attaches `traceparent` and `X-Request-Id` email headers from ALS before sending (case-insensitive deduplication; never overwrites explicit headers) |
| `createOtelLogContextProvider(trace)` | `@sunx/observability/otel` | `createStructuredLogger({ contextProviders: [...] })` | 3-line OpenTelemetry `trace.getActiveSpan()` bridge with authoritative precedence over ALS; automatically adopted by `httpLogging()` so logs and OTel spans never split traces |

:::warning Avoiding Duplicate Logs with `queueLoggingObserver()`

`@sunx/logger/queue` also exports `queueLoggingObserver(logger, opts?)` along with manual helpers `injectQueueTraceHeaders()`, `runJobWithLogContext()`, and `withJobLogContext()`.

Keep in mind that `QueueManager` already logs failures, retries, dead letters, and `debug` lifecycle events to its own logger. If you attach `queueLoggingObserver()` with the **same logger**, filter it to complementary events (such as `{ events: ["completed"] }`) or pass a dedicated audit logger so failed/dead-lettered jobs are not logged twice.

:::

### Complete Runnable Demo: One `traceId` Flowing Across HTTP & Async Services Without Passing `ctx`

In the runnable example below, an incoming HTTP request carries a W3C `traceparent`. Neither `OrderService` nor `InventoryService` takes `ctx` or `traceId` as an argument — yet across `await Bun.sleep(5)`, every log record and the outbound `createTraceparentHeader()` value automatically share the exact same `traceId`, `spanId`, `requestId`, and post-auth `userId`:

```ts
import { defineModule, Injectable, LOGGER, type Logger } from "@sunx/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunx/http";
import {
  createStructuredLogger,
  createTraceparentHeader,
  MemoryTransport,
  updateLogContext,
} from "@sunx/logger";
import { getRequestTrace, httpLogging } from "@sunx/logger/http";

const memory = new MemoryTransport();
const logger = createStructuredLogger({
  level: "info",
  base: { service: "order-api" },
  transports: [memory],
});

// 1. Deep singleton service — zero ctx or traceId parameters needed!
@Injectable(LOGGER)
class InventoryService {
  constructor(private readonly log: Logger) {}

  async reserve(sku: string): Promise<string | undefined> {
    await Bun.sleep(5); // Across async boundaries, the ALS badge follows automatically
    this.log.info("Inventory reserved", { event: "inventory.reserved", sku });
    // Build a standard W3C traceparent header for downstream fetch() calls in one line
    return createTraceparentHeader();
  }
}

@Injectable(InventoryService, LOGGER)
class OrderService {
  constructor(
    private readonly inventory: InventoryService,
    private readonly log: Logger,
  ) {}

  async placeOrder(sku: string) {
    this.log.info("Creating order", { event: "order.creating", sku });
    const outboundTraceparent = await this.inventory.reserve(sku);
    return { orderId: "ord_2026", outboundTraceparent };
  }
}

@Controller("/orders")
@Injectable(OrderService)
class OrdersController {
  constructor(private readonly orders: OrderService) {}

  @Post("/")
  async create(ctx: HttpContext) {
    // Enrich the active scope in place once authentication succeeds
    updateLogContext({ userId: "usr_42", tenantId: "tnt_acme" });
    const result = await this.orders.placeOrder("SKU-BOOK-01");
    const trace = getRequestTrace(ctx);
    return { ...result, traceId: trace?.traceId, requestId: trace?.requestId };
  }
}

const AppModule = defineModule({
  name: "OrderApp",
  imports: [HttpModule.forRoot({ controllers: [OrdersController] })],
  providers: [InventoryService, OrderService, OrdersController],
});

const app = await HttpFactory.create(AppModule, { logger });
app.use(
  httpLogging(logger, {
    ignore: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
    exposeRequestIdHeader: true,
    exposeTraceparentHeader: false,
    includeQuery: false, // off by default so query-string tokens are never accidentally logged
  }),
);

// Dispatch an in-memory HTTP request (no port binding required)
const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const response = await app.inject({
  method: "POST",
  path: "/orders",
  headers: {
    traceparent: `00-${incomingTraceId}-00f067aa0ba902b7-01`,
    "x-request-id": "req-demo-001",
  },
});

// Verified result:
// 1. response.headers.get("x-request-id") === "req-demo-001"
// 2. All three captured logs (order.creating, inventory.reserved, http.request.completed)
//    carry traceId="4bf92f3577b34da6a3ce929d0e0e4736", requestId="req-demo-001", userId="usr_42"!
await app.close();
await logger.close();
```

### Wiring Queue, Schedule, Email & OpenTelemetry Together

Connecting every remaining subsystem and OpenTelemetry takes only a few declarative lines:

```ts
import { trace } from "@opentelemetry/api";
import { defineModule } from "@sunx/core";
import { EmailModule } from "@sunx/email";
import {
  ConsoleTransport,
  createStructuredLogger,
  emailTraceHook,
  jsonFormat,
  scheduleTraceWrapper,
} from "@sunx/logger";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunx/logger/queue";
import { createOtelLogContextProvider } from "@sunx/observability/otel";
import { QueueModule } from "@sunx/queue";
import { ScheduleModule } from "@sunx/schedule";

const logger = createStructuredLogger({
  level: "info",
  transports: [new ConsoleTransport({ format: jsonFormat() })],
  // Bridge active OTel spans: httpLogging() adopts them automatically without splitting traces
  contextProviders: [createOtelLogContextProvider(trace)],
});

const AppModule = defineModule({
  name: "FullTraceApp",
  imports: [
    QueueModule.forRoot({
      interceptors: [queueTraceInterceptor()],
      // Filter complementary events to avoid duplicating QueueManager's built-in logs
      observers: [queueLoggingObserver(logger, { events: ["completed"] })],
    }),
    ScheduleModule.forRoot({
      wrapExecution: scheduleTraceWrapper(),
    }),
    EmailModule.forRoot({
      from: "no-reply@acme.dev",
      onBeforeSend: emailTraceHook(),
    }),
  ],
});
```

---

## Next Steps

- [Custom Extensions & Contracts](./custom-extensions) — Need to ship NDJSON batches to Loki or Vector, sample high-volume 2xx access logs, or build custom formats and serializers? Continue to the next chapter for complete runnable implementations and contract tests.
