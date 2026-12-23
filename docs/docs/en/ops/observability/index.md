---
title: Overview
---

# Overview

`@sunxjs/observability` provides **zero-third-party-runtime-dependency** observability infrastructure across the Sunx ecosystem: a minimal `Telemetry` contract, ready-to-use bridges for **11 subsystems** (HTTP, RPC, SQL, Auth, Cache, Storage, Queue, Schedule, Email, Idempotency, Resilience), plus a built-in **Prometheus 0.0.4 exporter** and **OpenTelemetry adapter**.

Its design principles are intentionally disciplined:

- **Zero core pollution**: No metrics or tracing hooks are injected into `@sunxjs/core`; when unused, runtime overhead is zero.
- **Zero SDK lock-in**: Application code targets the `Telemetry` interface rather than a specific Prometheus or OpenTelemetry SDK version.
- **Low-cardinality & fail-safe**: Every built-in bridge enforces low-cardinality, zero-PII attributes and isolates telemetry failures via `safeTelemetry()`.

## Installation

```bash
bun add @sunxjs/core @sunxjs/observability
```

All **11 subsystem bridges** (`@sunxjs/observability/http`, `/rpc`, `/sql`, `/auth`, `/cache`, `/storage`, `/queue`, `/schedule`, `/email`, `/idempotency`, `/resilience`), the **Prometheus 0.0.4 exporter** (`/prometheus`), and the **OpenTelemetry adapter** (`/otel`; install `@opentelemetry/api` when used) ship in this single zero-dependency package.

---

## 1. Core Primitives & Low-Cardinality Discipline

### Four Core Primitives

| Primitive | Behavior | Typical Use Case |
|---|---|---|
| **Counter** | **Monotonically increasing** (resets on restart) | Total requests, total errors, emails sent; pair with PromQL `rate()` for QPS & error rates |
| **Histogram** | Places observations into configured buckets (e.g. `<= 5ms`, `<= 100ms`) | Compute **P50 / P95 / P99 tail latency** or payload byte size distributions |
| **Gauge / UpDownCounter** | **Goes up and down** (instantaneous reading) | Active WebSocket connections, live queue depth (add via OTel Meter when needed) |
| **Span** | Start/end timestamps, status, and parent-child tree | Break down where latency was spent across HTTP, RPC, cache, and queue hops |

### The Low-Cardinality Rule (Preventing OOM & PII Leaks)

In Prometheus and similar time-series databases, **every unique combination of label values creates a permanent in-memory time series**:

| Dimension | Safe Low-Cardinality | Dangerous High-Cardinality | Risk |
|---|---|---|---|
| HTTP Route | `http.route: "/orders/:id"` | `path: "/orders/100001"` | 1M orders = 1M series → **OOM** |
| RPC Method | `rpc.method: "orders.create"` | `requestId: "0196e8c2-..."` | Unbounded series growth |
| Cache | `cache.namespace: "orders"` | `key: "user:98231:profile"` | Every key creates an eternal series |
| Storage | `storage.disk: "receipts"` | `objectKey: "2026/12/ord-9981.pdf"` | Series scale with file count |
| Queue | `queue.job: "issue-receipt"` | `jobId: "0196e8c2-..."` | Queries freeze |
| Email | `email.template: "order-receipt"` | `to: "alice@example.com"` | OOM + **PII leak** |

All 7 built-in bridges forbid cache keys, object keys, `jobId`, raw URLs, email addresses, and payloads in metric labels, and the Prometheus exporter adds a `maxSeries` hard cap.

---

## 2. Minimal `Telemetry` Contract & Fault Isolation

### The 6-Method `Telemetry` Interface

```ts
export type TelemetryAttributeValue = string | number | boolean | undefined;
export type TelemetryAttributes = Readonly<Record<string, TelemetryAttributeValue>>;
export type TelemetrySpanKind = "server" | "client" | "producer" | "consumer" | "internal";

export interface TelemetryStartSpanOptions {
  readonly parentContext?: unknown;
  readonly kind?: TelemetrySpanKind;
}

export interface TelemetrySpan {
  setAttributes?(attributes: TelemetryAttributes): void;
  recordError?(error: unknown): void;
  end(attributes?: TelemetryAttributes): void;
}

export interface Telemetry {
  startSpan?(name: string, attributes?: TelemetryAttributes, options?: TelemetryStartSpanOptions): TelemetrySpan | undefined;
  withSpan?<T>(span: TelemetrySpan, run: () => T): T;
  readonly extractContext?: (headers: Headers) => unknown;
  readonly injectContext?: (carrier: Headers | Record<string, string>) => void;
  counter?(name: string, value?: number, attributes?: TelemetryAttributes): void;
  histogram?(name: string, value: number, attributes?: TelemetryAttributes): void;
}
```

### `safeTelemetry`, `composeTelemetry`, and `ObservabilityModule`

- **`safeTelemetry(fn)`**: Wraps telemetry callbacks so both synchronous throws and rejected `Promise`s are silently absorbed without ever disrupting business logic.
- **`composeTelemetry(...sinks)`**: Fans out to multiple backends (e.g. Prometheus `/metrics` + OpenTelemetry Collector) with per-sink fault isolation.
- **`ObservabilityModule` & `TELEMETRY`**: Registers a `Telemetry` instance into `@sunxjs/core` DI (`forRoot` / `forRootAsync`) so services can inject `TELEMETRY` for custom domain metrics.

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import {
  composeTelemetry,
  ObservabilityModule,
  safeTelemetry,
  TELEMETRY,
  type Telemetry,
} from "@sunxjs/observability";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api" },
  maxSeries: 5_000,
});

// Fan out to multiple backends when needed (each sink isolated)
const telemetry = composeTelemetry(prometheus);

@Injectable(TELEMETRY)
class CheckoutService {
  constructor(private readonly telemetry: Telemetry) {}

  completeCheckout(channel: "web" | "mobile", duration: number): void {
    // Emit low-cardinality custom business metrics with fault isolation
    safeTelemetry(() => this.telemetry.counter?.("orders.checkout.completed", 1, { channel }));
    safeTelemetry(() => this.telemetry.histogram?.("orders.checkout.duration", duration, { channel }));
  }
}

export const AppModule = defineModule({
  name: "AppModule",
  imports: [ObservabilityModule.forRoot(telemetry)],
  providers: [CheckoutService],
});
```

---

## 3. Installation & Subpath Exports

```bash
bun add @sunxjs/observability
```

Prefer subpath imports in production so unused sibling packages are never pulled in:

| Subpath | Exports | Purpose |
|---|---|---|
| `@sunxjs/observability` | `safeTelemetry`, `composeTelemetry`, `ObservabilityModule`, `TELEMETRY`, and all bridges | Root entry & DI module |
| `@sunxjs/observability/http` | `httpTelemetry` | `@sunxjs/http` middleware (spans, W3C propagation, RED metrics) |
| `@sunxjs/observability/rpc` | `rpcTelemetry` | `@sunxjs/rpc` (including Connect / gRPC-Web) `RpcObserver` bridge |
| `@sunxjs/observability/cache` | `cacheTelemetry` | `@sunxjs/cache` `CacheObserver` bridge |
| `@sunxjs/observability/storage` | `storageTelemetry` | `@sunxjs/storage` `StorageObserver` bridge |
| `@sunxjs/observability/queue` | `queueTelemetry`, `queueEventsTelemetry` | `@sunxjs/queue` `QueueObserver` & `EventBus` bridge |
| `@sunxjs/observability/schedule` | `scheduleTelemetry` | `@sunxjs/schedule` `EventBus` bridge |
| `@sunxjs/observability/email` | `emailTelemetry` | `@sunxjs/email` zero-PII `EmailObserver` bridge |
| `@sunxjs/observability/prometheus` | `createPrometheusTelemetry`, `DEFAULT_PROMETHEUS_BUCKETS`, `PROMETHEUS_CONTENT_TYPE` | Zero-dependency Prometheus 0.0.4 registry & `/metrics` handler |
| `@sunxjs/observability/otel` | `createOtelTelemetry`, `createOtelLogContextProvider` | Duck-typed OpenTelemetry adapter & `@sunxjs/logger` trace correlator |

---

## Next Steps

- [Subsystem Bridges](./subsystem-bridges) — Metric names, low-cardinality labels, and wiring demos for HTTP, RPC, Cache, Storage, Queue, Schedule, and Email.
- [Prometheus Metrics](./prometheus) — Expose `/metrics`, tune histogram buckets, enforce `maxSeries`, and query with PromQL.
- [OpenTelemetry Adapter](./opentelemetry) — Wire OTel tracing with `@sunxjs/logger` and compose multi-sink telemetry.
- [Custom Backend](./custom-backend) — Build StatsD or in-memory test adapters.
