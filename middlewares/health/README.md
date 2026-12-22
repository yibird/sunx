# @sunxjs/http-health

Zero-dependency Kubernetes liveness (`/livez`) and readiness (`/readyz`) probe middleware for `@sunxjs/http`, with automatic graceful-drain exemption for liveness probes and zero impact on unrelated routes.

## Install

```bash
bun add @sunxjs/http-health
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { health } from "@sunxjs/http-health";

HttpModule.forRoot({
  middleware: [
    health({
      livenessPath: "/livez",
      readinessPath: "/readyz",
      checks: {
        db: async () => {
          await sql`SELECT 1`;
        },
      },
    }),
  ],
});
```
