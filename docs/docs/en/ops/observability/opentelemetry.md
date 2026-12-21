---
title: OpenTelemetry Adapter
---

# OpenTelemetry Adapter

When you need cross-service distributed tracing (Tempo / Jaeger / Datadog), unified `traceId` correlation with `@sunxjs/logger`, or a split pipeline sending traces to an OTel Collector while exposing metrics to Prometheus, use `@sunxjs/observability/otel`.

---

## 1. Zero-Coupling OpenTelemetry Adapter (`@sunxjs/observability/otel`)

`@sunxjs/observability/otel` accepts your project's `@opentelemetry/api` primitives via **structural duck typing**—no hard dependency on `@opentelemetry/api`, compatible with any OpenTelemetry v1.x SDK.

### `createOtelTelemetry(options)` Capabilities

| Input | Enabled `Telemetry` Methods | Built-In Behavior |
|---|---|---|
| `tracer` | `startSpan` | Maps `"internal" \| "server" \| "client" \| "producer" \| "consumer"` to OTel `SpanKind` (`0`–`4`), forwards `parentContext`, strips `undefined` attributes, records exceptions with `SpanStatusCode.ERROR` |
| `context` + `trace` (with `tracer`) | `withSpan` | Preserves `parentContext` (including W3C `baggage`) via `context.with(trace.setSpan(...), run)` |
| `propagation` (with `context`) | `extractContext`, `injectContext` | Case-insensitive Web `Headers` getter and `Headers` / `Record<string, string>` setter for W3C `traceparent` / `tracestate` / `baggage` |
| `meter` | `counter`, `histogram` | Caches OTel `Counter` and `Histogram` instruments by name to avoid hot-path allocations |
| `SpanStatusCode` | Error status code | Optional; defaults to spec value `ERROR = 2` |

### Correlating with `@sunxjs/logger` (Zero Trace Splits)

```ts
import {
  context,
  metrics,
  propagation,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { HttpFactory } from "@sunxjs/http";
import { ConsoleTransport, createStructuredLogger, jsonFormat } from "@sunxjs/logger";
import { httpLogging } from "@sunxjs/logger/http";
import { httpTelemetry } from "@sunxjs/observability/http";
import {
  createOtelLogContextProvider,
  createOtelTelemetry,
} from "@sunxjs/observability/otel";

// 1. Build the OpenTelemetry adapter (assuming NodeSDK / OTLP Exporter is initialized at startup)
export const otelTelemetry = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  meter: metrics.getMeter("orders-api"),
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// 2. Correlate @sunxjs/logger: every log automatically carries the active OTel traceId & spanId
export const logger = createStructuredLogger({
  contextProviders: [createOtelLogContextProvider(trace)],
  transports: [new ConsoleTransport({ format: jsonFormat() })],
});

// 3. Golden middleware order: httpTelemetry MUST run before httpLogging!
const app = await HttpFactory.create(AppModule, { logger });
const ignore = (ctx: { path: string }) =>
  ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics";

app.use(
  httpTelemetry(otelTelemetry, { ignore }), // Extracts traceparent & activates Server Span first
  httpLogging(logger, { ignore }),          // Reads the exact same traceId & spanId
);

// 4. Propagate W3C traceparent & baggage on outbound HTTP calls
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

---

## 2. Multi-Backend Composition (`composeTelemetry` + `ObservabilityModule`)

A common production setup sends **Traces to OpenTelemetry Collector** while exposing **Metrics locally on `/metrics` for Prometheus**:

```ts
import { composeTelemetry, ObservabilityModule } from "@sunxjs/observability";
import { createOtelTelemetry } from "@sunxjs/observability/otel";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api" },
  maxSeries: 5_000,
});

const otel = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  // Omit meter if metrics are served exclusively via Prometheus
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// Traces -> OTel; Metrics -> Prometheus (/metrics), with per-sink fault isolation
export const telemetry = composeTelemetry(otel, prometheus);

// Register in DI so services can inject TELEMETRY
export const obsModule = ObservabilityModule.forRoot(telemetry);
```

---

## Further Reading

- [Overview](./)
- [Subsystem Bridges](./subsystem-bridges)
- [Prometheus Metrics](./prometheus)
- [Custom Backend](./custom-backend)
- [Structured Logging (`@sunxjs/logger`)](/en/ops/logger)
