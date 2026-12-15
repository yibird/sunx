# Project Structure & Layering

Almost any directory layout works for a 3-endpoint prototype. Once a backend grows to 20+ domain modules and multiple engineers shipping in parallel, however, **directory structure determines whether architectural boundaries survive contact with reality**.

Sunx recommends a **feature-first modular layout** rather than a flat layer-first layout — and backs that layout with `@sunxjs/core`'s compile-time visibility checks so team conventions become enforceable guarantees.

## Rationale for Feature-First Layout

When a codebase is grouped purely by technical role (`src/controllers/`, `src/services/`, `src/repositories/`):

- Implementing a single feature forces you to jump across 4–5 unrelated directories.
- Any service can silently `import` another domain's repository, turning the dependency graph into an entangled mesh.
- Extracting or deleting a retired business domain requires hunting down hidden cross-imports across the entire repo.

In a **feature-first layout**, each domain owns a cohesive folder and publishes only its explicit contract via `exports`. If another module tries to inject a private repository, `@sunxjs/core` fails immediately during `app.init()` with `ProviderNotExportedError`.

## Recommended Directory Layout

```text
my-sunx-service/
├── config/
│   ├── config.yaml                 # Shared defaults (never commit secrets)
│   ├── config.development.yaml     # Local development overrides
│   └── config.production.yaml      # Production defaults (secrets via env vars)
├── src/
│   ├── config/
│   │   └── schema.ts               # Startup Zod / Standard Schema validation
│   ├── infra/                      # Shared infrastructure wrappers (DB, cache, queue, email)
│   │   ├── database.module.ts      # Exports typed tokens like DB_POOL
│   │   └── infra.module.ts         # Aggregates and re-exports shared infra modules
│   ├── modules/                    # Domain feature modules
│   │   ├── orders/
│   │   │   ├── schemas.ts          # Route validation schemas & DTO types
│   │   │   ├── repository.ts       # Private persistence layer (NOT exported)
│   │   │   ├── service.ts          # Public domain service (exported)
│   │   │   ├── controller.ts       # HTTP transport layer (NOT exported)
│   │   │   └── module.ts           # Module boundary definition
│   │   └── inventory/
│   │       ├── repository.ts
│   │       ├── service.ts
│   │       └── module.ts
│   ├── app.module.ts               # RootModule wiring feature, infra & HttpModule
│   ├── app.ts                      # Reusable buildApp() factory for main & tests
│   └── main.ts                     # Process entrypoint: config, logger, signals, listen
├── test/
│   ├── helpers/                    # Shared fixtures & override factories
│   └── orders.e2e.test.ts          # Zero-port app.inject() integration tests
├── bunfig.toml                     # Optional: @sunxjs/transform/preload setup
└── package.json
```

## Strict Module Boundary Rules

Keep boundaries sharp by following four simple rules:

| Component | Location | Listed in `exports`? | Rationale |
|---|---|---|---|
| **Repository / DAO** | Feature module internal | **No** | Prevents other domains from bypassing your invariants and querying your tables directly |
| **Controller / WebSocket endpoint** | Feature module internal | **No** | `@sunxjs/http` discovers them through the internal module registry without exporting them |
| **Domain Service / Port** | Feature module public API | **Yes** | The sole entry point other feature modules use to collaborate with your domain |
| **Shared Infra Module** | `src/infra/` | **Yes** | Centralizes external client lifecycle and `forRootAsync` configuration |

Dependencies always flow in one acyclic direction:

```text
OrdersController ──▶ OrdersService ──▶ OrderRepository ──▶ DB_POOL (Infra)
                          │
                          ▼ (only via InventoryModule.exports)
                   InventoryService ──▶ InventoryRepository ──▶ DB_POOL (Infra)
```

:::warning Avoid "god modules" and circular imports

If `OrdersModule` imports `BillingModule` and `BillingModule` wants to import `OrdersModule`, treat it as an architectural signal rather than fighting the container:
1. **Extract a lower-level module** for shared domain queries or read models.
2. **Decouple with events or queues**: emit in-process domain facts over [`EVENT_BUS`](/en/guide/core/event-bus) or durable jobs via [`@sunxjs/queue`](/en/infra/queue) to break bidirectional coupling.

:::

## Module Assembly Examples

### Feature Module: `OrdersModule`

`OrdersModule` imports `InfraModule` and `InventoryModule`, but exports only `OrderService`:

```ts
// src/modules/orders/module.ts
import { defineModule } from "@sunxjs/core";
import { InfraModule } from "../../infra/infra.module.ts";
import { InventoryModule } from "../inventory/module.ts";
import { OrdersController } from "./controller.ts";
import { OrderRepository } from "./repository.ts";
import { OrderService } from "./service.ts";

export const OrdersModule = defineModule({
  name: "OrdersModule",
  imports: [InfraModule, InventoryModule],
  providers: [OrderRepository, OrderService, OrdersController],
  exports: [OrderService],
});
```

### Root Module: `src/app.module.ts`

Keep `RootModule` focused strictly on assembly — no business logic, just wiring feature modules, shared infra, and `HttpModule.forRootAsync`:

```ts
// src/app.module.ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { AppConfig } from "./config/schema.ts";
import { InfraModule } from "./infra/infra.module.ts";
import { InventoryModule } from "./modules/inventory/module.ts";
import { OrdersModule } from "./modules/orders/module.ts";

export const RootModule = defineModule({
  name: "RootModule",
  imports: [
    InfraModule,
    InventoryModule,
    OrdersModule,
    HttpModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        prefix: config.values.http.prefix,
        timeout: config.values.http.timeoutMs,
        server: {
          hostname: config.values.http.hostname,
          port: config.values.http.port,
          trustedProxies: config.values.http.trustedProxies,
        },
        shutdown: {
          drainDelay: config.values.http.drainDelayMs,
          timeout: config.values.http.shutdownTimeoutMs,
        },
      }),
    }),
  ],
});
```

## Production Entrypoint & Graceful Shutdown Pattern

Splitting app creation (`src/app.ts`) from process lifecycle management (`src/main.ts`) lets your tests call `buildApp()` with custom `overrides` and silent loggers while `main.ts` handles OS signals and external resource teardown cleanly.

```ts
// src/app.ts
import type { Config, ConfigLoadOptions, Logger, ProviderLike } from "@sunxjs/core";
import {
  cors,
  healthCheck,
  HttpFactory,
  securityHeaders,
  type HttpApp,
} from "@sunxjs/http";
import { httpLogging } from "@sunxjs/logger/http";
import { RootModule } from "./app.module.ts";
import { AppConfig } from "./config/schema.ts";

export interface BuildAppOptions {
  readonly logger: Logger;
  readonly config: ConfigLoadOptions<any, any> | Config<any>;
  readonly overrides?: readonly ProviderLike[];
  readonly closeTimeout?: number;
}

export async function buildApp(options: BuildAppOptions): Promise<HttpApp> {
  const app = await HttpFactory.create(RootModule, {
    logger: options.logger,
    config: options.config,
    overrides: options.overrides,
    closeTimeout: options.closeTimeout ?? 15_000,
  });

  const cfg = app.get(AppConfig);
  app.use(
    httpLogging(options.logger, {
      ignore: (ctx) => ctx.path === "/health" || ctx.path === "/ready",
    }),
    securityHeaders(),
    cors({ origin: cfg.values.http.corsOrigin }),
    healthCheck({
      livenessPath: "/health",
      readinessPath: "/ready",
    }),
  );

  return app;
}
```

Now wire config loading, structured logging, graceful shutdown, and startup failure handling in `src/main.ts`:

```ts
// src/main.ts
import { loadConfig } from "@sunxjs/core";
import { createStructuredLogger, jsonFormat, prettyFormat } from "@sunxjs/logger";
import { buildApp } from "./app.ts";
import { AppConfig, appConfigSchema } from "./config/schema.ts";

const env = process.env.NODE_ENV ?? "development";
const isProd = env === "production";

// 1. Load & validate typed config first so both Logger and Application share the same AppConfig
const { config } = await loadConfig({
  directory: "./config",
  environment: env,
  optional: true,
  env: { prefix: "APP_", coerce: true },
  schema: appConfigSchema,
  as: AppConfig,
});

// 2. Create the external logger before boot so init/start failures are captured cleanly
const logger = createStructuredLogger({
  level: config.values.log.level,
  base: { service: "orders-service", env },
  format: isProd ? jsonFormat() : prettyFormat(),
});

try {
  // 3. Pass the preloaded AppConfig to avoid reading config files twice
  const app = await buildApp({
    logger,
    config,
    closeTimeout: config.values.app.closeTimeoutMs,
  });

  // 4. Close the externally-owned logger only after app.close() completes
  app.enableShutdownHooks({
    onAfterClose: () => logger.close(),
  });

  const server = await app.listen();
  logger.info("Service started", {
    event: "app.started",
    url: server.url?.toString(),
  });
} catch (error) {
  logger.error("Service failed to start", error, { event: "app.startFailed" });
  await logger.close();
  process.exit(1);
}
```

:::tip Why `logger.close()` belongs in `onAfterClose` — not in a DI provider

This follows Sunx's **explicit resource ownership** model:

1. Because you created `logger` before `HttpFactory.create()`, your process owns its lifetime — not the container.
2. At the end of `app.close()`, `@sunxjs/core` non-destructively calls `logger.flush?.()` and **never closes an external logger**, ensuring late teardown errors or shutdown timeouts are still recorded.
3. Passing `onAfterClose: () => logger.close()` to `app.enableShutdownHooks(...)` guarantees that every shutdown log is written first, and that file handles and buffered transports close cleanly once — whether triggered by `SIGINT`/`SIGTERM` or an explicit `await app.close()`.

:::

## Next Steps

- Deep dive into module definitions, provider kinds, visibility, and test overrides: [Modules & Dependency Injection](/en/guide/core/modules-and-di)
- Configure multi-environment files, env var overlays, and schema validation: [Configuration](/en/guide/core/configuration)
- See all 13 packages wired together in a complete service: [Production Blueprint](/en/ops/production-blueprint)
