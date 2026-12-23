---
title: Subsystem Bridges
---

# Subsystem Bridges

`@sunxjs/observability` provides ready-to-use bridges for **11 Sunx subsystems**. Every bridge enforces **low-cardinality labels**, **zero PII**, and **out-of-band fault isolation (`safeTelemetry`)**.

## Installation

All bridges are exported as subpath entries of `@sunxjs/observability`:

```bash
bun add @sunxjs/core @sunxjs/observability
```

## Metric Quick-Reference

| Subsystem | Helper | Metrics Emitted | Low-Cardinality Labels |
|---|---|---|---|
| **HTTP** | `httpTelemetry(telemetry, opts?)` | `http.server.requests`, `http.server.errors`, `http.server.duration` (ms) + Server Span | `http.request.method`, `http.route`, `http.response.status_code`, `http.response.outcome` |
| **RPC** | `rpcTelemetry(telemetry, opts?)` | `rpc.server.calls`, `rpc.server.errors`, `rpc.server.duration` (ms), `rpc.server.stream.chunks` | `rpc.system`, `rpc.method`, `rpc.kind`, `rpc.outcome`, `rpc.status_code`, `error.type` |
| **Cache** | `cacheTelemetry(telemetry, opts?)` | `cache.operations`, `cache.errors`, `cache.operation.duration` (ms) | `cache.operation`, `cache.outcome`, `cache.namespace`, `error.type` |
| **Storage** | `storageTelemetry(telemetry, opts?)` | `storage.operations`, `storage.errors`, `storage.operation.duration` (ms), `storage.operation.bytes` (bytes) | `storage.operation`, `storage.driver`, `storage.outcome`, `storage.disk`, `error.type` |
| **Queue** | `queueTelemetry(...)` / `queueEventsTelemetry(...)` | `queue.jobs`, `queue.errors`, `queue.job.duration` (ms), `queue.job.delay` (ms), `queue.worker.lifecycle` | `queue.name`, `queue.job`, `queue.outcome`, `queue.driver`, `queue.worker.action`, `error.type` |
| **Schedule** | `scheduleTelemetry(app.events, telemetry)` | `schedule.runs`, `schedule.run.duration` (ms), `scheduler.lifecycle` | `schedule.id`, `schedule.outcome`, `schedule.skip.reason`, `scheduler.action` |
| **Email** | `emailTelemetry(telemetry, opts?)` | `email.operations`, `email.errors`, `email.duration` (ms), `email.recipients` | `email.operation`, `email.outcome`, `email.transport`, `email.template`, `error.type` |

---

## 1. HTTP (`@sunxjs/observability/http`)

Mount `httpTelemetry()` as the **outermost** global middleware so it covers all downstream middleware, handlers, `ErrorFilter`s, and 404s:

```ts
import { HttpFactory } from "@sunxjs/http";
import { httpTelemetry } from "@sunxjs/observability/http";

const app = await HttpFactory.create(AppModule);

app.use(
  httpTelemetry(telemetry, {
    spanName: "http.server.request", // Default server span name
    // Skip health probes and Prometheus scrapes so they don't skew business metrics
    ignore: (ctx) =>
      ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
  }),
);
```

Key guarantees:
- **Route templates only**: `http.route` records the matched pattern (e.g. `"/orders/:id"`) or `"<unmatched>"`, never raw URLs.
- **W3C context propagation**: Calls `extractContext(ctx.headers)` when available, starts a `"server"` span, and activates it via `withSpan()`.
- **Passive abort handling**: Subscribes to `ctx.onAbort()` with zero hot-path `AbortController` allocations; timeouts (`outcome="timeout"`) and disconnects (`outcome="aborted"`) settle the span at most once.
- **Consistent error rates**: **4xx** is labeled `outcome="client_error"` and does **not** increment `http.server.errors`; only **5xx**, unknown exceptions, and `timeout` increment `http.server.errors`.

---

## 2. RPC (`@sunxjs/observability/rpc`)

Implements `RpcObserver` for both native TypeScript RPC and `@sunxjs/rpc/connect` (Connect / gRPC-Web):

```ts
import { RpcModule } from "@sunxjs/rpc";
import { rpcTelemetry } from "@sunxjs/observability/rpc";

const rpcModule = RpcModule.forRoot({
  router: appRouter,
  observer: rpcTelemetry(telemetry, {
    // Optional system override (defaults to observation.protocol, e.g. "sunx-rpc" | "connect" | "grpc-web")
    system: "sunx-rpc",
    // Static low-cardinality attributes; built-in rpc.* & error.type take precedence
    attributes: { "service.layer": "rpc" },
  }),
});
```

- **Metrics**: `rpc.server.calls`, `rpc.server.errors` (only when `outcome === "error"`), `rpc.server.duration` (ms), and `rpc.server.stream.chunks` (streaming chunk count).
- **Low-cardinality**: Records `rpc.system`, `rpc.method`, `rpc.kind`, `rpc.outcome`, `rpc.status_code`, and `error.type`—never inputs or response payloads.

---

## 3. Cache (`@sunxjs/observability/cache`)

```ts
import { CacheModule } from "@sunxjs/cache";
import { cacheTelemetry } from "@sunxjs/observability/cache";

const cacheModule = CacheModule.forRoot({
  namespace: "orders",
  observer: cacheTelemetry(telemetry, {
    namespace: "orders",
    attributes: { "cache.tier": "l1+l2" },
  }),
});
```

- **Metrics**: `cache.operations`, `cache.errors`, `cache.operation.duration` (ms). Never logs cache keys.

---

## 4. Storage (`@sunxjs/observability/storage`)

```ts
import { LocalStorageDriver, StorageModule } from "@sunxjs/storage";
import { storageTelemetry } from "@sunxjs/observability/storage";

const storageModule = StorageModule.forRoot({
  default: "receipts",
  disks: {
    receipts: {
      driver: new LocalStorageDriver({ root: "./data/receipts" }),
      observer: storageTelemetry(telemetry, {
        disk: "receipts",
        attributes: { "storage.region": "cn-east" },
      }),
    },
  },
});
```

- **Metrics**: `storage.operations`, `storage.errors`, `storage.operation.duration` (ms), `storage.operation.bytes` (bytes). Never logs object keys.

---

## 5. Queue (`@sunxjs/observability/queue`)

Two complementary options:

- `queueTelemetry(telemetry, opts?)`: Implements `QueueObserver` for `QueueModule.forRoot({ observers: [...] })` and extracts `error.type` from raw exceptions.
- `queueEventsTelemetry(app.events, telemetry, opts?)`: Subscribes to all 9 `QUEUE_EVENTS` on `EventBus` (including `queue.worker.lifecycle`) and returns an idempotent `uninstall()` function.

```ts
import { MemoryQueueDriver, QueueModule } from "@sunxjs/queue";
import { queueEventsTelemetry, queueTelemetry } from "@sunxjs/observability/queue";

// Option A (Recommended): QueueObserver with automatic error.type extraction
const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [
    queueTelemetry(telemetry, {
      driver: "memory",
      attributes: { "queue.cluster": "primary" },
    }),
  ],
});

// Option B: EventBus subscription (includes worker start/stop lifecycle)
const uninstallQueueMetrics = queueEventsTelemetry(app.events, telemetry, {
  driver: "memory",
});
```

:::warning Never Attach Both to the Same `Telemetry` Backend

Binding both `queueTelemetry()` and `queueEventsTelemetry()` to the same backend will double-count every job. Choose `queueTelemetry()` when you want `error.type`, or `queueEventsTelemetry()` when you want unified `EventBus` subscription including worker lifecycle.

:::

---

## 6. Schedule (`@sunxjs/observability/schedule`)

```ts
import { scheduleTelemetry } from "@sunxjs/observability/schedule";

const uninstallScheduleMetrics = scheduleTelemetry(app.events, telemetry);
```

- **Metrics**: `schedule.runs`, `schedule.run.duration` (ms), `scheduler.lifecycle`.

---

## 7. Email (`@sunxjs/observability/email`)

```ts
import { EmailModule, MemoryEmailTransport } from "@sunxjs/email";
import { emailTelemetry } from "@sunxjs/observability/email";

const emailModule = EmailModule.forRoot({
  from: "no-reply@acme.dev",
  transport: new MemoryEmailTransport(),
  // Inject active W3C traceparent into outbound email headers
  onBeforeSend: ({ headers }) => telemetry.injectContext?.(headers),
  observer: emailTelemetry(telemetry, {
    transport: "resend",
    template: "transactional",
    attributes: { service: "orders" },
  }),
});
```

- **Metrics**: `email.operations`, `email.errors`, `email.duration` (ms), `email.recipients`. Zero PII: never records addresses, subjects, or bodies.

---

## Next Steps

- [Prometheus Metrics](./prometheus) — Expose all 7 subsystems on `/metrics` with zero external dependencies.
- [OpenTelemetry Adapter](./opentelemetry) — Add distributed tracing and correlate logs with `@sunxjs/logger`.
- [Custom Backend](./custom-backend) — Build StatsD or in-memory test adapters.
