---
title: Distributed Tracing & ALS Context
---

# Distributed Tracing & ALS Context

A single user request often traverses middleware → auth → Controller → deeply nested async Services → background Queues → scheduled jobs → outbound emails. Threading `ctx` or `traceId` through every function signature quickly turns business code into boilerplate.

`@sunxjs/logger` uses Node/Bun's built-in **`AsyncLocalStorage` (ALS)** for implicit async context propagation, paired with one-line propagators for HTTP, Queue, Schedule, Email, and OpenTelemetry.

---

## 1. ALS Primitives & W3C `traceparent` Utilities

### ALS Context Primitives

Think of `AsyncLocalStorage` as an invisible badge attached to an incoming request. Once bound at the entry point, every `logger.info(...)` call down the async call tree (with `useAsyncContext: true` by default) automatically reads and attaches `traceId`, `spanId`, `requestId`, and any business fields you added along the way.

| Function | Signature | Description |
|---|---|---|
| `runWithLogContext` | `(fields: LogContext, fn: () => T) => T` | Starts a child scope inheriting parent fields via shallow copy (child mutations never leak to parent) |
| `updateLogContext` | `(fields: LogContext) => boolean` | Mutates or deletes fields (`undefined`) in the active scope (e.g. adding `userId` after auth); returns `false` safely outside a scope |
| `getLogContext` | `() => LogContext \| undefined` | Reads the current active context (`undefined` outside a scope) |

### W3C `traceparent` Utilities

Zero-dependency W3C Trace Context helpers for parsing incoming headers and formatting outbound `fetch()` headers:

| Function | Description |
|---|---|
| `createTraceContext(parent?)` | Generates or inherits `traceId` (32 hex chars) and allocates a fresh `spanId` (16 hex chars) |
| `parseTraceparent(header)` | Parses `"00-<traceId>-<spanId>-<flags>"`; returns `undefined` if malformed or all-zero |
| `formatTraceparent(ctx)` | Formats a `TraceContext` into a valid W3C `traceparent` header |
| `createTraceparentHeader()` | Builds an outbound `traceparent` header directly from the active ALS context |
| `generateTraceId()` / `generateSpanId()` | Generates cryptographically random `traceId` / `spanId` |
| `isValidTraceId(id)` / `isValidSpanId(id)` | Validates hex format and non-zero constraints |

---

## 2. One-Line Cross-Module Propagators

| Propagator | Import Path | Integration Point | Behavior |
|---|---|---|---|
| `httpLogging(logger, opts?)` | `@sunxjs/logger/http` | `app.use(...)` or `HttpModule.forRoot({ middleware })` | Reuses an active outer OTel span or parses/generates W3C `traceparent` & `x-request-id` (default `Bun.randomUUIDv7()`), enters ALS, observes aborts via `ctx.onAbort()`, sets response headers, and emits structured access logs |
| `queueTraceInterceptor(opts?)` | `@sunxjs/logger/queue` | `QueueModule.forRoot({ interceptors: [...] })` | `onEnqueue` injects `traceparent` & `x-request-id` from ALS; `wrapExecution` restores upstream `traceId`, creates a child `spanId`, and binds `queue` / `jobId` / `jobName` / `attempt` |
| `scheduleTraceWrapper(opts?)` | `@sunxjs/logger` | `ScheduleModule.forRoot({ wrapExecution })` | Starts a fresh W3C `traceId` / `spanId` per cron/interval tick and binds `scheduleId` / `scheduleName` / `runId` / `attempt` |
| `emailTraceHook(opts?)` | `@sunxjs/logger` | `EmailModule.forRoot({ onBeforeSend })` | Attaches `traceparent` and `X-Request-Id` email headers from ALS (case-insensitive dedup; never overrides caller headers) |
| `createOtelLogContextProvider(trace)` | `@sunxjs/observability/otel` | `createStructuredLogger({ contextProviders: [...] })` | Bridges OpenTelemetry `trace.getActiveSpan()` with highest trace authority, automatically reused by `httpLogging()` |

---

## 3. HTTP Logging Middleware (`@sunxjs/logger/http`)

### `HttpLoggingOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `ignore` | `(ctx: HttpContext) => boolean` | `undefined` | Skip noisy probes or scrape endpoints (e.g. `/livez`, `/readyz`, `/metrics`) |
| `requestIdHeader` | `string` | `"x-request-id"` | Header name read from requests and written to responses |
| `exposeRequestIdHeader` | `boolean` | `true` | Echo `x-request-id` back on the HTTP response |
| `exposeTraceparentHeader` | `boolean` | `false` | Echo `traceparent` on the HTTP response (typically enabled only for internal services) |
| `includeQuery` | `boolean` | `false` | Include query strings in access logs; defaults to `false` so query tokens never leak |
| `generateRequestId` | `() => string` | `() => Bun.randomUUIDv7()` | Custom request ID generator |

Inside route handlers, read the current request's trace or bound logger via:

- `getRequestTrace(ctx)` — returns `{ traceId, spanId, requestId, parentSpanId?, sampled? }`
- `getRequestLogger(ctx)` — returns a `StructuredLogger` pre-bound to the current request

### Full Example: One `traceId` Across HTTP, Auth, and Deep Async Services

```ts
import { defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import {
  createStructuredLogger,
  createTraceparentHeader,
  MemoryTransport,
  updateLogContext,
} from "@sunxjs/logger";
import { getRequestTrace, httpLogging } from "@sunxjs/logger/http";

const memory = new MemoryTransport();
const logger = createStructuredLogger({
  level: "info",
  base: { service: "order-api" },
  transports: [memory],
});

// 1. Deep singleton service: zero ctx or traceId parameters required!
@Injectable(LOGGER)
class InventoryService {
  constructor(private readonly log: Logger) {}

  async reserve(sku: string): Promise<string | undefined> {
    await Bun.sleep(5); // ALS context survives across async boundaries automatically
    this.log.info("Inventory reserved", { event: "inventory.reserved", sku });
    // Build a standard W3C traceparent header for outbound microservice calls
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
    // Enrich the active ALS scope once authentication succeeds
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
    // Exclude health probes and Prometheus scrape endpoints
    ignore: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
    exposeRequestIdHeader: true,
    exposeTraceparentHeader: false,
    includeQuery: false, // Prevent tokens in query strings from hitting logs
  }),
);

// Execute an in-memory HTTP request without opening a TCP port
const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const response = await app.inject({
  method: "POST",
  path: "/orders",
  headers: {
    traceparent: `00-${incomingTraceId}-00f067aa0ba902b7-01`,
    "x-request-id": "req-demo-001",
  },
});

// Result:
// - response.headers.get("x-request-id") === "req-demo-001"
// - order.creating, inventory.reserved, and http.request.completed logs all share
//   traceId="4bf92f3577b34da6a3ce929d0e0e4736", requestId="req-demo-001", userId="usr_42"!
await app.close();
await logger.close();
```

---

## 4. Wiring Queue, Schedule, Email, and OpenTelemetry Together

```ts
import { trace } from "@opentelemetry/api";
import { defineModule } from "@sunxjs/core";
import { EmailModule } from "@sunxjs/email";
import {
  ConsoleTransport,
  createStructuredLogger,
  emailTraceHook,
  jsonFormat,
  scheduleTraceWrapper,
} from "@sunxjs/logger";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunxjs/logger/queue";
import { createOtelLogContextProvider } from "@sunxjs/observability/otel";
import { QueueModule } from "@sunxjs/queue";
import { ScheduleModule } from "@sunxjs/schedule";

const logger = createStructuredLogger({
  level: "info",
  transports: [new ConsoleTransport({ format: jsonFormat() })],
  // Bridge active OpenTelemetry span: httpLogging() reuses it automatically so traces never split
  contextProviders: [createOtelLogContextProvider(trace)],
});

const AppModule = defineModule({
  name: "FullTraceApp",
  imports: [
    QueueModule.forRoot({
      // 1. Inject traceparent on enqueue; restore upstream traceId + child spanId on consume
      interceptors: [queueTraceInterceptor()],
      // 2. Subscribe only to complementary events to avoid duplicating QueueManager's built-in error logs
      observers: [queueLoggingObserver(logger, { events: ["completed"] })],
    }),
    ScheduleModule.forRoot({
      // 3. Start a fresh traceId/spanId per scheduled run with scheduleId & runId bound
      wrapExecution: scheduleTraceWrapper(),
    }),
    EmailModule.forRoot({
      from: "no-reply@acme.dev",
      // 4. Attach traceparent & X-Request-Id headers before sending
      onBeforeSend: emailTraceHook(),
    }),
  ],
});
```

:::warning Avoiding Duplicate Logs with `queueLoggingObserver()`

`@sunxjs/logger/queue` also exports `injectQueueTraceHeaders()`, `runJobWithLogContext()`, and `withJobLogContext()` for manual wrapping.

Note that `QueueManager` already emits failure, retry, dead-letter, and debug lifecycle logs to its own `logger`. If you pass the **same logger** to `queueLoggingObserver()`, filter `events` to complementary events only (e.g. `{ events: ["completed"] }`) or use a separate audit logger.

:::

---

## 5. Custom `LogContextProvider` (Dynamic Runtime Context)

`LogContextProvider` has signature `() => LogContext | undefined`. It runs in Stage 2 only after an entry passes the Level Gate, takes precedence over `base` and `AsyncLocalStorage`, and holds **authoritative priority** for `traceId`, `spanId`, and `requestId`.

Alongside `createOtelLogContextProvider(trace)` from `@sunxjs/observability/otel`, you can write custom providers for live release channels, deployment regions, or external tracing libraries:

```ts
import { createStructuredLogger, type LogContextProvider } from "@sunxjs/logger";

let activeReleaseChannel = "stable";

const runtimeMetadataProvider: LogContextProvider = () => ({
  releaseChannel: activeReleaseChannel,
  region: Bun.env.DEPLOY_REGION ?? "local",
});

const logger = createStructuredLogger({
  contextProviders: [runtimeMetadataProvider],
});
```

---

## Next Steps

- [Custom Transports & Formatters](./custom-extensions) — Build custom `LogTransport` and `LogFormat` plugins.
- [Error Hierarchy](./errors) — Understand `LoggerConfigurationError`, `LoggerTransportError`, `LoggerClosedError`, and error isolation guarantees.
- [Contract Testing](./testing) — Validate structured logging and custom transports with `createTestLogger()` and `verifyLogTransportContract()`.
