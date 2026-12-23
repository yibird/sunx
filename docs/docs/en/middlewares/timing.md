# Server-Timing (`@sunxjs/http-timing`)

`@sunxjs/http-timing` records sub-microsecond request and custom span durations using `Bun.nanoseconds()` and emits standard W3C `Server-Timing` headers visible natively in Chrome, Safari, and Firefox DevTools.

Marked `sync: true`: preserves Sunx's zero-Promise synchronous fast path.

## Installation

```bash
bun add @sunxjs/http-timing
```

## API

### `timing(options?: TimingOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `total` | `boolean` | `true` | Record total request duration automatically |
| `totalName` | `string` | `"total"` | Metric name for total duration (RFC 9110 token) |
| `totalDescription` | `string` | `"Total"` | Description for total metric (`""` omits `desc`) |
| `autoEnd` | `boolean` | `true` | Auto-close active spans when the response finishes |
| `precision` | `number` | `4` | Millisecond decimal places (`0..6`) |
| `enabled` | `boolean \| ((ctx: HttpContext) => boolean)` | `true` | Dynamically toggle `Server-Timing` per request |
| `crossOrigin` | `boolean \| string` | `undefined` | Emit `Timing-Allow-Origin` (`true` → `"*"`) |

### Instrumentation Helpers

- `startTime(ctx, name, description?)`: Start a named span.
- `endTime(ctx, name): number | undefined`: End a span and return elapsed ms.
- `setMetric(ctx, name, description)` / `setMetric(ctx, name, duration?, description?)`: Record a custom metric.
- `wrapTime<T>(ctx, name, fn, description?): T`: Time a sync or async operation (zero Promise allocation for sync functions).

## Examples

### Basic: Global Middleware with Controller Spans

```ts
import { Controller, Get, HttpModule, type RouteContext } from "@sunxjs/http";
import { endTime, setMetric, startTime, timing, wrapTime } from "@sunxjs/http-timing";

export const http = HttpModule.forRoot({
  middleware: [timing({ precision: 4, crossOrigin: true })],
});

@Controller("/orders")
export class OrdersController {
  @Get("/:id")
  async getOrder(ctx: RouteContext) {
    setMetric(ctx, "cache", "MISS");

    startTime(ctx, "db", "Load Order");
    const order = await loadOrder(ctx.params.id);
    endTime(ctx, "db");

    return wrapTime(ctx, "serialize", () => ({ order }), "Serialize DTO");
  }
}
```

Example response headers:

```http
HTTP/1.1 200 OK
content-type: application/json
timing-allow-origin: *
server-timing: cache;desc="MISS", db;dur=12.4831;desc="Load Order", serialize;dur=0.0412;desc="Serialize DTO", total;dur=12.6904;desc="Total"
```

### Advanced: Enable Only in Development or Debug Requests

```ts
import { timing } from "@sunxjs/http-timing";

export const debugTiming = timing({
  enabled: (ctx) =>
    process.env.NODE_ENV !== "production" || ctx.headers.get("x-debug-timing") === "1",
  totalName: "app",
  totalDescription: "App Total",
  precision: 2,
});
```
