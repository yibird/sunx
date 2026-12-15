---
title: OpenTelemetry & Custom Backends
---

# OpenTelemetry & Custom Backends

When you need cross-service distributed tracing (Tempo / Jaeger / Datadog), unified `traceId` correlation with `@sunxjs/logger`, or custom sinks like DogStatsD and unit-test spies, use `@sunxjs/observability/otel`, `composeTelemetry`, or implement `Telemetry` directly.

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

## 3. Custom `Telemetry` Adapters

### Example 1: Zero-Dependency StatsD / DogStatsD Adapter

```ts
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "@sunxjs/observability";

export interface StatsdTelemetryOptions {
  readonly prefix?: string;
  readonly defaultTags?: TelemetryAttributes;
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
```

### Example 2: In-Memory Test Adapter (`createInMemoryTelemetry`)

```ts
import type {
  Telemetry,
  TelemetryAttributes,
  TelemetrySpan,
  TelemetryStartSpanOptions,
} from "@sunxjs/observability";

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
    startSpan(name: string, attributes?: TelemetryAttributes, options?: TelemetryStartSpanOptions): TelemetrySpan {
      const record: RecordedSpan = { name, kind: options?.kind, attributes: { ...attributes }, ended: false };
      spans.push(record);
      return {
        setAttributes(attrs) {
          record.attributes = { ...record.attributes, ...attrs };
        },
        recordError(err) {
          record.error = err;
        },
        end(attrs) {
          if (attrs) record.attributes = { ...record.attributes, ...attrs };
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
    countOf(name: string, match?: Partial<Record<string, string | number | boolean>>): number {
      return counters
        .filter((item) => {
          if (item.name !== name) return false;
          if (!match) return true;
          return Object.entries(match).every(([k, v]) => item.attributes?.[k] === v);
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

---

## Further Reading

- [Architecture, Contract & Quick Start](./)
- [7 Subsystem Bridges](./subsystem-bridges)
- [Structured Logging (`@sunxjs/logger`)](/en/ops/logger)
