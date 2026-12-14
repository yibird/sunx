# Package Matrix & Exports

Sunx follows a **microkernel + orthogonal infrastructure packages** architecture across **15 standalone packages**. Aside from the optional build/preload plugin `@sunx/transform` (which depends on `oxc-parser` as a devDependency), all **14 runtime packages have zero third-party runtime dependencies**. Optional ecosystem integrations (TypeBox, ConnectRPC / Protobuf, Scalar, Swagger UI, BullMQ, RabbitMQ, Nodemailer) are isolated behind dedicated subpath exports and optional `peerDependencies`, so unused adapters never enter your dependency graph or bundle.

## 15-Package Matrix

| Package | Responsibility & Guide | Subpath Exports | Runtime Dependencies | Optional Peer Dependencies / CLI |
|---|---|---|---|---|
| `@sunx/core` | Module boundaries, AOT DI, multi-env config, `EventBus`, lifecycle, scopes, base `Logger` ([Core Concepts](/en/guide/core/concepts)) | `.` | **None (zero deps)** | — |
| `@sunx/transform` | Optional Bun build/preload plugin: static constructor & `Injected<typeof TOKEN>` analysis ([Transform](/en/guide/core/transform)) | `.`, `./preload` | `oxc-parser` (build/preload only; install as `devDependencies`) | `@types/bun >= 1.4.3`, `typescript >= 5.0.0` |
| `@sunx/http` | Native `Bun.serve` routing, controllers, middleware, validation, SSE, WebSocket, `app.inject()` ([HTTP Overview](/en/web/overview)) | `.`, `./typebox` | `@sunx/core` | `@sinclair/typebox >= 0.34.0` (optional) |
| `@sunx/rpc` | Dual-mode RPC: zero-dep end-to-end type-safe TS RPC (Unary + SSE streaming) & Connect / gRPC-Web ([RPC](/en/rpc)) | `.`, `./connect`, `./testing` | `@sunx/core` | `@sunx/http` (optional), `@connectrpc/connect >= 2.0.0` (optional), `@bufbuild/protobuf >= 2.0.0` (optional) |
| `@sunx/openapi` | Full-app route auto-discovery, OpenAPI 3.1/3.2 generation, Scalar / Swagger UI renderers ([OpenAPI](/en/openapi)) | `.`, `./scalar`, `./swagger`, `./testing` | `@sunx/core`, `@sunx/http` | `@scalar/api-reference ^1.68.0` (optional), `swagger-ui-dist ^5.32.14` (optional); CLI: `sunx-openapi` |
| `@sunx/auth` | Multi-realm isolation, Stateful/JWT/Hybrid-JWT, dual TTL + sliding renewal, multi-device concurrency/kickout, wildcard RBAC + policies, Bun-native crypto ([Auth](/en/auth)) | `.`, `./http`, `./rpc`, `./redis`, `./testing` | `@sunx/core` | `@sunx/http` (optional), `@sunx/rpc` (optional), `@sunx/cache` (optional) |
| `@sunx/logger` | Flat JSON / Pretty structured logging, redaction, rotating file transport, `AsyncLocalStorage` & W3C trace correlation ([Structured Logging](/en/ops/logger)) | `.`, `./http`, `./queue`, `./testing` | `@sunx/core` | `@sunx/http` (optional), `@sunx/queue` (optional) |
| `@sunx/observability` | Metrics/Tracing bridges for 7 subsystems, duck-typed OTel adapter, Prometheus 0.0.4 exporter ([Metrics & Tracing](/en/ops/observability)) | `.`, `./http`, `./rpc`, `./cache`, `./schedule`, `./storage`, `./queue`, `./email`, `./otel`, `./prometheus` | `@sunx/core`, `@sunx/http`, `@sunx/rpc`, `@sunx/cache`, `@sunx/schedule`, `@sunx/storage`, `@sunx/queue`, `@sunx/email` | Zero third-party deps (OTel adapter duck-types `@opentelemetry/api`) |
| `@sunx/cache` | Multi-level L1/L2 caching, O(1) LRU `MemoryStore`, Singleflight, generational invalidation, batch ops ([Multi-Level Cache](/en/infra/cache)) | `.`, `./testing` | `@sunx/core` | — |
| `@sunx/storage` | Unified object/file storage: Memory, LocalFs (atomic writes & symlink guard), Bun-native S3, multi-disk manager ([Object Storage](/en/infra/storage)) | `.`, `./testing` | `@sunx/core` | — |
| `@sunx/queue` | Reliable job queues: Memory, Bun-native Redis Streams (Lua/EVALSHA), BullMQ, RabbitMQ, DLQ ([Job Queue](/en/infra/queue)) | `.`, `./redis`, `./bullmq`, `./rabbitmq`, `./testing` | `@sunx/core` | `bullmq >= 5.0.0` (optional), `amqplib >= 0.10.0` (optional) |
| `@sunx/schedule` | In-process Cron / Interval / Once scheduler, auto-discovery, cooperative timeout cancellation, `wrapExecution` ([Scheduling](/en/infra/schedule)) | `.` | `@sunx/core` | — |
| `@sunx/email` | Unified email delivery: Memory, Log, Resend, Webhook, optional SMTP, template registry, CRLF guard ([Email Delivery](/en/infra/email)) | `.`, `./resend`, `./webhook`, `./smtp`, `./testing` | `@sunx/core` | `nodemailer >= 6.9.0` (optional) |
| `@sunx/idempotency` | `@Idempotent` decorator, reusable Bun Redis client (atomic Lua + fencing tokens), payload fingerprinting, response replay ([Idempotency](/en/ops/idempotency)) | `.`, `./redis`, `./testing` | `@sunx/core`, `@sunx/http` | — |
| `@sunx/resilience` | Timeout, Retry (with RetryBudget), CircuitBreaker, Bulkhead, RateLimiter (Memory/Redis), Fallback, Hedge ([Resilience](/en/ops/resilience)) | `.`, `./http`, `./redis`, `./testing` | `@sunx/core` | `@sunx/http` (optional) |

:::tip Runtime Baseline

All packages target the **Bun runtime** and build directly on native `Bun.serve`, `Bun.YAML`, `Bun.file`, `Bun.S3Client`, `Bun.RedisClient`, and `Bun.cron`. Production deployments should run **Bun `>= 1.4.4`** (explicitly declared in `engines` for `@sunx/schedule`, `@sunx/queue`, `@sunx/idempotency`, and `@sunx/resilience`). The TypeScript peer baseline is `^7` (`@sunx/transform` supports `>= 5.0.0`).

:::

## Module Dependency Graph

Every package layers strictly above `@sunx/core` with **zero circular dependencies**. The microkernel has no knowledge of HTTP, queues, caching, or telemetry implementations:

```text
                    [ Optional Build / Preload DevDependency ]
                                 @sunx/transform
                         (emits Symbol.for("sunx:deps"))
                                        │
                                        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                       Layer 0 · Microkernel (Zero Deps)                 │
│                                 @sunx/core                              │
│   Module / DI · Config · EventBus · Lifecycle · Scope · Logger Contract │
└────┬────────────┬────────────┬────────────┬────────────┬────────────┬───┘
     │            │            │            │            │            │
     ▼            ▼            ▼            ▼            ▼            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│               Layer 1 · Orthogonal Infra & Protocol (core only)         │
│  @sunx/http  @sunx/rpc*  @sunx/cache  @sunx/storage  @sunx/queue        │
│  @sunx/schedule  @sunx/email  @sunx/logger*  @sunx/resilience*          │
│  (* optional peer bridges to @sunx/http / @sunx/queue / @connectrpc)    │
└─────────┬───────────────────────────────────────────────┬───────────────┘
          │                                               │
          ▼                                               ▼
┌─────────────────────────────────────┐   ┌───────────────────────────────┐
│      Layer 2 · HTTP Extensions      │   │   Layer 2 · Cross-Cutting     │
│  @sunx/openapi   @sunx/idempotency  │   │      @sunx/observability      │
│    (core + http)    (core + http)   │   │ (bridges http/rpc/cache/      │
│                                     │   │  schedule/storage/queue/email │
│                                     │   │  + OTel / Prometheus)         │
└─────────────────────────────────────┘   └───────────────────────────────┘
```

## Subpath Exports Reference

Sunx enforces public API boundaries strictly through `package.json` `exports`. **Never deep-import files under `src/`**; every supported contract is exposed from the root or named subpaths listed below.

### Core & Compiler Plugin

| Import Path | Primary Exports |
|---|---|
| `@sunx/core` | `createApp`, `defineModule`, `@Module`, `@Injectable`, `createToken`, `inject`, `Config`, `loadConfig`, `loadEnvConfig`, `createLogger`, `packageLogger`, `createEventBus`, built-in tokens (`LOGGER`, `EVENT_BUS`, `MODULES`, `APPLICATION_LIFECYCLE`), and error classes |
| `@sunx/transform` | `createTransformPlugin()` for `Bun.build({ plugins: [...] })` and `Bun.plugin(...)` |
| `@sunx/transform/preload` | Preload entrypoint for `bun --preload @sunx/transform/preload` and `bunfig.toml` |

### Web, RPC & API Documentation

| Import Path | Primary Exports |
|---|---|
| `@sunx/http` | `HttpFactory`, `HttpModule`, `HttpServer`, `serve`, route decorators (`@Controller`, `@Get`, `@Post`, etc.), `@Middleware`, `@WebSocket`, built-in middleware (`cors`, `securityHeaders`, `rateLimit`, `healthCheck`), `ErrorFilter`, `HttpError` hierarchy |
| `@sunx/http/typebox` | TypeBox schema adapter (optional peer `@sinclair/typebox`; Zod, Valibot, and ArkType work natively via Standard Schema v1 without an adapter) |
| `@sunx/rpc` | `defineProcedure`, `defineRpcRouter`, `mergeRpcRouters`, `RpcServer`, `createRpcServer`, `RpcModule`, `RpcMiddleware`, `rpcMiddleware`, `createRpcClient`, `createRpcStateKey`, `JsonRpcCodec`, `RPC_CODES`, `RPC_EVENTS`, and `RpcError` hierarchy |
| `@sunx/rpc/connect` | `defineConnectService`, `ConnectServer`, `createConnectServer`, `ConnectModule`, `ConnectMiddleware`, `connectMiddleware`, `isNativeGrpcContentType`, `detectConnectProtocol` (built-in zero-dep Connect / gRPC-Web engine + optional `@connectrpc/connect` & `@bufbuild/protobuf` bridge) |
| `@sunx/rpc/testing` | `createTestRpcClient()`, `verifyRpcCodecContract()` |
| `@sunx/openapi` | `OpenApiModule`, document builder, OpenAPI decorators (`@ApiOperation`, `@ApiResponse`, `@ApiTags`, etc.), `OpenApiError` hierarchy |
| `@sunx/openapi/scalar` | Scalar interactive docs renderer (optional peer `@scalar/api-reference`) |
| `@sunx/openapi/swagger` | Swagger UI docs renderer (optional peer `swagger-ui-dist`) |
| `@sunx/openapi/testing` | `DOCS_CONTRACT_DOCUMENT`, `verifyDocsRendererContract()` |
| `@sunx/auth` | `defineAuth`, `AuthModule`, `AuthService`, `createAuthService`, `definePolicy`, `matchPermission`, `MemoryAuthStore`, `CacheAuthStore`, `hashPassword`/`verifyPassword`/`needsPasswordRehash`, `signJwt`/`verifyJwt`, ALS context, `AUTH_EVENTS`, `AuthError` hierarchy |
| `@sunx/auth/http` | `createHttpAuth`, `httpAuth`, `HttpAuthMiddleware`, `HttpAuthModule`, `@Public`/`@RequireAuth`/`@RequireRoles`/`@RequirePermissions`/`@UsePolicy`, signed cookies & WebSocket upgrade auth (optional peer `@sunx/http`) |
| `@sunx/auth/rpc` | `createRpcAuth`, `rpcAuth`, `rpcAuthMeta`, `getRpcSession`, `requireRpcSession`, `authErrorToRpc` (optional peer `@sunx/rpc`) |
| `@sunx/auth/redis` | `RedisAuthStore` (reusable Bun `RedisClient` + atomic Lua scripts) |
| `@sunx/auth/testing` | `createTestAuth()`, `verifyAuthStoreContract()`, `createFakeRedisAuthClient()` |

:::info CLI Tool

`@sunx/openapi` ships the `sunx-openapi` executable (`./src/cli.ts`) to emit static `openapi.json` / `openapi.yaml` specifications offline in CI for SDK generation and breaking-change checks.

:::

### Observability & Structured Logging

| Import Path | Primary Exports |
|---|---|
| `@sunx/logger` | `createStructuredLogger`, `LoggerModule`, `STRUCTURED_LOGGER`, `ConsoleTransport`, `FileTransport`, `StreamTransport`, `MemoryTransport`, `jsonFormat`, `prettyFormat`, ALS context helpers, W3C `traceparent` codec, `scheduleTraceWrapper`, `emailTraceHook`, `LoggerError` hierarchy |
| `@sunx/logger/http` | `httpLogging()` HTTP structured logging & trace-propagation middleware (optional peer `@sunx/http`) |
| `@sunx/logger/queue` | `queueTraceInterceptor()` and `queueLoggingObserver()` (optional peer `@sunx/queue`) |
| `@sunx/logger/testing` | `createTestLogger()`, `verifyLogTransportContract()` |
| `@sunx/observability` | Umbrella export for `Telemetry` contracts, `safeTelemetry()`, and all 7 subsystem bridge functions |
| `@sunx/observability/http` | `httpTelemetry()` HTTP metrics & server span bridge |
| `@sunx/observability/rpc` | `rpcTelemetry()` RPC unary & streaming metrics and server span bridge |
| `@sunx/observability/cache` | `cacheTelemetry()` cache hit-rate, latency, and error bridge |
| `@sunx/observability/schedule` | `scheduleTelemetry()` scheduled job metrics & span bridge |
| `@sunx/observability/storage` | `storageTelemetry()` storage operation latency, byte-size, and span bridge |
| `@sunx/observability/queue` | `queueTelemetry()` and `queueEventsTelemetry()` producer/consumer telemetry bridges |
| `@sunx/observability/email` | `emailTelemetry()` single & batch email delivery telemetry bridge |
| `@sunx/observability/otel` | `createOtelTelemetry()`, `createOtelLogContextProvider()` (duck-typed against `@opentelemetry/api`) |
| `@sunx/observability/prometheus` | `createPrometheusTelemetry()`, `PROMETHEUS_CONTENT_TYPE`, `DEFAULT_PROMETHEUS_BUCKETS` |

### Infrastructure & Reliability

| Import Path | Primary Exports |
|---|---|
| `@sunx/cache` | `CacheModule`, `Cache`, `MemoryStore`, `CacheError` hierarchy, multi-level & invalidation contracts |
| `@sunx/cache/testing` | `verifyCacheStoreContract()`, `verifyCacheNotifierContract()` |
| `@sunx/storage` | `StorageModule`, `Storage`, `StorageManager`, `MemoryStorageDriver`, `LocalStorageDriver`, `S3StorageDriver`, `StorageError` hierarchy |
| `@sunx/storage/testing` | `verifyStorageDriverContract()` |
| `@sunx/queue` | `QueueModule`, `QueueManager`, `@Processor`, `MemoryQueueDriver`, `QUEUE_EVENTS`, `QueueError` hierarchy |
| `@sunx/queue/redis` | `RedisQueueDriver` (Bun-native `Bun.RedisClient` + Streams + Lua/EVALSHA) |
| `@sunx/queue/bullmq` | `BullMQQueueDriver` (optional peer `bullmq >= 5.0.0`) |
| `@sunx/queue/rabbitmq` | `RabbitMQQueueDriver` (optional peer `amqplib >= 0.10.0`) |
| `@sunx/queue/testing` | `verifyQueueDriverContract()` |
| `@sunx/schedule` | `ScheduleModule`, `Scheduler`, `createScheduler`, `@Cron`/`@Interval`/`@Once`, `CronExpression`, `SCHEDULE_EVENTS`, `ScheduleError` hierarchy |
| `@sunx/email` | `EmailModule`, `Mailer`, `MemoryEmailTransport`, `LogEmailTransport`, `EmailError` hierarchy |
| `@sunx/email/resend` | `ResendEmailTransport` (native `fetch`, zero third-party deps) |
| `@sunx/email/webhook` | `WebhookEmailTransport` (native `fetch`, custom signatures & retries) |
| `@sunx/email/smtp` | `SmtpEmailTransport` (optional peer `nodemailer >= 6.9.0`) |
| `@sunx/email/testing` | `verifyEmailTransportContract()` |
| `@sunx/idempotency` | `IdempotencyModule`, `IdempotencyService`, `@Idempotent`, `MemoryIdempotencyStore`, `IDEMPOTENCY_EVENTS`, `IdempotencyError` hierarchy |
| `@sunx/idempotency/redis` | `RedisIdempotencyStore` (reusable Bun `RedisClient` + 4 atomic Lua scripts) |
| `@sunx/idempotency/testing` | `createFakeRedisClient()`, `verifyIdempotencyStoreContract()` |
| `@sunx/resilience` | `ResilienceModule`, `ResilienceRegistry`, `Policy` pipeline and 7 resilience strategies, `MemoryRateLimitStore`, `RESILIENCE_EVENTS`, `ResilienceError` hierarchy |
| `@sunx/resilience/http` | HTTP route resilience decorators & middleware (optional peer `@sunx/http`) |
| `@sunx/resilience/redis` | `RedisRateLimitStore` (reusable Bun `RedisClient` + atomic Lua sliding-window / token-bucket) |
| `@sunx/resilience/testing` | `verifyRateLimitStoreContract()` |

## Next Steps

- Review cross-package typed errors, event names, and log conventions: [Errors, Events & Logs](/en/reference/conventions)
- Write fast, deterministic unit and adapter contract tests: [Testing & Contract Suites](/en/reference/testing)
- Explore hot-path optimizations, benchmarks, and production tuning: [Performance & Benchmarks](/en/reference/performance)
