---
title: OpenTelemetry, Prometheus & Custom Adapters
---

# OpenTelemetry, Prometheus & Custom Adapters

Once the 6 subsystem bridges are wired up, the next decision is where to ship your metrics and traces. `@sunx/observability` ships two **zero-third-party-dependency** backend adapters out of the box, and because `Telemetry` is a plain structural interface, you can combine multiple backends or implement your own sink in minutes.

- **Want a zero-dependency Prometheus `/metrics` scrape endpoint** → use `@sunx/observability/prometheus`
- **Want distributed tracing + OTLP metrics + shared `traceId` in logs** → use `@sunx/observability/otel`
- **Want BOTH Prometheus scraping AND OpenTelemetry Collector in production** → compose them with a fault-isolated wrapper
- **Want StatsD / Datadog / console output, or deterministic unit-test assertions** → implement `Telemetry` directly

---

## 1. Zero-Dependency Prometheus `/metrics` Exporter (`@sunx/observability/prometheus`)

If your monitoring stack scrapes Prometheus endpoints (Prometheus, VictoriaMetrics, Grafana Agent), you do not even need `prom-client` — `@sunx/observability/prometheus` ships a complete in-memory **Prometheus text exposition 0.0.4** registry and renderer.

### Options & Methods Reference

| Option / Method | Type / Default | Description |
|---|---|---|
| `prefix` | `string` (optional) | Global metric prefix, sanitized and joined with `_` (e.g. `"orders_api"` + `"http.server.requests"` → `orders_api_http_server_requests`) |
| `buckets` | `readonly number[]` | Default histogram upper bounds; defaults to `DEFAULT_PROMETHEUS_BUCKETS` (`[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]` ms), deduplicated, sorted ascending, and filtered for finite numbers |
| `histogramBuckets` | `Record<string, readonly number[]>` | Per-metric bucket overrides (matches raw dotted names or sanitized underscore names), e.g. byte buckets for `storage.operation.bytes` |
| `defaultLabels` | `TelemetryAttributes` | Static default labels attached to every exported series (e.g. `{ service: "orders-api", env: "prod" }`); per-call attributes override same-name defaults |
| `maxSeries` | `number` (optional) | **Cardinality guard**: once unique label combinations reach `maxSeries`, new series are silently dropped while existing series continue updating — preventing accidental OOM. Omit or pass `<= 0` for unlimited |
| `prometheus.render()` | `() => string` | Renders a deterministically code-point-sorted Prometheus 0.0.4 text snapshot (handy for tests or custom handlers) |
| `prometheus.createHandler()` | `() => () => Response` | Returns a ready-to-mount HTTP handler with `Content-Type: text/plain; version=0.0.4; charset=utf-8` (`PROMETHEUS_CONTENT_TYPE`) and `Cache-Control: no-store` |
| `prometheus.reset()` | `() => void` | Clears all collected series and restores the full `maxSeries` quota |

Built-in spec safeguards:
- Sanitizes dotted/hyphenated metric and label names to underscores (prefixing leading digits with `_`);
- Strictly escapes `\`, `"`, and `\n` in label values;
- Protects the reserved histogram `le` label from being overwritten by user attributes;
- Silently ignores counter/histogram type collisions on the same metric name so `# TYPE` blocks always stay valid.

### Mounting `/metrics` on `@sunx/http`

```ts
import { Injectable } from "@sunx/core";
import { Controller, Get, HttpFactory } from "@sunx/http";
import { httpTelemetry } from "@sunx/observability/http";
import { createPrometheusTelemetry } from "@sunx/observability/prometheus";

export const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: {
    service: "orders-api",
    env: Bun.env.NODE_ENV ?? "development",
  },
  histogramBuckets: {
    // Use byte-oriented buckets for storage payload sizes instead of ms buckets
    "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
  },
  maxSeries: 5_000,
});

@Injectable()
@Controller()
export class MetricsController {
  readonly #handle = prometheus.createHandler();

  @Get("/metrics")
  metrics(): Response {
    return this.#handle();
  }
}

// Always ignore /metrics and health probes so scrape traffic does not pollute HTTP metrics
const app = await HttpFactory.create(AppModule);
app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) =>
      ctx.path === "/metrics" || ctx.path === "/livez" || ctx.path === "/readyz",
  }),
);
```

In unit tests or diagnostic scripts, call `prometheus.render()` directly to inspect the text exposition output:

```ts
const snapshot = prometheus.render();
console.log(snapshot);
```

### Real Prometheus 0.0.4 Text Exposition Sample

After serving a single `GET /orders/1001` request (touching Cache, Storage, Queue, and Email), scraping `GET /metrics` returns output like this:

```text
# TYPE orders_api_cache_operations counter
orders_api_cache_operations{cache_namespace="orders",cache_operation="get",cache_outcome="hit",env="production",service="orders-api"} 1
orders_api_cache_operations{cache_namespace="orders",cache_operation="set",cache_outcome="success",env="production",service="orders-api"} 1

# TYPE orders_api_email_operations counter
orders_api_email_operations{email_operation="send",email_outcome="success",email_transport="memory",env="production",service="orders-api"} 1

# TYPE orders_api_email_recipients counter
orders_api_email_recipients{email_operation="send",email_outcome="success",email_transport="memory",env="production",service="orders-api"} 1

# TYPE orders_api_http_server_duration histogram
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="5"} 0
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="10"} 1
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="25"} 1
...
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="+Inf"} 1
orders_api_http_server_duration_sum{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 5.5232
orders_api_http_server_duration_count{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1

# TYPE orders_api_http_server_requests counter
orders_api_http_server_requests{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1

# TYPE orders_api_queue_jobs counter
orders_api_queue_jobs{env="production",queue_driver="memory",queue_job="issue-receipt",queue_name="receipts",queue_outcome="enqueued",service="orders-api"} 1

# TYPE orders_api_storage_operation_bytes histogram
orders_api_storage_operation_bytes_bucket{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success",le="512"} 1
orders_api_storage_operation_bytes_bucket{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success",le="+Inf"} 1
orders_api_storage_operation_bytes_sum{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success"} 24
orders_api_storage_operation_bytes_count{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success"} 1
```

:::tip Two starter PromQL queries for Grafana

Once Prometheus is scraping `/metrics`, these two queries give you instant traffic and tail-latency panels:

```text
# 1. Requests per second (RPS) by route over the last 5 minutes
sum by (http_route) (rate(orders_api_http_server_requests[5m]))

# 2. P95 response latency (ms) by route over the last 5 minutes
histogram_quantile(
  0.95,
  sum by (http_route, le) (rate(orders_api_http_server_duration_bucket[5m]))
)
```

:::

---

## 2. Zero-Dependency OpenTelemetry Adapter (`@sunx/observability/otel`)

`@sunx/observability/otel` accepts your installed `@opentelemetry/api` objects through **structural duck-typed interfaces** (`Otel*Like`). The package itself has **no dependency on `@opentelemetry/api`**, works with any OpenTelemetry v1.x version, and never breaks type-checking or bundling when OTel is not installed.

### What `createOtelTelemetry(options)` Handles Automatically

Pass only the pieces you need (for example, omit `meter` if you prefer Prometheus for metrics):

| Option | Enabled `Telemetry` Methods | Built-in Handling |
|---|---|---|
| `tracer` | `startSpan` | Maps `"internal" \| "server" \| "client" \| "producer" \| "consumer"` to OTel `SpanKind` (`0`–`4`); forwards `parentContext`; strips `undefined` attributes; avoids duplicate `setAttributes` + `end` writes; `recordError` calls both `recordException` and `setStatus({ code: ERROR, message })` |
| `context` + `trace` (with `tracer`) | `withSpan` | Activates the span via `context.with(trace.setSpan(...), run)`, preferring the span's `parentContext` so extracted W3C `baggage` is preserved |
| `propagation` (with `context`) | `extractContext`, `injectContext` | Ships a case-insensitive Web `Headers` getter plus setters for both `Headers` and `Record<string, string>` (W3C `traceparent` / `tracestate` / `baggage`) |
| `meter` | `counter`, `histogram` | Lazily caches OTel `Counter` and `Histogram` instruments by metric name to avoid recreating instruments on the hot path |
| `SpanStatusCode` | Error status value | Optional; defaults to the spec value `ERROR = 2` |

### Zero Trace Split: Linking OpenTelemetry with `@sunx/logger`

A classic debugging headache in microservices is **Trace Split**: your tracing backend shows one `traceId`, while your structured logs record a different one.

Adding `createOtelLogContextProvider(trace)` to `@sunx/logger` links them in a single line — it reads the active OTel span's `spanContext()`, filters out invalid all-zero `traceId`/`spanId` contexts, and isolates any errors:

```ts
import {
  context,
  metrics,
  propagation,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { HttpFactory } from "@sunx/http";
import {
  ConsoleTransport,
  createStructuredLogger,
  jsonFormat,
} from "@sunx/logger";
import { httpLogging } from "@sunx/logger/http";
import { httpTelemetry } from "@sunx/observability/http";
import {
  createOtelLogContextProvider,
  createOtelTelemetry,
} from "@sunx/observability/otel";

// 1. Build the duck-typed OTel Telemetry adapter (assuming NodeSDK / OTLP Exporter is initialized at startup)
export const otelTelemetry = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  meter: metrics.getMeter("orders-api"),
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// 2. Link active OTel spans into @sunx/logger in 1 line
export const logger = createStructuredLogger({
  contextProviders: [createOtelLogContextProvider(trace)],
  transports: [new ConsoleTransport({ format: jsonFormat() })],
});

// 3. Golden middleware order: httpTelemetry MUST come before httpLogging
const app = await HttpFactory.create(AppModule, { logger });
const ignore = (ctx: { path: string }) =>
  ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics";

app.use(
  httpTelemetry(otelTelemetry, { ignore }), // Extracts traceparent & activates Server Span via withSpan
  httpLogging(logger, { ignore }),          // Automatically adopts the exact same traceId & spanId
);

// 4. Propagate W3C traceparent & baggage on outbound downstream calls
export async function reserveInventory(orderId: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  otelTelemetry.injectContext?.(headers);
  return fetch("http://inventory.internal/reserve", {
    method: "POST",
    headers,
    body: JSON.stringify({ orderId }),
  });
}
```

:::info Why `httpTelemetry` must be mounted before `httpLogging`

`httpTelemetry` extracts the upstream `traceparent` header, starts the server span, and runs `next()` inside `withSpan()`. Everything downstream — including `httpLogging` and every `logger.info()` / `logger.error()` inside your controllers — then reads the exact same `traceId` and `spanId` through `createOtelLogContextProvider(trace)`. When you call downstream Service B with `injectContext(headers)`, Service B's `httpTelemetry` inherits the same `traceId`, keeping logs and traces unified across services.

:::

---

## 3. Composing Multiple Backends & DI (`composeTelemetry` + `ObservabilityModule`)

A very common production pattern is:
- Send **distributed traces** to an OpenTelemetry Collector (Tempo / Jaeger / Datadog);
- Export **metrics** simultaneously to a local Prometheus `/metrics` endpoint (fast, resilient to Collector blips) and optionally to an OpenTelemetry `Meter`.

`@sunx/observability` exports `composeTelemetry(...sinks)` (with per-sink fault isolation) and `ObservabilityModule` (exporting the `TELEMETRY` token) directly from its root entry:

```ts
import {
  composeTelemetry,
  createOtelTelemetry,
  createPrometheusTelemetry,
  ObservabilityModule,
} from "@sunx/observability";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api" },
  maxSeries: 5_000,
});

const otel = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  meter: metrics.getMeter("orders-api"), // Omit meter if you only want metrics in Prometheus
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// Traces -> OTel; Metrics -> BOTH Prometheus (/metrics) AND OTel Meter (each sink fault-isolated)
export const telemetry = composeTelemetry(otel, prometheus);

// Optional: share across DI modules via ObservabilityModule.forRoot(telemetry) & TELEMETRY token
const obsModule = ObservabilityModule.forRoot(telemetry);
```

---

## 4. Custom `Telemetry` Adapter Recipes

Whether you are integrating DogStatsD, an internal metrics gateway, local console output, or deterministic unit-test assertions, you only need to implement the subset of `Telemetry` methods you care about.

### Demo 1: Zero-Dependency StatsD / DogStatsD Adapter

This adapter formats `counter` and `histogram` calls into DogStatsD line protocol (`#key:value` tags). Wire the `send` callback to a Bun UDP socket, an HTTP batcher, or `console.log` during local development:

```ts
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "@sunx/observability";

export interface StatsdTelemetryOptions {
  /** Metric prefix, e.g. "orders_api". */
  readonly prefix?: string;
  /** Static default tags appended to every line. */
  readonly defaultTags?: TelemetryAttributes;
  /** Underlying transport sink (UDP socket, batch queue, or console logger). */
  readonly send: (line: string) => void;
}

function formatTags(
  defaults: TelemetryAttributes | undefined,
  attributes: TelemetryAttributes | undefined,
): string {
  const merged: Record<string, string | number | boolean> = {};
  for (const source of [defaults, attributes]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  const pairs = Object.entries(merged)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${String(v).replace(/[,|\n]/g, "_")}`);
  return pairs.length > 0 ? `|#${pairs.join(",")}` : "";
}

export function createStatsdTelemetry(options: StatsdTelemetryOptions): Telemetry {
  const prefix = options.prefix ? `${options.prefix}.` : "";

  return {
    counter(name, value = 1, attributes) {
      if (!Number.isFinite(value) || value < 0) return;
      const tags = formatTags(options.defaultTags, attributes);
      safeTelemetry(() => options.send(`${prefix}${name}:${value}|c${tags}`));
    },
    histogram(name, value, attributes) {
      if (!Number.isFinite(value)) return;
      const tags = formatTags(options.defaultTags, attributes);
      safeTelemetry(() => options.send(`${prefix}${name}:${value}|h${tags}`));
    },
  };
}

// Local dev preview (swap send for a UDP/HTTP transport in production)
const statsd = createStatsdTelemetry({
  prefix: "orders_api",
  defaultTags: { env: "dev" },
  send: (line) => console.log(`[statsd] ${line}`),
});

statsd.counter?.("http.server.requests", 1, { "http.route": "/orders/:id" });
// Output: [statsd] orders_api.http.server.requests:1|c|#env:dev,http.route:/orders/:id
```

### Demo 2: In-Memory Test Adapter (`createInMemoryTelemetry`)

In unit and integration tests, you often want to assert that 4xx responses do not increment `http.server.errors`, that no user IDs leak into metric labels, and that every started span is ended cleanly — without spinning up Prometheus or an OTel Collector:

```ts
import type {
  Telemetry,
  TelemetryAttributes,
  TelemetrySpan,
  TelemetryStartSpanOptions,
} from "@sunx/observability";

export interface RecordedMetric {
  readonly name: string;
  readonly value: number;
  readonly attributes?: TelemetryAttributes;
}

export interface RecordedSpan {
  readonly name: string;
  readonly kind?: string;
  attributes: TelemetryAttributes;
  error?: unknown;
  ended: boolean;
}

export function createInMemoryTelemetry() {
  const counters: RecordedMetric[] = [];
  const histograms: RecordedMetric[] = [];
  const spans: RecordedSpan[] = [];

  const telemetry: Telemetry = {
    startSpan(
      name: string,
      attributes?: TelemetryAttributes,
      options?: TelemetryStartSpanOptions,
    ): TelemetrySpan {
      const record: RecordedSpan = {
        name,
        kind: options?.kind,
        attributes: { ...attributes },
        ended: false,
      };
      spans.push(record);
      return {
        setAttributes(attrs) {
          record.attributes = { ...record.attributes, ...attrs };
        },
        recordError(err) {
          record.error = err;
        },
        end(attrs) {
          if (attrs) {
            record.attributes = { ...record.attributes, ...attrs };
          }
          record.ended = true;
        },
      };
    },
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };

  return {
    telemetry,
    counters,
    histograms,
    spans,
    /** Sums recorded counter values matching a metric name and optional label subset. */
    countOf(
      name: string,
      match?: Partial<Record<string, string | number | boolean>>,
    ): number {
      return counters
        .filter((item) => {
          if (item.name !== name) return false;
          if (!match) return true;
          return Object.entries(match).every(
            ([k, v]) => item.attributes?.[k] === v,
          );
        })
        .reduce((sum, item) => sum + item.value, 0);
    },
    reset() {
      counters.length = 0;
      histograms.length = 0;
      spans.length = 0;
    },
  };
}
```

Use it directly in `bun test`:

```ts
import { expect, test } from "bun:test";
import { cacheTelemetry } from "@sunx/observability/cache";
import { createInMemoryTelemetry } from "./in-memory-telemetry.ts";

test("cache hit records counter and duration without leaking business key", () => {
  const mem = createInMemoryTelemetry();
  const observer = cacheTelemetry(mem.telemetry, { namespace: "orders" });

  observer.onOperation?.({
    operation: "get",
    outcome: "hit",
    durationMs: 1.4,
  });

  expect(
    mem.countOf("cache.operations", {
      "cache.namespace": "orders",
      "cache.operation": "get",
      "cache.outcome": "hit",
    }),
  ).toBe(1);
  expect(mem.countOf("cache.errors")).toBe(0);
  expect(mem.histograms).toHaveLength(1);
});
```

:::tip Three rules of thumb for custom `Telemetry` adapters

1. **Implement only what you need**: leave unused methods `undefined` — every bridge checks optional methods safely.
2. **Guard external SDK calls with `safeTelemetry()`**: wrap network I/O or third-party client invocations so errors and rejected promises never escape into business logic.
3. **Validate numbers and guard cardinality**: drop `NaN`, `Infinity`, and negative counter values, and never put user IDs, raw URLs, or email addresses into metric labels.

:::

---

## Further Reading

- Back to [Core Concepts & 6 Subsystem Bridges](./)
- [Structured Logging (`@sunx/logger`)](/en/ops/logger) — End-to-end `AsyncLocalStorage` and W3C `traceparent` log tracing across HTTP, Queue, and Email.
- [Production Blueprint](/en/ops/production-blueprint) — Complete service blueprint combining Prometheus, OpenTelemetry, logging, idempotency, and resilience policies.
