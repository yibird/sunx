# Health Checks (`@sunxjs/http-health`)

`@sunxjs/http-health` serves Kubernetes-friendly liveness and readiness probes on `GET` and `HEAD` with `Cache-Control: no-store`:

- **`livenessPath` (default `"/livez"`)**: Always returns `200 {"status":"ok"}` and is automatically exempt during graceful drain via `drainExemptPaths`.
- **`readinessPath` (default `"/readyz"`)**: Runs all `checks` concurrently bounded by `timeoutMs`; returns `200` when healthy, `503` with per-check details if any check fails or times out, and `503` during `draining` so load balancers stop routing traffic.

## Installation

```bash
bun add @sunxjs/http-health
```

## API

### `health(options?: HealthOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `livenessPath` | `string \| false` | `"/livez"` | Liveness probe path (`false` disables) |
| `readinessPath` | `string \| false` | `"/readyz"` | Readiness probe path (`false` disables) |
| `checks` | `Readonly<Record<string, HealthCheckFn>>` | `{}` | Concurrent dependency checks |
| `timeoutMs` | `number` | `5_000` | Per-check timeout in milliseconds |

`HealthCheckFn`: `() => void | boolean | Promise<void | boolean>`.

## Examples

### Basic: Default `/livez` and `/readyz`

```ts
import { HttpModule } from "@sunxjs/http";
import { health } from "@sunxjs/http-health";

export const http = HttpModule.forRoot({
  middleware: [health()],
});
```

### Advanced: Database and Redis Readiness Checks

```ts
import { HttpModule } from "@sunxjs/http";
import { health } from "@sunxjs/http-health";

export const http = HttpModule.forRoot({
  middleware: [
    health({
      livenessPath: "/livez",
      readinessPath: "/readyz",
      timeoutMs: 3_000,
      checks: {
        database: async () => await db.ping(),
        redis: async () => await redis.ping(),
        disk: () => true,
      },
    }),
  ],
});
```
