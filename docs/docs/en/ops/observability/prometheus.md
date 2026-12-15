---
title: Prometheus & /metrics Endpoint
---

# Prometheus & `/metrics` Endpoint

If your monitoring stack scrapes `/metrics` with Prometheus, VictoriaMetrics, or Grafana Agent, you do not need `prom-client`—`@sunxjs/observability/prometheus` ships a **zero-dependency Prometheus text exposition 0.0.4** registry and HTTP handler.

---

## 1. Options & Methods Reference

| Option / Method | Type / Default | Description |
|---|---|---|
| `prefix` | `string` (optional) | Global metric prefix sanitized and joined with `_` (e.g. `"orders_api"` + `"http.server.requests"` → `orders_api_http_server_requests`) |
| `buckets` | `readonly number[]` | Default histogram upper bounds; defaults to `DEFAULT_PROMETHEUS_BUCKETS` (`[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]` ms) |
| `histogramBuckets` | `Record<string, readonly number[]>` | Per-metric bucket overrides (raw dotted or sanitized name), e.g. byte buckets for `storage.operation.bytes` |
| `defaultLabels` | `TelemetryAttributes` | Static default labels added to every series (call-site labels take precedence) |
| `maxSeries` | `number` (optional) | **Cardinality guard**: silently drops new series once the unique label-set cap is reached (existing series keep updating) |
| `prometheus.render()` | `() => string` | Deterministically renders Prometheus 0.0.4 text in sorted order |
| `prometheus.createHandler()` | `() => () => Response` | Returns a ready-to-mount handler setting `PROMETHEUS_CONTENT_TYPE` (`text/plain; version=0.0.4; charset=utf-8`) and `Cache-Control: no-store` |
| `prometheus.reset()` | `() => void` | Clears all recorded series and resets the `maxSeries` budget |

---

## 2. Mounting `/metrics` in `@sunxjs/http`

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory } from "@sunxjs/http";
import { httpTelemetry } from "@sunxjs/observability/http";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";

export const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: {
    service: "orders-api",
    env: Bun.env.NODE_ENV ?? "development",
  },
  histogramBuckets: {
    // Use byte-scale buckets for storage payload metrics instead of default ms buckets
    "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
  },
  // Guard against accidental high-cardinality labels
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

// Always exclude /metrics and health probes from httpTelemetry
const app = await HttpFactory.create(AppModule);
app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) =>
      ctx.path === "/metrics" || ctx.path === "/livez" || ctx.path === "/readyz",
  }),
);
```

---

## 3. Sample Output & Essential PromQL Queries

```text
# TYPE orders_api_http_server_duration histogram
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="10"} 1
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="+Inf"} 1
orders_api_http_server_duration_sum{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 5.5232
orders_api_http_server_duration_count{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1

# TYPE orders_api_http_server_requests counter
orders_api_http_server_requests{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1
```

:::tip Essential PromQL Dashboard Queries

```text
# 1. Per-route QPS (5m rate)
sum by (http_route) (rate(orders_api_http_server_requests[5m]))

# 2. Per-route server 5xx / timeout error ratio
sum by (http_route) (rate(orders_api_http_server_errors[5m]))
/
sum by (http_route) (rate(orders_api_http_server_requests[5m]))

# 3. Per-route P95 latency (ms)
histogram_quantile(
  0.95,
  sum by (http_route, le) (rate(orders_api_http_server_duration_bucket[5m]))
)
```

:::

---

## Next Steps

- [OpenTelemetry & Custom Backends](./opentelemetry-and-custom) — Add distributed tracing, correlate `@sunxjs/logger` traces, and compose Prometheus + OTel together.
