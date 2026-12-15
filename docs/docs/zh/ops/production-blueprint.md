# 生产服务集成蓝图

本篇通过一个完整的 **订单与支付平台（`order-payment-api`）** 工程蓝图，把 Sunx 的核心能力与全部生产级包串成一套可直接落地的模块化架构：

- **配置管理**：`@sunxjs/core` `loadConfig()` + 环境变量覆盖 + Zod（Standard Schema v1）强校验
- **结构化日志与链路追踪**：`@sunxjs/logger`（开发 Pretty / 生产 NDJSON + 轮转文件 + 敏感字段脱敏）+ `AsyncLocalStorage` + `httpLogging` + `queueTraceInterceptor` + `emailTraceHook`
- **指标与追踪**：`@sunxjs/observability`（Prometheus `/metrics` + 6 大子系统桥接 + 可无缝切换 OpenTelemetry）
- **接口与任务双层幂等**：`@sunxjs/idempotency`（`@Idempotent` HTTP 防重与重放 + Worker 内 `IdempotencyService.execute()` 精确一次收据归档发信）
- **入站与出站双层弹性保护**：`@sunxjs/resilience`（`httpRateLimit` + `httpResilience` + `@RateLimit`/`@Bulkhead`/`@CircuitBreaker` + 出站支付网关 `ResilienceRegistry` 管线 + `RetryBudget`）
- **全套基础设施**：`@sunxjs/http`、`@sunxjs/openapi`、`@sunxjs/cache`、`@sunxjs/queue`、`@sunxjs/storage`、`@sunxjs/email`、共享 `Bun.RedisClient`、K8s `/livez` & `/readyz` 与优雅停机
- **零端口端到端测试**：`app.inject()` + `createTestLogger()`

## 工程目录与架构流转

```text
order-payment-api/
├── src/
│   ├── config.ts                 # loadConfig() 配置文件 + 环境变量 + Zod Schema
│   ├── observability.ts          # Logger + Prometheus(或 OTel) + 共享 Bun.RedisClient
│   ├── orders/
│   │   ├── schemas.ts            # 路由 Standard Schema 与 OpenAPI 响应模型
│   │   ├── service.ts            # Cache.getOrSet + ResilienceRegistry 出站扣款 + Queue.enqueue
│   │   ├── processor.ts          # Queue Worker + IdempotencyService + Storage + Mailer
│   │   └── controller.ts         # @Idempotent + @RateLimit + @Bulkhead + @CircuitBreaker + @ApiDoc
│   └── main.ts                   # createOrderPlatformApp() + 黄金中间件链 + 优雅停机
└── test/
    └── orders.e2e.test.ts        # app.inject() + createTestLogger() 全链路集成测试
```

单笔下单请求的完整生命周期如下：

```text
POST /api/v1/orders (Idempotency-Key: ord-req-001, traceparent: 00-...)
  │
  ├─▶ 1. httpTelemetry  ──▶ 提取 traceparent，开启 Server Span，记录 RED 指标
  ├─▶ 2. httpLogging    ──▶ 对齐 traceId/spanId，生成/复用 x-request-id，进入 ALS
  ├─▶ 3. cors & securityHeaders
  ├─▶ 4. healthCheck & /metrics 短路（不消耗限流配额）
  ├─▶ 5. httpRateLimit(Redis) + httpResilience(@RateLimit/@Bulkhead/@CircuitBreaker)
  ├─▶ 6. IdempotencyMiddleware ──▶ SHA-256 指纹校验 + Redis Lua 锁（重放直接返回 201）
  ├─▶ 7. Zod Body 校验 ──▶ OrdersController.create()
  │        │
  │        ├─▶ ResilienceRegistry.execute("paymentGateway")
  │        │     retry(+RetryBudget) -> circuitBreaker -> bulkhead -> timeout(3s)
  │        ├─▶ Cache.set("order:<id>", summary)  (cacheTelemetry)
  │        └─▶ Queue("receipts").enqueue("issue-receipt", ...)
  │              └─▶ queueTraceInterceptor().onEnqueue 自动注入 traceparent
  │
  └─▶ 异步 Worker (OrdersReceiptProcessor)
        ├─▶ queueTraceInterceptor().wrapExecution 自动还原同一 traceId + 新 spanId
        ├─▶ IdempotencyService.execute("receipt:<orderId>") 防至少一次重复投递
        ├─▶ Storage.put("receipts/<orderId>.json")      (storageTelemetry)
        └─▶ Mailer.sendTemplate("order-receipt", ...)   (emailTraceHook + emailTelemetry)
```

## 1. 配置加载与校验（`src/config.ts`）

使用 `@sunxjs/core` 内置的 `loadConfig()`，支持从配置文件加载并叠加 `APP_` 前缀环境变量（自动类型转换），最终由 Zod Schema 做严格启动期校验（失败即快速退出，不带病启动）：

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
    optional: true, // 允许纯环境变量部署（无配置文件也能启动）
    environment: Bun.env.NODE_ENV ?? "development",
    env: {
      prefix: "APP_",   // 例如 APP_HTTP__PORT=8080、APP_LOG__LEVEL=debug
      coerce: true,     // 自动将数字与布尔字符串转为强类型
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

## 2. 可观测运行时与共享 Redis（`src/observability.ts`）

把结构化日志、指标注册表与共享 `Bun.RedisClient` 封装为可测试的运行时工厂。开发环境输出彩色 Pretty 日志，生产环境同时输出扁平 NDJSON 到 `stdout`/`stderr` 与按大小/按天轮转的 `FileTransport`：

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
        // 自动叠加内置 23 个凭据键，同时保护业务敏感字段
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

  // 单个共享 Bun.RedisClient 同时服务 Idempotency、RateLimiter 与 Queue（ownsClient: false）
  const sharedRedis =
    overrides.enableRedis === false
      ? undefined
      : new Bun.RedisClient(config.redis.url);

  return { logger, prometheus, sharedRedis };
}
```

> [!TIP]
> **需要接入 OpenTelemetry 分布式追踪？**
> 只需安装 `@opentelemetry/api`，在 `createStructuredLogger` 中追加 `contextProviders: [createOtelLogContextProvider(trace)]`，并用 `createOtelTelemetry({ tracer, meter, context, trace, propagation, SpanStatusCode })` 替代或组合 `prometheus` 即可实现零追踪分裂。详见 [指标与追踪](/ops/observability)。

## 3. 路由 Schema 与领域模型（`src/orders/schemas.ts`）

请求校验 Schema 同时是运行期校验与 `@sunxjs/openapi` 文档生成的唯一真相源：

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

## 4. 订单核心服务与支付网关出站弹性（`src/orders/service.ts`）

`OrdersService` 演示了业务层如何零样板协同使用 `Cache.getOrSet`、`ResilienceRegistry.execute`、`Queue.enqueue`（经 `queueTraceInterceptor()` 自动透传 `traceparent`）与 `packageLogger`：

```ts
// src/orders/service.ts
import { Cache } from "@sunxjs/cache";
import { createToken, Injectable, LOGGER, packageLogger, type Logger } from "@sunxjs/core";
import { NotFoundError } from "@sunxjs/http";
import { QueueManager } from "@sunxjs/queue";
import { ResilienceRegistry } from "@sunxjs/resilience";
import type { CreateOrderInput, OrderReceiptJob, OrderSummary } from "./schemas.ts";

/** 可替换的支付网关客户端抽象，便于生产 HTTP 调用与单测零网络替身注入。 */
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
      cardToken: input.cardToken, // 将被 @sunxjs/logger 自动脱敏为 "[REDACTED]"
    });

    // 1. 通过命名弹性管线调用外部支付网关（retry + RetryBudget -> circuitBreaker -> bulkhead -> timeout）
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

    // 2. 写入缓存，减轻后续查询压力
    await this.cache.set(`order:${orderId}`, summary, { ttl: 60_000 });

    // 3. 投递后台收据归档与邮件通知任务（queueTraceInterceptor 自动注入 traceparent 与 x-request-id）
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
    // Read-through + Singleflight 防缓存击穿，cacheTelemetry 自动采集命中率与耗时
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

## 5. 异步收据 Worker（`src/orders/processor.ts`）

消费 `"receipts"` 队列时，`queueTraceInterceptor()` 已自动还原上游 HTTP 请求的 `traceId` 并生成当前消费节点的新 `spanId`；内部通过 `IdempotencyService.execute()` 确保即便任务因重试重复投递，收据归档（`@sunxjs/storage`）与邮件发送（`@sunxjs/email` + `emailTraceHook()`）也只会执行一次：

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
        // 1. 将不可变收据归档到对象存储（storageTelemetry 自动记录耗时与字节数）
        const receiptKey = `receipts/${orderId}.json`;
        const payload = JSON.stringify(
          { orderId, chargeId, sku, amountCents, currency, issuedAt: new Date().toISOString() },
          null,
          2,
        );
        await this.storage.put(receiptKey, payload, { contentType: "application/json" });

        // 2. 发送模板收据邮件（emailTraceHook 自动附加同一 traceparent 与 X-Request-Id）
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

## 6. 订单控制器（`src/orders/controller.ts`）

将校验、OpenAPI 文档、幂等保护与入站弹性保护全部通过声明式装饰器收拢到控制器边界：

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

## 7. 应用组装、黄金中间件链与优雅停机（`src/main.ts`）

将应用构建逻辑抽成 `createOrderPlatformApp()` 工厂，既可作为生产入口直接监听端口，也能被端到端测试零改动复用：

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

  // 共享 Redis 连接：所有适配器均默认 ownsClient: false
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

  // 组装基础设施动态模块（单实例复用，严格遵循 @sunxjs/core 显式模块可见性）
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

  // 省略 modules 时自动扫描全应用图中的 @Processor（OrderReceiptProcessor 自动发现且零环依赖）
  const queueModule = QueueModule.forRoot({
    driver: queueDriver,
    interceptors: [queueTraceInterceptor()],
    observers: [queueTelemetry(prometheus, { driver: sharedRedis ? "redis" : "memory" })],
  });

  // 业务模块显式导入它所依赖的全部基础设施模块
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

  // 分布式全局限流器（共享 Redis 连接，ownsClient: false）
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

  // 黄金中间件顺序链
  app.use(
    // 1. 最外层指标与 Span
    httpTelemetry(prometheus, { ignore: isInfraPath }),
    // 2. 结构化访问日志与 AsyncLocalStorage 追踪上下文
    httpLogging(logger, { ignore: isInfraPath, exposeRequestIdHeader: true }),
    // 3. 跨域与安全响应头
    cors({ origin: config.http.corsOrigins.split(","), credentials: true }),
    securityHeaders({ hsts: isProd }),
    // 4. K8s 存活探针（/livez 排空期自动豁免）与就绪探针（并行检查依赖）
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
    // 5. 根路径 Prometheus /metrics 端点（不进入限流与幂等）
    (ctx, next) => (ctx.method === "GET" && ctx.path === "/metrics" ? metricsHandler() : next()),
    // 6. 入站限流与路由级弹性保护
    httpRateLimit({ limiter: globalLimiter, skip: isInfraPath }),
    httpResilience({ registry: resilience, skip: isInfraPath }),
    // 7. 声明式 @Idempotent 幂等中间件
    IdempotencyMiddleware,
  );

  // 优雅停机：在 HTTP 排空、Queue Worker 收敛与所有模块销毁完成后，统一关闭日志与共享 Redis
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

## 8. 端到端测试（`test/orders.e2e.test.ts`）

使用 `@sunxjs/http` 的零端口 `app.inject()` 与 `@sunxjs/logger/testing` 的 `createTestLogger()`，无需启动 Redis 或绑定 TCP 端口，即可在几十毫秒内验证**幂等重放、SHA-256 指纹防篡改、跨 HTTP → Queue → Email 全链路 `traceId` 一致性、敏感字段脱敏、健康检查与 Prometheus 指标导出**：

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

      // 1. 首次创建订单（应返回 201 并扣款 1 次）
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

      // 2. 相同 Idempotency-Key + 相同请求体：直接重放 201，不再调用支付网关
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

      // 3. 相同 Idempotency-Key + 篡改金额：SHA-256 指纹不匹配，拒绝返回 422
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

      // 等待后台 MemoryQueueDriver 消费完收据任务
      await Bun.sleep(50);

      // 4. 验证全链路日志追踪与脱敏：HTTP -> Service -> Queue Worker 共享同一 traceId，cardToken 已掩码
      const startLog = memory.findByEvent("order.create.started")[0]!;
      const workerLog = memory.findByEvent("order.receipt.settled")[0]!;
      expect(startLog.entry.traceId).toBe(incomingTraceId);
      expect(workerLog.entry.traceId).toBe(incomingTraceId);
      expect(startLog.entry.context.cardToken).toBe("[REDACTED]");

      // 验证邮件发送器收到了同一条 traceparent
      expect(emailTransport.outbox).toHaveLength(1);
      expect(emailTransport.last()?.headers["traceparent"]).toContain(incomingTraceId);

      // 5. 验证探针与 Prometheus /metrics 输出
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

## 生产上线自检清单

- **配置安全**：将敏感凭据通过 `APP_` 环境变量或密钥挂载注入，禁止提交明文配置文件。
- **中间件顺序**：确认 `httpTelemetry` 位于 `httpLogging` 之前、`healthCheck` 位于 `httpRateLimit` 之前、`httpResilience` 位于 `IdempotencyMiddleware` 之前。
- **防误关连接**：确认所有复用 `sharedRedis` 的 Store/Driver 均保持 `ownsClient: false`，并在 `app.enableShutdownHooks({ onAfterClose })` 末尾统一释放 `logger` 与 `sharedRedis`。
- **Kubernetes 探针**：`livenessProbe` 指向 `/livez`（排空期自动豁免，防止 Pod 正在排空时被误杀），`readinessProbe` 指向 `/readyz`，`terminationGracePeriodSeconds` 应大于 `shutdown.drainDelay + shutdown.timeout`。
- **基数控制**：确认 Prometheus 配置了合理的 `maxSeries`，且自定义 `attributes` 不含 `userId`、`orderId`、`jobId` 等无界高基数字段。
