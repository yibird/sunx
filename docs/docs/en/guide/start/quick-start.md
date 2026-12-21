# Quick Start

In this tutorial, you will build a clean, production-shaped mini **Orders API** from scratch:

- Structure a domain module (`Repository` → `Service` → `Controller`) with `@sunxjs/core`
- Validate request bodies and route parameters with `@sunxjs/http` and **Zod** (via Standard Schema v1)
- Wire structured logging and automatic request/trace correlation using `@sunxjs/logger` and `@sunxjs/logger/http`
- Write fast, **zero-port integration tests** with `app.inject()`

## Prerequisites

- **Bun `1.5.0+`** (verify with `bun --version`)
- **TypeScript 5+** (no `experimentalDecorators` or `emitDecoratorMetadata` required)

:::info Standard TC39 decorators only

Sunx uses standard Stage 3 decorators. If your `tsconfig.json` enables `"experimentalDecorators": true` or `"emitDecoratorMetadata": true`, remove them or set them to `false`.

:::

## Step 1: Initialize the Project

**Option A: Scaffold with the CLI (Recommended)**

```bash
bunx @sunxjs/cli new sunx-orders-demo
cd sunx-orders-demo
bun run dev
```

See [CLI Scaffolding](/en/guide/start/cli) for `--transform`, `--template minimal`, and `sunx generate`.

**Option B: Manual Setup**

Create a fresh directory and install the packages you need:

```bash
mkdir sunx-orders-demo && cd sunx-orders-demo
bun init -y
bun add @sunxjs/core @sunxjs/http @sunxjs/logger zod
```

:::tip What about `@sunxjs/transform`?

This tutorial uses explicit `@Injectable(...)` declarations so everything runs immediately with **zero build or preload config**. Once you're comfortable, check out [Build-Time DI (Transform)](/en/guide/core/transform) to omit `@Injectable(...)` annotations and infer constructor dependencies directly from TypeScript types.

:::

## Step 2: Build the Orders Feature Module

Create `src/orders.module.ts`, moving cleanly from persistence to business logic to HTTP endpoints.

### 1. Domain Model & Repository

Without `@sunxjs/transform`, even zero-argument class providers declare `@Injectable()` explicitly so the container knows the class intentionally has zero constructor dependencies:

```ts
// src/orders.module.ts
import { defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import {
  Controller,
  defineRouteSchemas,
  Get,
  NotFoundError,
  Post,
  type Input,
} from "@sunxjs/http";
import { z } from "zod";

export interface Order {
  readonly id: string;
  readonly sku: string;
  readonly quantity: number;
  readonly status: "created";
  readonly createdAt: string;
}

// A zero-dependency provider still declares @Injectable() explicitly
@Injectable()
class OrderRepository {
  // In-memory Map stands in for a database; swap in a real repository in production
  private readonly store = new Map<string, Order>();

  save(order: Order): Order {
    this.store.set(order.id, order);
    return order;
  }

  findAll(): Order[] {
    return [...this.store.values()];
  }

  findById(id: string): Order | undefined {
    return this.store.get(id);
  }
}
```

### 2. Business Service with Built-In `LOGGER`

Built-in runtime DI tokens are automatically visible in every module. Pass them to `@Injectable(...)` in constructor parameter order:

:::info Why is the token `LOGGER` (ALL CAPS) while the parameter type is `Logger` (PascalCase)?

In `@sunxjs/core`, **runtime DI token constants always use `UPPER_SNAKE_CASE`**, while their matching **TypeScript interfaces use `PascalCase`** (interfaces are erased at runtime and cannot be passed as values to `@Injectable(...)`):

- Runtime DI tokens (values): `LOGGER`, `EVENT_BUS`, `APPLICATION_LIFECYCLE` (config class `Config` / `AppConfig` serves as both runtime class token and TypeScript type)
- TypeScript types (annotations): `Logger`, `EventBus`, `ApplicationLifecycle` (plus `Config` / `AppConfig`)

:::

```ts
// src/orders.module.ts (continued)
// Token order in @Injectable(...) matches constructor parameter order
@Injectable(OrderRepository, LOGGER)
export class OrderService {
  private readonly logger: Logger;

  constructor(
    private readonly repo: OrderRepository,
    logger: Logger,
  ) {
    // Derive a child logger so every record carries component=OrderService
    this.logger = logger.child({ component: "OrderService" });
  }

  create(sku: string, quantity: number): Order {
    const order: Order = {
      // UUIDv7 is time-ordered, which keeps database indexes compact
      id: Bun.randomUUIDv7(),
      sku,
      quantity,
      status: "created",
      createdAt: new Date().toISOString(),
    };
    this.repo.save(order);
    // A stable event name enables log search and metric aggregation
    this.logger.info("Order created", {
      event: "order.created",
      orderId: order.id,
      sku: order.sku,
      quantity: order.quantity,
    });
    return order;
  }

  list(): Order[] {
    return this.repo.findAll();
  }

  getById(id: string): Order {
    const order = this.repo.findById(id);
    if (!order) {
      throw new NotFoundError(`Order "${id}" not found`, {
        code: "ORDER_NOT_FOUND",
      });
    }
    return order;
  }
}
```

### 3. Controller with Zod Standard Schema Validation

`@sunxjs/http` natively understands **Standard Schema v1** (Zod, Valibot, ArkType, etc.) with zero adapter boilerplate. Wrapping schemas in `defineRouteSchemas(...)` preserves literal inference so `input.body` and `input.params` are strictly typed:

```ts
// src/orders.module.ts (continued)
const createOrderSchema = defineRouteSchemas({
  body: z.object({
    sku: z.string().min(1, "sku must not be empty"),
    quantity: z.number().int().positive("quantity must be a positive integer"),
  }),
});

const findOrderSchema = defineRouteSchemas({
  params: z.object({
    id: z.string().min(1),
  }),
});

// Controllers are ordinary providers; @Controller only adds route metadata
@Injectable(OrderService)
@Controller("/orders")
class OrdersController {
  constructor(private readonly orders: OrderService) {}

  // Returning a plain object serializes to application/json with status 200
  @Get("/")
  list() {
    return { items: this.orders.list() };
  }

  @Get("/:id", findOrderSchema)
  getOne(input: Input<typeof findOrderSchema, "/:id">) {
    // input.params.id is inferred as string
    return this.orders.getById(input.params.id);
  }

  @Post("/", createOrderSchema)
  create(input: Input<typeof createOrderSchema>) {
    // POST defaults to 201 Created; input.body is validated & typed
    return this.orders.create(input.body.sku, input.body.quantity);
  }
}
```

### 4. Encapsulate the Module Boundary

Register all three classes in `OrdersModule`, but export **only `OrderService`**. `OrderRepository` remains strictly private to this module:

```ts
// src/orders.module.ts (continued)
export const OrdersModule = defineModule({
  name: "OrdersModule",
  // All three classes are providers; controllers need not be exported
  providers: [OrderRepository, OrderService, OrdersController],
  // Exporting only the service keeps the repository module-private
  exports: [OrderService],
});
```

## Step 3: Assemble the Root Module & HTTP App

Put app composition in `src/app.ts` so both your server entrypoint and integration tests share the exact same setup:

```ts
// src/app.ts
import { defineModule, type Logger } from "@sunxjs/core";
import { HttpFactory, HttpModule, type HttpApp } from "@sunxjs/http";
import { httpLogging } from "@sunxjs/logger/http";

import { OrdersModule } from "./orders.module.ts";

export const RootModule = defineModule({
  name: "RootModule",
  imports: [
    OrdersModule,
    // Auto-discovers every @Controller / @WebSocket in the module graph
    HttpModule.forRoot({
      prefix: "/api/v1",
    }),
  ],
});

export async function createOrdersApp(logger: Logger): Promise<HttpApp> {
  const app = await HttpFactory.create(RootModule, {
    logger,
    // Outer deadline for application teardown; remaining resources are force-closed on expiry
    closeTimeout: 10_000,
  });

  // Mount structured access logging + W3C traceparent & x-request-id correlation
  app.use(httpLogging(logger));

  return app;
}
```

## Step 4: Create the Entrypoint & Run the Server

Create `src/main.ts` with a production `StructuredLogger`, graceful shutdown hooks, and port listening:

```ts
// src/main.ts
import { createStructuredLogger, jsonFormat, prettyFormat } from "@sunxjs/logger";
import { createOrdersApp } from "./app.ts";

const isProd = process.env.NODE_ENV === "production";

const logger = createStructuredLogger({
  level: isProd ? "info" : "debug",
  base: { service: "orders-api" },
  format: isProd ? jsonFormat() : prettyFormat(),
});

const app = await createOrdersApp(logger);

// Handle SIGINT / SIGTERM; close the external logger only after the app finishes shutting down
app.enableShutdownHooks({
  onAfterClose: () => logger.close(),
});

const port = Number(process.env.PORT ?? 3000);
const server = await app.listen(port);
logger.info("Orders API is listening", {
  event: "app.listening",
  url: server.url?.toString(),
});
```

Start the server:

```bash
bun run src/main.ts
```

Exercise the API in a second terminal:

```bash
# 1. Create an order (returns 201 Created with x-request-id header)
curl -i -X POST http://localhost:3000/api/v1/orders \
  -H "content-type: application/json" \
  -d '{"sku":"BOOK-001","quantity":2}'

# 2. Trigger Zod validation failure (returns 400 Bad Request with normalized issues)
curl -i -X POST http://localhost:3000/api/v1/orders \
  -H "content-type: application/json" \
  -d '{"sku":"","quantity":-3}'

# 3. Query a missing order (returns 404 Not Found with custom code ORDER_NOT_FOUND)
curl -i http://localhost:3000/api/v1/orders/missing-id
```

Check your server console: notice that `order.created` logged inside `OrderService` and `http.request.completed` logged by `httpLogging` **automatically share the exact same `requestId` and `traceId`** — without ever passing `ctx` down into your service! `@sunxjs/logger/http` propagates trace context transparently via `AsyncLocalStorage`.

## Step 5: Write a Zero-Port Integration Test (`app.inject()`)

Binding real TCP ports in integration tests is slow and prone to port collisions in CI. `app.inject()` dispatches requests in memory through the full middleware, routing, validation, DI, and `ErrorFilter` pipeline — **without opening a socket**.

Create `src/orders.test.ts`:

```ts
// src/orders.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLogger } from "@sunxjs/core";
import type { HttpApp } from "@sunxjs/http";
import { createOrdersApp } from "./app.ts";

describe("Orders API", () => {
  let app: HttpApp;

  beforeAll(async () => {
    app = await createOrdersApp(createLogger({ level: "silent" }));
  });

  afterAll(async () => {
    await app.close();
  });

  test("POST /api/v1/orders creates an order and GET retrieves it", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      json: { sku: "KEYB-87", quantity: 1 },
    });

    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("x-request-id")).toBeTruthy();

    const created = (await createRes.json()) as { id: string; sku: string; quantity: number };
    expect(created.sku).toBe("KEYB-87");
    expect(created.quantity).toBe(1);

    const getRes = await app.inject(`/api/v1/orders/${created.id}`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual(created);
  });

  test("rejects invalid body with 400 validation issues", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      json: { sku: "", quantity: 0 },
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { statusCode: number; details?: { issues: unknown[] } };
    expect(body.statusCode).toBe(400);
    expect(body.details?.issues.length).toBeGreaterThanOrEqual(2);
  });

  test("returns 404 for unknown order id", async () => {
    const res = await app.inject("/api/v1/orders/does-not-exist");
    expect(res.status).toBe(404);
  });
});
```

Run the test suite:

```bash
bun test
```

:::tip Automatic cleanup with `await using`

Both `HttpApp` and Core `Application` implement `[Symbol.asyncDispose]()`. Inside standalone tests, you can write `await using app = await createOrdersApp(...)` and let JavaScript automatically invoke `app.close()` at block exit.

:::

## Next Steps

- Learn how to organize larger services with strict domain boundaries: [Project Structure & Layering](/en/guide/start/project-structure)
- Master providers, dynamic modules, visibility rules, and test `overrides`: [Modules & Dependency Injection](/en/guide/core/modules-and-di)
- Want to drop `@Injectable(...)` boilerplate? Read [Build-Time DI (Transform)](/en/guide/core/transform)
- Explore routing, middleware, SSE, WebSocket, and OpenAPI: [HTTP Overview](/en/web/overview)
