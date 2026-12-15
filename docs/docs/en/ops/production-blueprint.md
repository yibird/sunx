# Production Service Blueprint

This guide walks through a complete, modular **Order & Payment Platform (`order-payment-api`)** uniting every piece of Sunx's reliability, observability, and infrastructure stack into one cohesive production architecture:

- **Configuration**: `@sunxjs/core` `loadConfig()` with `APP_` environment overrides and Zod (Standard Schema v1) validation
- **Structured Logging & Distributed Tracing**: `@sunxjs/logger` (Pretty in dev, flat NDJSON + rotating `FileTransport` in prod, automatic redaction) + `AsyncLocalStorage` + `httpLogging` + `queueTraceInterceptor` + `emailTraceHook`
- **Metrics & Tracing**: `@sunxjs/observability` (Prometheus `/metrics` + subsystem bridges + drop-in OpenTelemetry upgrade path)
- **Two-Layer Idempotency**: `@sunxjs/idempotency` (`@Idempotent` HTTP replay + `IdempotencyService.execute()` inside queue workers for effectively-once receipt archiving and email delivery)
- **Inbound & Outbound Resilience**: `@sunxjs/resilience` (`httpRateLimit` + `httpResilience` + `@RateLimit`/`@Bulkhead`/`@CircuitBreaker` + outbound `ResilienceRegistry` pipeline with `RetryBudget`)
- **Full Infrastructure Stack**: `@sunxjs/http`, `@sunxjs/openapi`, `@sunxjs/cache`, `@sunxjs/queue`, `@sunxjs/storage`, `@sunxjs/email`, shared `Bun.RedisClient`, Kubernetes `/livez` & `/readyz`, and graceful shutdown
- **Zero-Port E2E Testing**: `app.inject()` + `createTestLogger()`

## Project Layout & Request Lifecycle

```text
order-payment-api/
├── src/
│   ├── config.ts                 # loadConfig() files + env overlay + Zod Schema
│   ├── observability.ts          # Logger + Prometheus (or OTel) + shared Bun.RedisClient
│   ├── orders/
│   │   ├── schemas.ts            # Route Standard Schemas & OpenAPI response models
│   │   ├── service.ts            # Cache.getOrSet + ResilienceRegistry charge + Queue.enqueue
│   │   ├── processor.ts          # Queue Worker + IdempotencyService + Storage + Mailer
│   │   └── controller.ts         # @Idempotent + @RateLimit + @Bulkhead + @CircuitBreaker + @ApiDoc
│   └── main.ts                   # createOrderPlatformApp() + Golden middleware chain + shutdown
└── test/
    └── orders.e2e.test.ts        # app.inject() + createTestLogger() end-to-end integration test
```

End-to-end flow of a single order creation request:

```text
POST /api/v1/orders (Idempotency-Key: ord-req-001, traceparent: 00-...)
  │
  ├─▶ 1. httpTelemetry  ──▶ Extracts traceparent, starts Server Span, records RED metrics
  ├─▶ 2. httpLogging    ──▶ Aligns traceId/spanId, mints/reuses x-request-id, enters ALS
  ├─▶ 3. cors & securityHeaders
  ├─▶ 4. healthCheck & /metrics short-circuit (never consumes rate-limit quota)
  ├─▶ 5. httpRateLimit(Redis) + httpResilience(@RateLimit/@Bulkhead/@CircuitBreaker)
  ├─▶ 6. IdempotencyMiddleware ──▶ SHA-256 fingerprint + Redis Lua lock (replays 201 on retry)
  ├─▶ 7. Zod Body Validation ──▶ OrdersController.create()
  │        │
  │        ├─▶ ResilienceRegistry.execute("paymentGateway")
  │        │     retry(+RetryBudget) -> circuitBreaker -> bulkhead -> timeout(3s)
  │        ├─▶ Cache.set("order:<id>", summary)  (cacheTelemetry)
  │        └─▶ Queue("receipts").enqueue("issue-receipt", ...)
  │              └─▶ queueTraceInterceptor().onEnqueue auto-injects traceparent
  │
  └─▶ Async Worker (OrderReceiptProcessor)
        ├─▶ queueTraceInterceptor().wrapExecution restores traceId + mints child spanId
        ├─▶ IdempotencyService.execute("receipt:<orderId>") guards at-least-once delivery
        ├─▶ Storage.put("receipts/<orderId>.json")      (storageTelemetry)
        └─▶ Mailer.sendTemplate("order-receipt", ...)   (emailTraceHook + emailTelemetry)
```

## 1. Configuration (`src/config.ts`)

Uses `@sunxjs/core`'s built-in `loadConfig()` to load optional config files overlaid with `APP_`-prefixed environment variables (with automatic type coercion) and strict startup validation via Zod:

```ts
// src/config.ts
import { loadConfig, type LoadedConfig } from "@sunxjs/core";
import { z } from "zod";

export const appConfigSchema = z.object({
  app: z
    .object({
      name: z.string().default("order-payment-api"),
      env: z.enum(["development", "test", "production"]).default("development"),
    })
    .default({ name: "order-payment-api", env: "development" }),
  http: z
    .object({
      port: z.number().int().min(0).max(65535).default(3000),
      corsOrigins: z.string().default("https://checkout.acme.dev"),
    })
    .default({ port: 3000, corsOrigins: "https://checkout.acme.dev" }),
  log: z
    .object({
      level: z.enum(["debug", "info", "warn", "error", "silent"]).default("info"),
      filePath: z.string().default("./logs/orders-api.log"),
    })
    .default({ level: "info", filePath: "./logs/orders-api.log" }),
  redis: z
    .object({
      url: z.string().default("redis://127.0.0.1:6379"),
    })
    .default({ url: "redis://127.0.0.1:6379" }),
  payment: z
    .object({
      gatewayUrl: z.string().url().default("https://gateway.acme.internal/v1/charges"),
      timeoutMs: z.number().int().positive().default(3_000),
    })
    .default({
      gatewayUrl: "https://gateway.acme.internal/v1/charges",
      timeoutMs: 3_000,
    }),
  mail: z
    .object({
      from: z.string().email().default("receipts@acme.dev"),
    })
    .default({ from: "receipts@acme.dev" }),
});

export type AppConfig = z.infer<typeof appConfigSchema>;

export interface LoadedAppConfig {
  readonly loaded: LoadedConfig;
  readonly config: AppConfig;
}

export async function loadAppConfig(
  envSource?: Readonly<Record<string, string | undefined>>,
): Promise<LoadedAppConfig> {
  const loaded = await loadConfig({
    optional: true, // supports pure env-var deployments with zero config files
    environment: Bun.env.NODE_ENV ?? "development",
    env: {
      prefix: "APP_",   // e.g. APP_HTTP__PORT=8080, APP_LOG__LEVEL=debug
      coerce: true,     // coerces numeric & boolean env strings
      source: envSource,
    },
    schema: appConfigSchema,
  });

  return {
    loaded,
    config: loaded.values as AppConfig,
  };
}
```

## 2. Observability Runtime & Shared Redis (`src/observability.ts`)

Bundles structured logging (Pretty in dev; flat NDJSON console + daily/size-rotating `FileTransport` in prod), the Prometheus registry, and a single shared `Bun.RedisClient`:

```ts
// src/observability.ts
import {
  ConsoleTransport,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  prettyFormat,
  type StructuredLogger,
} from "@sunxjs/logger";
import {
  createPrometheusTelemetry,
  type PrometheusTelemetry,
} from "@sunxjs/observability/prometheus";
import type { AppConfig } from "./config.ts";

export interface ObservabilityRuntime {
  readonly logger: StructuredLogger;
  readonly prometheus: PrometheusTelemetry;
  readonly sharedRedis: Bun.RedisClient | undefined;
}

export interface ObservabilityOverrides {
  readonly logger?: StructuredLogger;
  readonly enableRedis?: boolean;
}

export function createObservabilityRuntime(
  config: AppConfig,
  overrides: ObservabilityOverrides = {},
): ObservabilityRuntime {
  const isProd = config.app.env === "production";

  const logger =
    overrides.logger ??
    createStructuredLogger({
      level: isProd ? config.log.level : "debug",
      base: {
        service: config.app.name,
        env: config.app.env,
      },
      packageLevels: {
        queue: isProd ? "info" : "debug",
      },
      mask: {
        // Merges with all 23 built-in credential keys while redacting domain secrets
        fields: ["phone", "cardToken"],
        paths: ["headers.x-payment-secret"],
      },
      transports: [
        new ConsoleTransport({
          format: isProd ? jsonFormat() : prettyFormat(),
        }),
        ...(isProd
          ? [
              new FileTransport({
                path: config.log.filePath,
                format: jsonFormat(),
                rotate: {
                  maxSize: "50mb",
                  daily: true,
                  timezone: "utc",
                  maxFiles: 14,
                },
              }),
            ]
          : []),
      ],
    });

  const prometheus = createPrometheusTelemetry({
    prefix: "orders_api",
    defaultLabels: {
      service: config.app.name,
      env: config.app.env,
    },
    histogramBuckets: {
      "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
    },
    maxSeries: 5_000,
  });

  // One shared Bun.RedisClient reused across Idempotency, RateLimiter, and Queue (ownsClient: false)
  const sharedRedis =
    overrides.enableRedis === false
      ? undefined
      : new Bun.RedisClient(config.redis.url);

  return { logger, prometheus, sharedRedis };
}
```

> [!TIP]
> **Switching to or adding OpenTelemetry tracing?**
> Install `@opentelemetry/api`, pass `contextProviders: [createOtelLogContextProvider(trace)]` into `createStructuredLogger()`, and create or combine `createOtelTelemetry({ tracer, meter, context, trace, propagation, SpanStatusCode })` for zero trace split across spans and logs. See [Metrics & Tracing](/en/ops/observability).

## 3. Route Schemas & Domain Types (`src/orders/schemas.ts`)

Route validation schemas serve as the single source of truth for both runtime validation and `@sunxjs/openapi` specification generation:

```ts
// src/orders/schemas.ts
import { defineRouteSchemas } from "@sunxjs/http";
import { z } from "zod";

export const CreateOrderBodySchema = z.object({
  customerEmail: z.string().email(),
  sku: z.string().min(1).max(64),
  amountCents: z.number().int().positive(),
  currency: z.enum(["USD", "CNY", "EUR"]).default("USD"),
  cardToken: z.string().min(8),
});

export const OrderSummarySchema = z.object({
  orderId: z.string(),
  customerEmail: z.string().email(),
  sku: z.string(),
  amountCents: z.number().int(),
  currency: z.string(),
  status: z.enum(["paid", "refunded"]),
  chargeId: z.string(),
  createdAt: z.string(),
});

export const createOrderSchemas = defineRouteSchemas({
  body: CreateOrderBodySchema,
});

export const getOrderSchemas = defineRouteSchemas({
  params: z.object({
    orderId: z.string().min(1),
  }),
});

export const refundOrderSchemas = defineRouteSchemas({
  params: z.object({
    orderId: z.string().min(1),
  }),
  body: z.object({
    reason: z.string().min(1).max(200),
  }),
});

export type CreateOrderInput = z.infer<typeof CreateOrderBodySchema>;
export type OrderSummary = z.infer<typeof OrderSummarySchema>;

export interface OrderReceiptJob {
  readonly orderId: string;
  readonly customerEmail: string;
  readonly sku: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly chargeId: string;
}
```

## 4. Order Service & Outbound Gateway Resilience (`src/orders/service.ts`)

`OrdersService` combines `Cache.getOrSet`, `ResilienceRegistry.execute("paymentGateway", ...)`, `Queue.enqueue` (auto-propagating `traceparent` via `queueTraceInterceptor()`), and `packageLogger` with zero tracing boilerplate:

```ts
// src/orders/service.ts
import { Cache } from "@sunxjs/cache";
import { createToken, Injectable, LOGGER, packageLogger, type Logger } from "@sunxjs/core";
import { NotFoundError } from "@sunxjs/http";
import { QueueManager } from "@sunxjs/queue";
import { ResilienceRegistry } from "@sunxjs/resilience";
import type { CreateOrderInput, OrderReceiptJob, OrderSummary } from "./schemas.ts";

/** Injectable payment gateway client abstraction for production HTTP & offline tests. */
export interface PaymentGatewayClient {
  charge(
    input: {
      readonly orderId: string;
      readonly amountCents: number;
      readonly currency: string;
      readonly cardToken: string;
      readonly idempotencyKey: string;
    },
    options: { readonly signal: AbortSignal; readonly attempt: number },
  ): Promise<{ readonly chargeId: string }>;
}

export const PAYMENT_GATEWAY = createToken<PaymentGatewayClient>("orders:payment-gateway");

@Injectable(Cache, QueueManager, ResilienceRegistry, PAYMENT_GATEWAY, LOGGER)
export class OrdersService {
  readonly #orders = new Map<string, OrderSummary>();
  readonly #log: Logger;

  constructor(
    private readonly cache: Cache,
    private readonly queues: QueueManager,
    private readonly resilience: ResilienceRegistry,
    private readonly paymentGateway: PaymentGatewayClient,
    logger: Logger,
  ) {
    this.#log = packageLogger(logger, "orders");
  }

  async createOrder(input: CreateOrderInput, idempotencyKey: string): Promise<OrderSummary> {
    const orderId = `ord_${Bun.randomUUIDv7()}`;

    this.#log.info("Creating order and charging payment gateway", {
      event: "order.create.started",
      orderId,
      sku: input.sku,
      amountCents: input.amountCents,
      cardToken: input.cardToken, // automatically masked to "[REDACTED]" by @sunxjs/logger
    });

    // 1. Outbound payment call guarded by retry(+RetryBudget) -> circuitBreaker -> bulkhead -> timeout
    const { chargeId } = await this.resilience.execute(
      "paymentGateway",
      ({ signal, attempt }) =>
        this.paymentGateway.charge(
          {
            orderId,
            amountCents: input.amountCents,
            currency: input.currency,
            cardToken: input.cardToken,
            idempotencyKey,
          },
          { signal, attempt },
        ),
    );

    const summary: OrderSummary = {
      orderId,
      customerEmail: input.customerEmail,
      sku: input.sku,
      amountCents: input.amountCents,
      currency: input.currency,
      status: "paid",
      chargeId,
      createdAt: new Date().toISOString(),
    };
    this.#orders.set(orderId, summary);

    // 2. Prime cache for subsequent reads
    await this.cache.set(`order:${orderId}`, summary, { ttl: 60_000 });

    // 3. Enqueue receipt job (queueTraceInterceptor auto-injects traceparent & x-request-id)
    const receiptsQueue = this.queues.queue<OrderReceiptJob>("receipts");
    await receiptsQueue.enqueue(
      "issue-receipt",
      {
        orderId,
        customerEmail: input.customerEmail,
        sku: input.sku,
        amountCents: input.amountCents,
        currency: input.currency,
        chargeId,
      },
      {
        maxAttempts: 5,
        backoff: { type: "exponential", delayMs: 200, maxDelayMs: 10_000, jitter: true },
      },
    );

    this.#log.info("Order paid and receipt job enqueued", {
      event: "order.create.completed",
      orderId,
      chargeId,
    });

    return summary;
  }

  async getOrderSummary(orderId: string): Promise<OrderSummary> {
    // Singleflight read-through cache instrumented by cacheTelemetry
    const summary = await this.cache.getOrSet(
      `order:${orderId}`,
      async () => this.#orders.get(orderId),
      { ttl: 60_000 },
    );

    if (!summary) {
      throw new NotFoundError(`Order "${orderId}" not found.`);
    }
    return summary;
  }

  async refundOrder(orderId: string, reason: string): Promise<OrderSummary> {
    const existing = this.#orders.get(orderId);
    if (!existing) {
      throw new NotFoundError(`Order "${orderId}" not found.`);
    }
    const updated: OrderSummary = { ...existing, status: "refunded" };
    this.#orders.set(orderId, updated);
    await this.cache.del(`order:${orderId}`);

    this.#log.info("Order refunded", {
      event: "order.refund.completed",
      orderId,
      reason,
    });
    return updated;
  }
}
```

## 5. Async Receipt Worker (`src/orders/processor.ts`)

When consuming `"receipts"`, `queueTraceInterceptor()` automatically restores the upstream HTTP `traceId` and mints a child `spanId`. Wrapping the side effects in `IdempotencyService.execute()` guarantees that receipt archiving (`@sunxjs/storage`) and receipt email delivery (`@sunxjs/email` + `emailTraceHook()`) happen at most once even under queue retries:

```ts
// src/orders/processor.ts
import { Injectable, LOGGER, packageLogger, type Logger } from "@sunxjs/core";
import { Mailer } from "@sunxjs/email";
import { IdempotencyService } from "@sunxjs/idempotency";
import { Process, Processor, type JobContext } from "@sunxjs/queue";
import { Storage } from "@sunxjs/storage";
import type { OrderReceiptJob } from "./schemas.ts";

@Injectable(IdempotencyService, Storage, Mailer, LOGGER)
@Processor("receipts", { concurrency: 4, timeout: 15_000 })
export class OrderReceiptProcessor {
  readonly #log: Logger;

  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly storage: Storage,
    private readonly mailer: Mailer,
    logger: Logger,
  ) {
    this.#log = packageLogger(logger, "orders-worker");
  }

  @Process("issue-receipt")
  async handleIssueReceipt(job: JobContext<OrderReceiptJob>): Promise<void> {
    const { orderId, customerEmail, sku, amountCents, currency, chargeId } = job.data;

    const result = await this.idempotency.execute(
      {
        key: `worker:receipt:${orderId}`,
        fingerprint: `${chargeId}:${amountCents}:${currency}`,
        ttlMs: 7 * 24 * 60 * 60 * 1000,
        lockTtlMs: 30_000,
        signal: job.signal,
      },
      async () => {
        // 1. Archive immutable JSON receipt (storageTelemetry tracks duration & bytes)
        const receiptKey = `receipts/${orderId}.json`;
        const payload = JSON.stringify(
          { orderId, chargeId, sku, amountCents, currency, issuedAt: new Date().toISOString() },
          null,
          2,
        );
        await this.storage.put(receiptKey, payload, { contentType: "application/json" });

        // 2. Send templated receipt email (emailTraceHook auto-attaches traceparent & X-Request-Id)
        const sent = await this.mailer.sendTemplate(
          "order-receipt",
          { orderId, sku, amountCents, currency },
          {
            to: customerEmail,
            idempotencyKey: `mail:receipt:${orderId}`,
            signal: job.signal,
          },
        );

        return { receiptKey, messageId: sent.id };
      },
    );

    this.#log.info("Order receipt job settled", {
      event: "order.receipt.settled",
      orderId,
      replayed: result.replayed,
      receiptKey: result.value.receiptKey,
    });
  }
}
```

## 6. Orders Controller (`src/orders/controller.ts`)

Declarative decorators keep validation, OpenAPI documentation, idempotency, and inbound resilience concise and co-located at the controller boundary:

```ts
// src/orders/controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, type Input } from "@sunxjs/http";
import { getIdempotencyContext, Idempotent } from "@sunxjs/idempotency";
import { ApiDoc, ApiResponse } from "@sunxjs/openapi";
import { Bulkhead, CircuitBreaker, RateLimit, Timeout } from "@sunxjs/resilience/http";
import {
  createOrderSchemas,
  getOrderSchemas,
  OrderSummarySchema,
  refundOrderSchemas,
} from "./schemas.ts";
import { OrdersService } from "./service.ts";

@Injectable(OrdersService)
@ApiDoc({ tags: ["Orders"], description: "Order & Payment API" })
@Controller("/orders")
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post("/", createOrderSchemas)
  @RateLimit({ limit: 30, windowMs: 60_000 })
  @Bulkhead({ maxConcurrent: 20, maxQueue: 10, queueTimeoutMs: 1_000 })
  @CircuitBreaker({ failureThreshold: 5, openDurationMs: 15_000 })
  @Idempotent({
    keyPrefix: "orders:create",
    ttlMs: 24 * 60 * 60 * 1000,
    onConflict: "wait",
    waitTimeoutMs: 5_000,
  })
  @ApiDoc({ summary: "Create order and charge payment" })
  @ApiResponse({
    201: { description: "Order created and paid", schema: OrderSummarySchema },
    409: { description: "Concurrent request with same Idempotency-Key" },
    422: { description: "Validation failed or Idempotency-Key payload mismatch" },
  })
  create(input: Input<typeof createOrderSchemas>) {
    const idem = getIdempotencyContext(input);
    return this.orders.createOrder(input.body, idem?.rawKey ?? Bun.randomUUIDv7());
  }

  @Get("/:orderId", getOrderSchemas)
  @ApiDoc({ summary: "Get order summary (cached)" })
  @ApiResponse({
    200: { description: "Order summary", schema: OrderSummarySchema },
    404: { description: "Order not found" },
  })
  getOne(input: Input<typeof getOrderSchemas>) {
    return this.orders.getOrderSummary(input.params.orderId);
  }

  @Post("/:orderId/refund", refundOrderSchemas)
  @Timeout(5_000)
  @Idempotent({
    key: (ctx) => {
      const operator = ctx.headers.get("x-operator-id") ?? "system";
      return `refund:${ctx.params.orderId}:${operator}`;
    },
    mode: "replay",
    ttlMs: 24 * 60 * 60 * 1000,
  })
  @ApiDoc({ summary: "Refund an existing order" })
  @ApiResponse({
    201: { description: "Order refunded", schema: OrderSummarySchema },
    404: { description: "Order not found" },
  })
  refund(input: Input<typeof refundOrderSchemas>) {
    return this.orders.refundOrder(input.params.orderId, input.body.reason);
  }
}
```

## 7. Application Assembly, Golden Middleware Chain & Shutdown (`src/main.ts`)

Extracting `createOrderPlatformApp()` allows both production startup and zero-port end-to-end tests to exercise the exact same module graph and middleware pipeline:

```ts
// src/main.ts
import { CacheModule } from "@sunxjs/cache";
import { defineModule } from "@sunxjs/core";
import {
  EmailModule,
  escapeHtml,
  LogEmailTransport,
  type EmailTransport,
} from "@sunxjs/email";
import {
  cors,
  healthCheck,
  HttpFactory,
  HttpModule,
  securityHeaders,
  type HttpApp,
  type HttpContext,
} from "@sunxjs/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  MemoryIdempotencyStore,
  RedisIdempotencyStore,
  type IdempotencyStore,
} from "@sunxjs/idempotency";
import {
  emailTraceHook,
  LoggerModule,
  type StructuredLogger,
} from "@sunxjs/logger";
import { httpLogging } from "@sunxjs/logger/http";
import { queueTraceInterceptor } from "@sunxjs/logger/queue";
import { cacheTelemetry } from "@sunxjs/observability/cache";
import { emailTelemetry } from "@sunxjs/observability/email";
import { httpTelemetry } from "@sunxjs/observability/http";
import { type PrometheusTelemetry } from "@sunxjs/observability/prometheus";
import { queueTelemetry } from "@sunxjs/observability/queue";
import { storageTelemetry } from "@sunxjs/observability/storage";
import { OpenApiModule } from "@sunxjs/openapi";
import { ScalarRenderer } from "@sunxjs/openapi/scalar";
import {
  MemoryQueueDriver,
  QueueManager,
  QueueModule,
  type QueueDriver,
} from "@sunxjs/queue";
import { RedisQueueDriver } from "@sunxjs/queue/redis";
import {
  bulkhead,
  circuitBreaker,
  pipeline,
  rateLimiter,
  ResilienceModule,
  ResilienceRegistry,
  retry,
  RetryBudget,
  timeout,
} from "@sunxjs/resilience";
import { httpRateLimit, httpResilience } from "@sunxjs/resilience/http";
import { RedisRateLimitStore } from "@sunxjs/resilience/redis";
import {
  LocalStorageDriver,
  Storage,
  StorageModule,
  type StorageDriver,
} from "@sunxjs/storage";
import { loadAppConfig, type AppConfig } from "./config.ts";
import { createObservabilityRuntime } from "./observability.ts";
import { OrdersController } from "./orders/controller.ts";
import { OrderReceiptProcessor } from "./orders/processor.ts";
import {
  OrdersService,
  PAYMENT_GATEWAY,
  type PaymentGatewayClient,
} from "./orders/service.ts";

export interface PlatformTestOverrides {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: StructuredLogger;
  readonly useMemoryBackends?: boolean;
  readonly paymentGateway?: PaymentGatewayClient;
  readonly storageDriver?: StorageDriver;
  readonly emailTransport?: EmailTransport;
  readonly queueDriver?: QueueDriver;
  readonly idempotencyStore?: IdempotencyStore;
}

export interface OrderPlatformContext {
  readonly app: HttpApp;
  readonly config: AppConfig;
  readonly logger: StructuredLogger;
  readonly prometheus: PrometheusTelemetry;
  readonly sharedRedis: Bun.RedisClient | undefined;
}

function createHttpPaymentGateway(gatewayUrl: string): PaymentGatewayClient {
  return {
    async charge(input, { signal, attempt }) {
      const res = await fetch(gatewayUrl, {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          "idempotency-key": input.idempotencyKey,
          "x-retry-attempt": String(attempt),
        },
        body: JSON.stringify({
          orderId: input.orderId,
          amountCents: input.amountCents,
          currency: input.currency,
          cardToken: input.cardToken,
        }),
      });
      if (!res.ok) {
        throw new Error(`Payment gateway responded with HTTP ${res.status}`);
      }
      return (await res.json()) as { readonly chargeId: string };
    },
  };
}

export async function createOrderPlatformApp(
  overrides: PlatformTestOverrides = {},
): Promise<OrderPlatformContext> {
  const { loaded, config } = await loadAppConfig(overrides.env);
  const useMemory = overrides.useMemoryBackends === true;
  const isProd = config.app.env === "production";

  const { logger, prometheus, sharedRedis } = createObservabilityRuntime(config, {
    logger: overrides.logger,
    enableRedis: !useMemory,
  });

  // Shared Bun.RedisClient: every adapter defaults to ownsClient: false
  const idempotencyStore: IdempotencyStore =
    overrides.idempotencyStore ??
    (sharedRedis
      ? new RedisIdempotencyStore({ client: sharedRedis, keyPrefix: "orders:idem" })
      : new MemoryIdempotencyStore());

  const queueDriver: QueueDriver =
    overrides.queueDriver ??
    (sharedRedis
      ? new RedisQueueDriver({ client: sharedRedis, keyPrefix: "orders:queue" })
      : new MemoryQueueDriver());

  const storageDriver: StorageDriver =
    overrides.storageDriver ??
    new LocalStorageDriver({ root: "./data/receipts", cleanupEmptyDirs: true });

  const emailTransport: EmailTransport =
    overrides.emailTransport ?? new LogEmailTransport();

  const paymentRetryBudget = new RetryBudget({
    ttlMs: 10_000,
    retryRatio: 0.2,
    minRetriesPerSecond: 10,
  });

  // Infrastructure dynamic modules (reused by reference to satisfy explicit @sunxjs/core visibility)
  const loggerModule = LoggerModule.forRoot(logger);
  const cacheModule = CacheModule.forRoot({
    namespace: "orders",
    defaultTtl: 60_000,
    observer: cacheTelemetry(prometheus, { namespace: "orders" }),
  });
  const storageModule = StorageModule.forRoot({
    driver: storageDriver,
    prefix: "orders",
    maxObjectSize: 5 * 1024 * 1024,
    observer: storageTelemetry(prometheus, { disk: "receipts" }),
  });
  const emailModule = EmailModule.forRoot({
    from: { name: "Acme Billing", address: config.mail.from },
    transport: emailTransport,
    onBeforeSend: emailTraceHook(),
    observer: emailTelemetry(prometheus, { transport: useMemory ? "memory" : "log" }),
    retry: { maxAttempts: 3, delayMs: 100, maxDelayMs: 2_000 },
    templates: {
      "order-receipt": (data: {
        orderId: string;
        sku: string;
        amountCents: number;
        currency: string;
      }) => ({
        subject: `Receipt for order ${data.orderId}`,
        text: `Thank you! Order ${data.orderId} (${data.sku}) paid: ${data.amountCents} ${data.currency}.`,
        html: `<p>Order <strong>${escapeHtml(data.orderId)}</strong> (${escapeHtml(data.sku)}) paid.</p>`,
      }),
    },
  });
  const idempotencyModule = IdempotencyModule.forRoot({
    store: idempotencyStore,
    ttlMs: 24 * 60 * 60 * 1000,
    lockTtlMs: 30_000,
  });
  const resilienceModule = ResilienceModule.forRoot({
    policies: {
      paymentGateway: (hooks) =>
        pipeline("payment-gateway")
          .use(
            retry({
              ...hooks,
              maxAttempts: 3,
              backoff: "exponential",
              baseDelayMs: 50,
              maxDelayMs: 1_500,
              jitter: "full",
              budget: paymentRetryBudget,
            }),
            circuitBreaker({
              ...hooks,
              failureRateThreshold: 0.5,
              windowMs: 10_000,
              minimumCalls: 10,
              openDurationMs: 15_000,
            }),
            bulkhead({
              ...hooks,
              maxConcurrent: 20,
              maxQueue: 50,
              queueTimeoutMs: 1_000,
            }),
            timeout({
              ...hooks,
              timeoutMs: config.payment.timeoutMs,
            }),
          )
          .build(),
    },
  });
  // Omitting modules auto-discovers every @Processor in the app graph with zero circular imports
  const queueModule = QueueModule.forRoot({
    driver: queueDriver,
    interceptors: [queueTraceInterceptor()],
    observers: [queueTelemetry(prometheus, { driver: sharedRedis ? "redis" : "memory" })],
  });

  const ordersModule = defineModule({
    name: "OrdersModule",
    imports: [
      cacheModule,
      storageModule,
      emailModule,
      idempotencyModule,
      resilienceModule,
      queueModule,
    ],
    providers: [
      {
        provide: PAYMENT_GATEWAY,
        useValue:
          overrides.paymentGateway ??
          createHttpPaymentGateway(config.payment.gatewayUrl),
      },
      OrdersService,
      OrdersController,
      OrderReceiptProcessor,
    ],
    exports: [OrdersService],
  });

  const appModule = defineModule({
    name: "AppModule",
    imports: [
      loggerModule,
      cacheModule,
      storageModule,
      emailModule,
      idempotencyModule,
      resilienceModule,
      queueModule,
      ordersModule,
      HttpModule.forRoot({
        prefix: "/api/v1",
        imports: [idempotencyModule],
        timeout: 30_000,
        shutdown: {
          drainDelay: isProd ? 5_000 : 0,
          timeout: 15_000,
        },
      }),
      OpenApiModule.forRoot({
        title: "Order & Payment Platform",
        version: "1.0.0",
        prefix: "/api/v1",
        renderer: new ScalarRenderer({ assets: "cdn" }),
      }),
    ],
  });

  const app = await HttpFactory.create(appModule, {
    config: loaded.config,
    logger,
  });

  const isInfraPath = (ctx: HttpContext): boolean =>
    ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics";

  // Cluster-wide rate limiter reusing sharedRedis (ownsClient: false)
  const globalLimiter = rateLimiter({
    name: "api-global",
    algorithm: "sliding-window",
    limit: 200,
    windowMs: 60_000,
    failureMode: "fail-open",
    ...(sharedRedis
      ? { store: new RedisRateLimitStore({ client: sharedRedis, keyPrefix: "orders:rl" }) }
      : {}),
  });

  const metricsHandler = prometheus.createHandler();
  const storage = app.get(Storage);
  const queues = app.get(QueueManager);
  const resilience = app.get(ResilienceRegistry);

  // Golden Middleware Chain
  app.use(
    // 1. Outermost metrics & span lifecycle
    httpTelemetry(prometheus, { ignore: isInfraPath }),
    // 2. Structured access logs & AsyncLocalStorage trace context
    httpLogging(logger, { ignore: isInfraPath, exposeRequestIdHeader: true }),
    // 3. CORS & security response headers
    cors({ origin: config.http.corsOrigins.split(","), credentials: true }),
    securityHeaders({ hsts: isProd }),
    // 4. K8s liveness (/livez auto-exempt during drain) & readiness dependency checks
    healthCheck({
      livenessPath: "/livez",
      readinessPath: "/readyz",
      timeoutMs: 3_000,
      checks: {
        redis: async () => {
          if (!sharedRedis) return true;
          return (await sharedRedis.send("PING", [])) === "PONG";
        },
        storage: async () => {
          await storage.exists(".healthcheck");
          return true;
        },
        queue: async () => {
          await queues.queue("receipts").getStats();
          return true;
        },
      },
    }),
    // 5. Root-level Prometheus /metrics endpoint (bypasses rate limits & idempotency)
    (ctx, next) => (ctx.method === "GET" && ctx.path === "/metrics" ? metricsHandler() : next()),
    // 6. Inbound rate limiting & route-level resilience decorators
    httpRateLimit({ limiter: globalLimiter, skip: isInfraPath }),
    httpResilience({ registry: resilience, skip: isInfraPath }),
    // 7. Declarative @Idempotent middleware
    IdempotencyMiddleware,
  );

  // Graceful shutdown: close logger & shared Redis only after HTTP drain & module teardown complete
  app.enableShutdownHooks({
    onAfterClose: async () => {
      await globalLimiter.dispose();
      await logger.close();
      sharedRedis?.close();
    },
  });

  return { app, config, logger, prometheus, sharedRedis };
}

if (import.meta.main) {
  const { app, config, logger } = await createOrderPlatformApp();
  const server = await app.listen(config.http.port);
  logger.info("Order & Payment Platform started", {
    event: "app.started",
    url: String(server.url),
    docs: `${server.url}api/v1/docs`,
    metrics: `${server.url}metrics`,
  });
}
```

## 8. End-to-End Integration Test (`test/orders.e2e.test.ts`)

Combining `@sunxjs/http`'s zero-port `app.inject()` with `@sunxjs/logger/testing`'s `createTestLogger()` verifies **idempotent replay, SHA-256 payload mismatch protection, end-to-end `traceId` propagation across HTTP → Service → Queue Worker → Email, PII masking, Kubernetes probes, and Prometheus `/metrics`** in milliseconds with no external Redis or open TCP sockets:

```ts
// test/orders.e2e.test.ts
import { describe, expect, it } from "bun:test";
import { MemoryEmailTransport } from "@sunxjs/email";
import { createTestLogger } from "@sunxjs/logger/testing";
import { MemoryStorageDriver } from "@sunxjs/storage";
import { createOrderPlatformApp } from "../src/main.ts";

describe("Order & Payment Platform E2E", () => {
  it("enforces idempotency, propagates traceId end-to-end, redacts secrets, and exports metrics", async () => {
    const { logger, memory } = createTestLogger();
    const emailTransport = new MemoryEmailTransport();
    const storageDriver = new MemoryStorageDriver();

    let gatewayCalls = 0;
    const { app } = await createOrderPlatformApp({
      env: { APP_APP__ENV: "test" },
      logger,
      useMemoryBackends: true,
      storageDriver,
      emailTransport,
      paymentGateway: {
        async charge({ orderId }) {
          gatewayCalls += 1;
          return { chargeId: `chg_${orderId}` };
        },
      },
    });

    await app.start();
    try {
      const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const traceparent = `00-${incomingTraceId}-00f067aa0ba902b7-01`;
      const orderBody = {
        customerEmail: "ada@acme.dev",
        sku: "PRO-ANNUAL",
        amountCents: 9900,
        currency: "USD",
        cardToken: "tok_live_secret_987654",
      };

      // 1. Initial order creation returns 201 and charges payment gateway once
      const first = await app.inject({
        method: "POST",
        url: "/api/v1/orders",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "client-order-001",
          traceparent,
        },
        body: JSON.stringify(orderBody),
      });
      expect(first.status).toBe(201);
      expect(first.headers.get("x-request-id")).toBeTruthy();
      expect(first.headers.get("idempotency-replayed")).toBeNull();
      const created = (await first.json()) as { orderId: string; chargeId: string };
      expect(gatewayCalls).toBe(1);

      // 2. Duplicate request with same Idempotency-Key & payload replays 201 without re-charging
      const replayed = await app.inject({
        method: "POST",
        url: "/api/v1/orders",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "client-order-001",
        },
        body: JSON.stringify(orderBody),
      });
      expect(replayed.status).toBe(201);
      expect(replayed.headers.get("idempotency-replayed")).toBe("true");
      expect(((await replayed.json()) as { orderId: string }).orderId).toBe(created.orderId);
      expect(gatewayCalls).toBe(1);

      // 3. Reusing the same Idempotency-Key with a modified payload fails with 422 (IdempotencyPayloadMismatchError)
      const tampered = await app.inject({
        method: "POST",
        url: "/api/v1/orders",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "client-order-001",
        },
        body: JSON.stringify({ ...orderBody, amountCents: 19900 }),
      });
      expect(tampered.status).toBe(422);

      // Allow the in-memory worker to finish processing the receipt job
      await Bun.sleep(50);

      // 4. Verify end-to-end trace correlation and secret redaction across HTTP -> Worker -> Email
      const startLog = memory.findByEvent("order.create.started")[0]!;
      const workerLog = memory.findByEvent("order.receipt.settled")[0]!;
      expect(startLog.entry.traceId).toBe(incomingTraceId);
      expect(workerLog.entry.traceId).toBe(incomingTraceId);
      expect(startLog.entry.context.cardToken).toBe("[REDACTED]");

      expect(emailTransport.outbox).toHaveLength(1);
      expect(emailTransport.last()?.headers["traceparent"]).toContain(incomingTraceId);

      // 5. Verify Kubernetes probes and Prometheus exposition
      expect((await app.inject("/livez")).status).toBe(200);
      expect((await app.inject("/readyz")).status).toBe(200);

      const metricsRes = await app.inject("/metrics");
      expect(metricsRes.status).toBe(200);
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain("orders_api_http_server_requests");
      expect(metricsText).toContain("orders_api_queue_jobs");
      expect(metricsText).toContain("orders_api_storage_operations");
      expect(metricsText).toContain("orders_api_email_operations");
    } finally {
      await app.close();
    }
  });
});
```

## Production Launch Checklist

- **Secrets & config**: inject credentials via `APP_` environment variables or mounted secrets; never commit plaintext credentials.
- **Middleware order**: verify `httpTelemetry` wraps `httpLogging`, `healthCheck` precedes `httpRateLimit`, and `httpResilience` precedes `IdempotencyMiddleware`.
- **Connection ownership**: keep `ownsClient: false` on every Redis adapter sharing `sharedRedis`, and close `logger` + `sharedRedis` inside `app.enableShutdownHooks({ onAfterClose })`.
- **Kubernetes probes**: point `livenessProbe` to `/livez` (exempt during graceful drain so kubelet never kills a draining pod) and `readinessProbe` to `/readyz`; set `terminationGracePeriodSeconds` greater than `shutdown.drainDelay + shutdown.timeout`.
- **Metric cardinality**: keep `maxSeries` configured on Prometheus and never pass unbounded IDs (`userId`, `orderId`, `jobId`) as custom telemetry attributes.
