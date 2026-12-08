---
title: Core Concepts & 6 Subsystem Bridges
---

# Core Concepts & 6 Subsystem Bridges

`@sunx/observability` provides **zero-third-party-dependency** observability for the Sunx ecosystem: a minimal `Telemetry` contract, 6 ready-to-use subsystem instrumentation bridges, and built-in **Prometheus 0.0.4** and **OpenTelemetry** adapters.

Its design philosophy stays intentionally disciplined:

- **Zero core pollution**: `@sunx/core` contains no metrics or tracing code; if you do not install `@sunx/observability`, runtime behavior and overhead remain untouched.
- **Zero SDK lock-in**: application code targets only the plain `Telemetry` interface, never tying you to a specific Prometheus or OpenTelemetry SDK version.
- **Zero-PII & fault-isolated by default**: every built-in bridge enforces low-cardinality, privacy-safe labels and isolates all telemetry errors so monitoring failures never break business requests.

---

## 1. Observability Basics in Plain English

If you are new to backend metrics and distributed tracing, mastering just **4 building blocks** and **1 golden rule** will let you read 90% of production dashboards and alerts with confidence.

### The 4 Core Primitives: Counter, Histogram, Gauge, and Span

| Primitive | Everyday Analogy | How the Value Moves | What It Answers |
|---|---|---|---|
| **Counter** | A car's total odometer | **Only goes up** (resets to 0 on restart) | How many HTTP requests arrived? How many errors happened? How many emails were sent? Pair with `rate()` in Prometheus to compute RPS and error rates. |
| **Histogram** | Sorting bins by size/speed | Buckets each measurement into predefined thresholds (e.g. `<= 5ms`, `<= 25ms`, `<= 100ms`) | How slow are requests really? Computes **P50 / P95 / P99 latency** or payload byte-size distributions. |
| **Gauge / UpDownCounter** | A speedometer or water-level gauge | **Goes up and down**, showing a live point-in-time snapshot | How many WebSocket connections are open right now? Current memory usage? Current queue backlog depth? |
| **Span** | A multi-lap stopwatch for one request | Records start time, end time, status, and parent-child hierarchy for each step | Why did this checkout take 850ms? HTTP parsing 2ms → Cache lookup 1ms → Payment gateway 830ms → Queue enqueue 17ms — pinpointing the bottleneck immediately. |

:::tip Why latency dashboards use Histograms (P95 / P99) instead of averages

Suppose 99 out of 100 requests finish in `10ms`, while 1 request stalls for `10,000ms` (10 seconds). The plain average is roughly `110ms` — looking deceptively healthy even though 1% of your users waited 10 full seconds. A **Histogram** tracks how many observations fall into each latency bucket so you can calculate **P95 / P99 tail latency** and catch slow outliers before users complain.

:::

:::info Why does `Telemetry` define `counter`, `histogram`, and Spans without a built-in `gauge`?

The 6 subsystem bridges in `@sunx/observability` (HTTP, Cache, Storage, Queue, Schedule, Email) model event and operation streams, which are completely expressed through counters, histograms, and spans. Keeping `gauge` out of the minimal contract keeps the core interface tiny and uniform. When your app needs point-in-time gauges (such as active connections or pool utilization), record them directly via your OpenTelemetry `meter.createUpDownCounter()` / `createObservableGauge()` or extend a custom adapter.

:::

### The Golden Rule: Why Low-Cardinality Labels Matter

Metrics carry **labels (attributes)** so you can slice and filter dashboards — for example, grouping HTTP traffic by method and route.

**Cardinality** is the total number of distinct label-value combinations for a metric. In time-series databases such as Prometheus or VictoriaMetrics, **every unique label combination creates a separate time series** that lives in memory and index structures.

Compare these two habits to see why high-cardinality labels are the #1 cause of monitoring OOM crashes:

| Dimension | Safe Low-Cardinality Label | Dangerous High-Cardinality Label | Impact |
|---|---|---|---|
| HTTP route | `http.route: "/orders/:id"` (~50 route templates) | `path: "/orders/100001"` (1M orders = 1M series) | App & Prometheus **OOM crash** |
| Cache | `cache.namespace: "orders"` | `key: "user:98231:profile"` | Unbounded series growth on every key |
| Object storage | `storage.disk: "receipts"` | `objectKey: "2026/12/ord-9981.pdf"` | Series grow forever with file count |
| Job queue | `queue.job: "issue-receipt"` | `jobId: "0196e8c2-..."` | One new series per job; queries stall |
| Email | `email.template: "order-receipt"` | `to: "alice@example.com"` | Explodes memory **and leaks user PII** |

`@sunx/observability` enforces this guardrail at both the type and runtime layers:
- Attribute values are strictly limited to `string | number | boolean | undefined`;
- All 6 built-in bridges **never** emit cache keys, object keys, `jobId`, raw URLs, email addresses, subjects, or message bodies as labels;
- The built-in Prometheus exporter adds a `maxSeries` cap to stop accidental high-cardinality labels from exhausting memory.

---

## 2. Minimal `Telemetry` Contract & Side-Channel Isolation (`safeTelemetry()`)

The entire package revolves around a single 6-method optional interface (defined in `packages/observability/src/telemetry.ts`):

```ts
export type TelemetryAttributeValue = string | number | boolean | undefined;
export type TelemetryAttributes = Readonly<Record<string, TelemetryAttributeValue>>;

export type TelemetrySpanKind =
  | "server"
  | "client"
  | "producer"
  | "consumer"
  | "internal";

export interface TelemetryStartSpanOptions {
  /** Upstream parent trace context extracted from inbound headers (via extractContext()). */
  readonly parentContext?: unknown;
  /** Semantic span role; defaults to "internal". */
  readonly kind?: TelemetrySpanKind;
}

export interface TelemetrySpan {
  /** Update span attributes before ending (used by adapters such as OpenTelemetry). */
  setAttributes?(attributes: TelemetryAttributes): void;
  /** Attach an error or timeout reason to the span. */
  recordError?(error: unknown): void;
  /** End the span; bridges guarantee end() is called at most once per span. */
  end(attributes?: TelemetryAttributes): void;
}

export interface Telemetry {
  startSpan?(
    name: string,
    attributes?: TelemetryAttributes,
    options?: TelemetryStartSpanOptions,
  ): TelemetrySpan | undefined;
  withSpan?<T>(span: TelemetrySpan, run: () => T): T;
  readonly extractContext?: (headers: Headers) => unknown;
  readonly injectContext?: (carrier: Headers | Record<string, string>) => void;
  counter?(name: string, value?: number, attributes?: TelemetryAttributes): void;
  histogram?(name: string, value: number, attributes?: TelemetryAttributes): void;
}
```

- **Pay only for what you use**: implement only `counter` / `histogram` for Prometheus, only span hooks for tracing, or compose both together.

### Side-Channel Fault Isolation: `safeTelemetry()`

Think of telemetry like a **dashcam in a car** — if the dashcam freezes or its SD card fills up, the engine must keep running smoothly.

Every built-in bridge wraps telemetry invocations with the publicly exported `safeTelemetry()` helper:

- **Synchronous isolation**: catches synchronous throws and returns `undefined` so business code proceeds normally.
- **Asynchronous isolation**: detects returned `Promise` / `Thenable` values and attaches a silent `.catch()`, preventing `unhandledRejection` crashes.
- **Reusable in your own code**: import `safeTelemetry()` directly when writing custom domain instrumentation or adapters:

```ts
import { safeTelemetry, type Telemetry } from "@sunx/observability";

export function recordCheckoutCompleted(
  telemetry: Telemetry,
  channel: "web" | "mobile",
  durationMs: number,
): void {
  // Even if the backend throws or rejects asynchronously, checkout succeeds undisturbed
  safeTelemetry(() => telemetry.counter?.("orders.checkout.completed", 1, { channel }));
  safeTelemetry(() => telemetry.histogram?.("orders.checkout.duration", durationMs, { channel }));
}
```

---

## 3. Installation & Subpath Entry Points

```bash
bun add @sunx/observability
```

Prefer **subpath imports** in production so you only load the bridges and adapters you actually use (for example, importing `@sunx/observability/http` avoids loading `@sunx/schedule` or `@sunx/queue`):

| Subpath | Runtime Exports | Purpose |
|---|---|---|
| `@sunx/observability` | `safeTelemetry`, `httpTelemetry`, `cacheTelemetry`, `scheduleTelemetry`, `storageTelemetry`, `queueTelemetry`, `queueEventsTelemetry`, `emailTelemetry` | Core contract types, `safeTelemetry`, and aggregated entry point for all 6 bridges |
| `@sunx/observability/http` | `httpTelemetry` | Global `@sunx/http` middleware (spans, W3C propagation, RED metrics, passive abort guard) |
| `@sunx/observability/cache` | `cacheTelemetry` | `CacheObserver` bridge for `@sunx/cache` |
| `@sunx/observability/storage` | `storageTelemetry` | `StorageObserver` bridge for `@sunx/storage` |
| `@sunx/observability/queue` | `queueTelemetry`, `queueEventsTelemetry` | `QueueObserver` and Core `EventBus` bridges for `@sunx/queue` |
| `@sunx/observability/schedule` | `scheduleTelemetry` | Core `EventBus` bridge for `@sunx/schedule` runs and lifecycle |
| `@sunx/observability/email` | `emailTelemetry` | Zero-PII `EmailObserver` bridge for `@sunx/email` |
| `@sunx/observability/prometheus` | `createPrometheusTelemetry`, `DEFAULT_PROMETHEUS_BUCKETS`, `PROMETHEUS_CONTENT_TYPE` | Zero-dependency Prometheus 0.0.4 in-memory registry & `/metrics` handler |
| `@sunx/observability/otel` | `createOtelTelemetry`, `createOtelLogContextProvider` | Duck-typed OpenTelemetry adapter & `@sunx/logger` trace correlation provider |

---

## 4. All 6 Subsystem Bridges

Here is a quick-reference map of every metric emitted by the 6 bridges, followed by setup details for each:

| Subsystem | Bridge Function | Emitted Metrics | Key Low-Cardinality Labels |
|---|---|---|---|
| **HTTP** | `httpTelemetry(telemetry, options?)` | `http.server.requests`, `http.server.errors`, `http.server.duration` (ms) + Server Span | `http.request.method`, `http.route`, `http.response.status_code`, `http.response.outcome` |
| **Cache** | `cacheTelemetry(telemetry, options?)` | `cache.operations`, `cache.errors`, `cache.operation.duration` (ms) | `cache.operation`, `cache.outcome`, `cache.namespace`, `error.code` |
| **Storage** | `storageTelemetry(telemetry, options?)` | `storage.operations`, `storage.errors`, `storage.operation.duration` (ms), `storage.operation.bytes` (bytes) | `storage.operation`, `storage.driver`, `storage.outcome`, `storage.disk`, `error.code` |
| **Queue** | `queueTelemetry(...)` / `queueEventsTelemetry(...)` | `queue.jobs`, `queue.errors`, `queue.job.duration` (ms), `queue.job.delay` (ms), `queue.worker.lifecycle` | `queue.name`, `queue.job`, `queue.outcome`, `queue.driver`, `queue.worker.action`, `error.code` |
| **Schedule** | `scheduleTelemetry(app.events, telemetry)` | `schedule.runs`, `schedule.run.duration` (ms), `scheduler.lifecycle` | `schedule.id`, `schedule.outcome`, `schedule.skip.reason`, `scheduler.action` |
| **Email** | `emailTelemetry(telemetry, options?)` | `email.operations`, `email.errors`, `email.duration` (ms), `email.recipients` | `email.operation`, `email.outcome`, `email.transport`, `email.template`, `error.code` |

### 1. HTTP (`@sunx/observability/http`)

Mount `httpTelemetry()` as the **outermost** global middleware so it wraps downstream middleware, route handlers, `ErrorFilter` responses, and unmatched 404s:

```ts
import { HttpFactory } from "@sunx/http";
import { httpTelemetry } from "@sunx/observability/http";

const app = await HttpFactory.create(AppModule);

app.use(
  httpTelemetry(telemetry, {
    spanName: "http.server.request", // default
    ignore: (ctx) =>
      ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
  }),
);
```

Key semantic guarantees:

- **Low-cardinality route templates**: `http.route` records the matched route pattern (such as `"/orders/:id"`) and falls back to `"<unmatched>"` for 404s — never raw URLs.
- **W3C distributed trace propagation**: when `telemetry.extractContext` is implemented, extracts upstream `traceparent` / `tracestate` / `baggage` from `ctx.headers`, starts a server span with `{ parentContext, kind: "server" }`, and activates it via `withSpan()`.
- **Zero-allocation passive abort guard**: prefers `@sunx/http`'s passive `ctx.onAbort()` (falling back to `ctx.signal` on minimal mocks) without eagerly allocating an `AbortController` on the happy path; captures timeouts (`HttpError(408/504)` or `TimeoutError` → `outcome="timeout"`) and client disconnects (`outcome="aborted"`) with single-settlement protection so spans never leak.
- **Consistent error-rate semantics**: every settled request (including throws, timeouts, and aborts) increments `http.server.requests`; **4xx** responses/errors record `outcome="client_error"` and do **not** increment `http.server.errors`; only **5xx** (`server_error`), unknown non-`HttpError` exceptions (`error`), and `timeout` increment `http.server.errors`.

### 2. Cache (`@sunx/observability/cache`)

Implements `@sunx/cache`'s `CacheObserver` contract for `CacheModule.forRoot()` or `createCache()`:

```ts
import { CacheModule } from "@sunx/cache";
import { cacheTelemetry } from "@sunx/observability/cache";

const cacheModule = CacheModule.forRoot({
  namespace: "orders",
  observer: cacheTelemetry(telemetry, {
    namespace: "orders",                  // emitted as cache.namespace (empty strings ignored)
    attributes: { "cache.tier": "l1+l2" }, // static low-cardinality tags; built-in cache.* always win
  }),
});
```

- **Metrics**: `cache.operations` (Counter), `cache.errors` (Counter), `cache.operation.duration` (Histogram, ms).
- **Attributes**: `cache.operation`, `cache.outcome` (`hit` / `miss` / `success` / `error`), optional `cache.namespace` and static `attributes`, plus `error.code` (e.g. `SXC3003`) on `cache.errors`. Never records cache keys.

### 3. Storage (`@sunx/observability/storage`)

Implements `@sunx/storage`'s `StorageObserver` contract for both single-disk and multi-disk configurations:

```ts
import { LocalStorageDriver, StorageModule } from "@sunx/storage";
import { storageTelemetry } from "@sunx/observability/storage";

const storageModule = StorageModule.forRoot({
  default: "receipts",
  disks: {
    receipts: {
      driver: new LocalStorageDriver({ root: "./data/receipts" }),
      observer: storageTelemetry(telemetry, {
        disk: "receipts",
        attributes: { "storage.region": "us-east" },
      }),
    },
  },
});
```

- **Metrics**: `storage.operations` (Counter), `storage.errors` (Counter), `storage.operation.duration` (Histogram, ms), `storage.operation.bytes` (Histogram, bytes — recorded only when non-negative finite `bytes` is present).
- **Attributes**: `storage.operation`, `storage.driver` (fallback `"<unknown>"`), `storage.outcome` (`success` / `miss` / `error`), optional `storage.disk` and static `attributes`, plus `error.code` (e.g. `SXT7003`) on `storage.errors`. Never records object keys.

### 4. Queue (`@sunx/observability/queue`)

Ships two complementary hooks:

- `queueTelemetry(telemetry, options?)`: implements `QueueObserver` for `QueueModule.forRoot({ observers: [...] })` and captures machine-readable `error.code` (`SXQ8xxx`) directly from `QueueError` instances.
- `queueEventsTelemetry(app.events, telemetry, options?)`: subscribes to all 9 Core `EventBus` `QUEUE_EVENTS`, additionally emitting `queue.worker.lifecycle` for worker start/stop events, and returns an idempotent `uninstall()` function.

```ts
import { MemoryQueueDriver, QueueModule } from "@sunx/queue";
import { queueEventsTelemetry, queueTelemetry } from "@sunx/observability/queue";

// Option 1 (recommended): QueueObserver — includes machine-readable error.code
const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [
    queueTelemetry(telemetry, {
      driver: "memory",
      attributes: { "queue.cluster": "primary" },
    }),
  ],
});

// Option 2: Core EventBus subscription — also tracks worker start/stop lifecycle
const uninstallQueueMetrics = queueEventsTelemetry(app.events, telemetry, {
  driver: "memory",
});
```

:::warning Do not attach both hooks to the same `Telemetry` instance

Attaching both `queueTelemetry()` and `queueEventsTelemetry()` to the same `Telemetry` backend will double-count every job metric.
- Choose `queueTelemetry()` when you want `error.code` on failures (and optionally listen to `QUEUE_EVENTS.WorkerStarted` / `WorkerStopped` separately if you also want worker lifecycle counts).
- Choose `queueEventsTelemetry()` when you prefer a single side-channel `EventBus` subscription covering both jobs and worker lifecycle.

:::

- **Metrics & nuances**:
  - `queue.jobs` (Counter): covers all 7 `queue.outcome` states (`enqueued` / `started` / `completed` / `retrying` / `failed` / `deadLettered` / `timedOut`).
  - `queue.errors` (Counter): increments only on `failed` / `deadLettered` / `timedOut` (`retrying` is not counted as a terminal error).
  - `queue.job.duration` (Histogram, ms): in `queueEventsTelemetry`, `JobTimedOut` falls back to `timeout` if `durationMs` is missing.
  - `queue.job.delay` (Histogram, ms): `retrying` records all non-negative backoff delays (including `0ms`), whereas `enqueued` records only `delayMs > 0` so non-delayed jobs do not skew delay percentiles.
  - `queue.worker.lifecycle` (Counter, `queueEventsTelemetry` only): emits `queue.name`, `queue.worker.action` (`started` / `stopped`), and optional `queue.driver`.
- **Low-cardinality guarantee**: emits only `queue.name`, `queue.job` (fallback `"<unknown>"`), `queue.outcome`, `queue.driver`, and `error.code` — never `jobId` or job payloads.

### 5. Schedule (`@sunx/observability/schedule`)

Subscribes to `@sunx/schedule` events on the Core `EventBus` and returns a strictly idempotent `uninstall()` function (subscriptions are also cleaned up automatically on app shutdown):

```ts
import { scheduleTelemetry } from "@sunx/observability/schedule";

const uninstallScheduleMetrics = scheduleTelemetry(app.events, telemetry);
```

- **Metrics**: `schedule.runs` (Counter), `schedule.run.duration` (Histogram, ms; `ScheduleTimedOut` falls back to `timeout` when `durationMs` is absent), `scheduler.lifecycle` (Counter).
- **Attributes**: `schedule.id` (fallback `"<unknown>"`), `schedule.outcome` (`succeeded` / `failed` / `timedOut` / `skipped`), `schedule.skip.reason` (attached only on `skipped` with a non-empty `reason`), and `scheduler.action` (`started` / `stopping` / `stopped`).

### 6. Email (`@sunx/observability/email`)

Implements `@sunx/email`'s `EmailObserver` contract and pairs with `onBeforeSend` to inject W3C `traceparent` headers into outbound messages:

```ts
import { EmailModule, MemoryEmailTransport } from "@sunx/email";
import { emailTelemetry } from "@sunx/observability/email";

const emailModule = EmailModule.forRoot({
  from: "no-reply@acme.dev",
  transport: new MemoryEmailTransport(),
  onBeforeSend: ({ headers }) => telemetry.injectContext?.(headers),
  observer: emailTelemetry(telemetry, {
    transport: "resend",
    template: "transactional", // default template name; per-observation template takes precedence
    attributes: { service: "orders" },
  }),
});
```

- **Metrics**: `email.operations` (Counter across `send` / `sendBatch` / `verify` / `close`), `email.errors` (Counter), `email.duration` (Histogram, ms), `email.recipients` (Counter summing positive finite `recipientCount`).
- **Attributes**: `email.operation`, `email.outcome`, optional `email.transport` (`options.transport` takes precedence over observation), `email.template` (observation takes precedence over `options.template`), `error.code` on errors (e.g. `SXE9003`), and static `attributes`. Never writes recipient/sender addresses, subjects, or bodies to any label.

---

## 5. Complete Runnable Demo: Wiring All 6 Subsystems Together

`@sunx/observability` intentionally avoids shipping a heavyweight DI wrapper module so `@sunx/core` stays telemetry-free. Instead, pass your single `Telemetry` instance into each subsystem directly. Whenever controllers or services also want to emit custom business metrics or call `injectContext()`, expose that instance through a 5-line `@sunx/core` `createToken<Telemetry>()` module.

The runnable Bun demo below wires **HTTP, Cache, Storage, Queue, Schedule, Email, and custom domain metrics** to the built-in Prometheus exporter and verifies everything zero-port via `app.inject()`:

```ts
import { Cache, CacheModule } from "@sunx/cache";
import { createLogger, createToken, defineModule, Injectable } from "@sunx/core";
import { EmailModule, Mailer, MemoryEmailTransport } from "@sunx/email";
import { Controller, Get, HttpFactory, HttpModule } from "@sunx/http";
import type { Telemetry } from "@sunx/observability";
import { cacheTelemetry } from "@sunx/observability/cache";
import { emailTelemetry } from "@sunx/observability/email";
import { httpTelemetry } from "@sunx/observability/http";
import { createPrometheusTelemetry } from "@sunx/observability/prometheus";
import { queueTelemetry } from "@sunx/observability/queue";
import { scheduleTelemetry } from "@sunx/observability/schedule";
import { storageTelemetry } from "@sunx/observability/storage";
import { MemoryQueueDriver, QueueManager, QueueModule } from "@sunx/queue";
import { ScheduleModule, Scheduler } from "@sunx/schedule";
import { MemoryStorageDriver, Storage, StorageModule } from "@sunx/storage";

// 1. Optional DI token so domain services/controllers can also emit custom metrics
const TELEMETRY = createToken<Telemetry>("app:telemetry");

// 2. Create the zero-dependency Prometheus in-memory registry
const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api", env: "production" },
  histogramBuckets: {
    "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
  },
  maxSeries: 5_000,
});

const metricsHandler = prometheus.createHandler();

// 3. Controller exercising Cache, Storage, Queue, Mailer + custom counter + /metrics endpoint
@Injectable()
@Controller()
class OrdersController {
  static readonly inject = [Cache, Storage, QueueManager, Mailer, TELEMETRY] as const;

  constructor(
    private readonly cache: Cache,
    private readonly storage: Storage,
    private readonly queues: QueueManager,
    private readonly mailer: Mailer,
    private readonly telemetry: Telemetry,
  ) {}

  @Get("/orders/:id")
  async getOrder() {
    await this.cache.set("order:1001", { id: "1001", total: 99 });
    const cached = await this.cache.get("order:1001");
    await this.storage.put("receipts/1001.json", JSON.stringify(cached));
    await this.queues.queue("receipts").enqueue("issue-receipt", { orderId: "1001" });
    await this.mailer.send({
      to: "buyer@example.com",
      subject: "Order confirmed",
      text: "Thanks for your order!",
    });

    // Custom low-cardinality domain counter
    this.telemetry.counter?.("orders.viewed", 1, { channel: "web" });
    return { ok: true, cached };
  }

  @Get("/metrics")
  metrics(): Response {
    return metricsHandler();
  }
}

// 4. Wire Cache, Storage, Queue, and Email bridges into their modules
const telemetryModule = defineModule({
  name: "TelemetryModule",
  providers: [{ provide: TELEMETRY, useValue: prometheus }],
  exports: [TELEMETRY],
});

const cacheModule = CacheModule.forRoot({
  namespace: "orders",
  observer: cacheTelemetry(prometheus, { namespace: "orders" }),
});

const storageModule = StorageModule.forRoot({
  driver: new MemoryStorageDriver(),
  observer: storageTelemetry(prometheus, { disk: "receipts" }),
});

const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [queueTelemetry(prometheus, { driver: "memory" })],
});

const emailModule = EmailModule.forRoot({
  from: "no-reply@acme.dev",
  transport: new MemoryEmailTransport(),
  onBeforeSend: ({ headers }) => prometheus.injectContext?.(headers),
  observer: emailTelemetry(prometheus, { transport: "memory" }),
});

const ordersModule = defineModule({
  name: "OrdersModule",
  imports: [telemetryModule, cacheModule, storageModule, queueModule, emailModule],
  providers: [OrdersController],
});

const appModule = defineModule({
  name: "AppModule",
  imports: [
    ordersModule,
    ScheduleModule.forRoot(),
    HttpModule.forRoot({
      modules: [ordersModule],
      server: { port: 0 },
    }),
  ],
});

// 5. Boot app and attach HTTP (outermost) + Schedule bridges
const app = await HttpFactory.create(appModule, {
  logger: createLogger({ level: "silent" }),
});

app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) =>
      ctx.path === "/metrics" || ctx.path === "/livez" || ctx.path === "/readyz",
  }),
);

const uninstallSchedule = scheduleTelemetry(app.events, prometheus);

try {
  // Run a scheduled task
  const scheduler = app.get(Scheduler);
  scheduler.add(
    { id: "cleanup-expired-orders", kind: "interval", milliseconds: 60_000, enabled: false },
    async () => {},
  );
  await scheduler.start();
  await scheduler.trigger("cleanup-expired-orders");

  // Trigger an HTTP request and scrape /metrics
  await app.inject("/orders/1001");
  const scrapeRes = await app.inject("/metrics");
  console.log(await scrapeRes.text());
} finally {
  uninstallSchedule();
  await app.close();
}
```

When you run this script, you immediately get:
- Clean Prometheus series for all 6 subsystems (`orders_api_http_*`, `orders_api_cache_*`, `orders_api_storage_*`, `orders_api_queue_*`, `orders_api_schedule_*`, `orders_api_email_*`) plus `orders_api_orders_viewed`;
- Normalized `http_route="/orders/:id"` with no `1001` ID leak;
- `/metrics` excluded from `http_server_requests` via `ignore`;
- Zero leaked PII (`buyer@example.com`), cache keys (`order:1001`), or object keys (`receipts/1001.json`).

---

## Further Reading

- [OpenTelemetry, Prometheus & Custom Adapters](./otel-and-prometheus) — Deep dive into zero-dependency Prometheus `/metrics` scraping, duck-typed OpenTelemetry tracing with zero-split `@sunx/logger` correlation, fault-isolated multi-backend composition, and custom `Telemetry` adapters.
- [Structured Logging (`@sunx/logger`)](/en/ops/logger) — End-to-end `traceId` / `spanId` log pipelines and field redaction.
- [Production Blueprint](/en/ops/production-blueprint) — Full production architecture combining logging, metrics, idempotency, and resilience policies.
