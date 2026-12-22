# Package Matrix & Exports

Sunx follows a **microkernel + orthogonal infrastructure packages + install-on-demand middlewares** architecture across **36 standalone packages** (22 core & infrastructure modules under `packages/*` plus 14 standalone HTTP middleware packages under `middlewares/*`). Optional ecosystem integrations (TypeBox, ConnectRPC / Protobuf, GraphQL, Drizzle, Prisma, TypeORM, Scalar, Swagger UI, BullMQ, RabbitMQ, Nodemailer) are isolated behind dedicated subpath exports and optional `peerDependencies`, so unused adapters never enter your dependency graph or bundle.

## 36-Package Matrix

| Package | Responsibility & Guide | Subpath Exports | Runtime Dependencies | Optional Peer Dependencies / CLI |
|---|---|---|---|---|
| `@sunxjs/cli` | Zero-dep scaffolding & dev CLI: `new`, `generate`, `start`, `dev`, `build`, `info` ([CLI Scaffolding](/en/guide/start/cli)) | `.` | **None (zero deps)** | CLI: `sunx` (`bunx @sunxjs/cli new <name>`) |
| `@sunxjs/core` | Module boundaries, AOT DI, multi-env config, `EventBus`, lifecycle, scopes, base `Logger` ([Core Concepts](/en/guide/core/concepts)) | `.` | **None (zero deps)** | — |
| `@sunxjs/transform` | Optional Bun build/preload plugin: static constructor & `Injected<typeof TOKEN>` analysis ([Transform](/en/guide/core/transform)) | `.`, `./preload` | `oxc-parser` (build/preload only; install as `devDependencies`) | `@types/bun >= 1.5.0`, `typescript >= 5.0.0` |
| `@sunxjs/http` | Native `Bun.serve` routing, controllers, built-in cookies & sessions, middleware pipeline, validation, SSE, WebSocket, `app.inject()` ([HTTP Overview](/en/web/overview)) | `.`, `./typebox` | `@sunxjs/core` | `@sinclair/typebox >= 0.34.0` (optional) |
| `@sunxjs/http-cors` | Standalone CORS & `OPTIONS` preflight middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-csrf` | Standalone Fetch Metadata, `Origin`/`Referer` & double-submit cookie CSRF middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-helmet` | Standalone HTTP security headers middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-rate-limit` | Standalone fixed-window rate limiter with bounded LRU memory store ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-body-limit` | Standalone request payload size limit middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-etag` | Standalone RFC 9110 SHA-256 ETag & `304` negotiation middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-health` | Standalone Kubernetes `/livez` & `/readyz` probe middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-timing` | Standalone sub-microsecond `Bun.nanoseconds()` W3C `Server-Timing` middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-static` | Standalone zero-copy `Bun.file()` static file & SPA serving middleware ([Static Files](/en/web/static-files)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-msgpack` | Standalone `application/msgpack` payload decoding & response negotiation middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-compress` | Standalone Bun 1.5 native `zstd` / `br` / `gzip` / `deflate` response compression middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-ip-filter` | Standalone nanosecond IPv4/IPv6 CIDR mask allow/deny middleware ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-webhook` | Standalone `timingSafeEqual` raw-byte webhook signature verification, key rotation & replay guard ([HTTP Middleware](/en/web/middleware-and-errors)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-proxy` | Standalone zero-buffered Bun `fetch()` streaming reverse proxy & API gateway middleware ([Reverse Proxy](/en/middlewares/proxy)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-cache` | Standalone `stale-while-revalidate` response cache with weak ETag/`304`, single-flight stampede protection & `bun:sqlite` persistence ([Response Cache](/en/middlewares/cache)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/http-basic-auth` | Standalone startup SHA-256 pre-hashed HTTP Basic Auth middleware with anti-enumeration `timingSafeEqual` ([Basic Auth](/en/middlewares/basic-auth)) | `.` | **None (zero deps)** | `@sunxjs/http` |
| `@sunxjs/rpc` | Dual-mode RPC: zero-dep end-to-end type-safe TS RPC (Unary + SSE streaming) & Connect / gRPC-Web ([RPC](/en/rpc)) | `.`, `./connect`, `./testing` | `@sunxjs/core` | `@sunxjs/http` (optional), `@connectrpc/connect >= 2.0.0` (optional), `@bufbuild/protobuf >= 2.0.0` (optional) |
| `@sunxjs/graphql` | Production GraphQL: code-first & schema-first, TC39 Stage 3 decorators, DataLoader, LRU document cache, depth/complexity limits, SSE & `graphql-ws` ([GraphQL](/en/graphql)) | `.` | `@sunxjs/core` | `graphql ^16.8.1 || ^17.0.0`, `graphql-ws` (optional), `@sunxjs/http` (optional) |
| `@sunxjs/openapi` | Full-app route auto-discovery, OpenAPI 3.1/3.2 generation, Scalar / Swagger UI renderers ([OpenAPI](/en/openapi)) | `.`, `./scalar`, `./swagger`, `./testing` | `@sunxjs/core`, `@sunxjs/http` | `@scalar/api-reference ^1.68.0` (optional), `swagger-ui-dist ^5.32.14` (optional); CLI: `sunx-openapi` |
| `@sunxjs/auth` | Multi-realm isolation, Stateful/JWT/Hybrid-JWT, dual TTL + sliding renewal, multi-device concurrency/kickout, wildcard RBAC + policies, Bun-native crypto ([Auth](/en/auth)) | `.`, `./http`, `./rpc`, `./graphql`, `./redis`, `./testing` | `@sunxjs/core` | `@sunxjs/http` (optional), `@sunxjs/rpc` (optional), `@sunxjs/graphql` (optional), `@sunxjs/cache` (optional) |
| `@sunxjs/logger` | Flat JSON / Pretty structured logging, redaction, rotating file transport, `AsyncLocalStorage` & W3C trace correlation ([Structured Logging](/en/ops/logger)) | `.`, `./http`, `./queue`, `./testing` | `@sunxjs/core` | `@sunxjs/http` (optional), `@sunxjs/queue` (optional) |
| `@sunxjs/observability` | Metrics/Tracing bridges for 11 subsystems (with auto-instrumentation), duck-typed OTel adapter, Prometheus 0.0.4 exporter ([Metrics & Tracing](/en/ops/observability)) | `.`, `./http`, `./rpc`, `./sql`, `./auth`, `./cache`, `./schedule`, `./storage`, `./queue`, `./email`, `./idempotency`, `./resilience`, `./otel`, `./prometheus` | `@sunxjs/core` | `@sunxjs/http`, `@sunxjs/rpc`, `@sunxjs/sql`, `@sunxjs/auth`, `@sunxjs/cache`, `@sunxjs/schedule`, `@sunxjs/storage`, `@sunxjs/queue`, `@sunxjs/email`, `@sunxjs/idempotency`, `@sunxjs/resilience` (optional peers; OTel adapter duck-types `@opentelemetry/api`) |
| `@sunxjs/sql` | Native `Bun.SQL`, startup verification, health checks, named connections, sanitized tracing, and shared ORM tx/error helpers ([SQL](/en/data/sql)) | `.` | `@sunxjs/core` | — |
| `@sunxjs/drizzle` | Drizzle ORM 1.0 integration, Bun native drivers, shared `@sunxjs/sql` pools & tx helpers, SQLite turn serialization, `@Transactional()` & `drizzleInMemory()` ([Drizzle](/en/data/drizzle)) | `.` | `@sunxjs/core`, `@sunxjs/sql` | `drizzle-orm` (`1.0.0-rc.6` / `^1.0.0`) |
| `@sunxjs/prisma` | Prisma 8 (contract-based) integration, lazy `@prisma/orm-postgres` / `@prisma/orm-sqlite` loading, `@Transactional()`, error classification & health checks ([Prisma](/en/data/prisma)) | `.` | `@sunxjs/core` | `@prisma/orm-postgres >= 8.0.0-rc.1` (optional), `@prisma/orm-sqlite >= 8.0.0-rc.1` (optional), `@sunxjs/sql` (optional) |
| `@sunxjs/typeorm` | TypeORM 1.x integration, TC39 Stage 3 decorators, `BunSqliteDriver`, SQLite turn serialization, `@Transactional()` ([TypeORM](/en/data/typeorm)) | `.` | `@sunxjs/core` | `typeorm` |
| `@sunxjs/cache` | Multi-level L1/L2 caching, O(1) LRU `MemoryStore`, Singleflight, generational invalidation, batch ops ([Caching](/en/data/cache)) | `.`, `./testing` | `@sunxjs/core` | — |
| `@sunxjs/storage` | Unified object/file storage: Memory, LocalFs (atomic writes & symlink guard), Bun-native S3, multi-disk manager ([Object Storage](/en/infra/storage)) | `.`, `./testing` | `@sunxjs/core` | — |
| `@sunxjs/queue` | Reliable job queues: Memory, Bun-native Redis Streams (Lua/EVALSHA), BullMQ, RabbitMQ, DLQ ([Job Queue](/en/infra/queue)) | `.`, `./redis`, `./bullmq`, `./rabbitmq`, `./testing` | `@sunxjs/core` | `bullmq >= 5.0.0` (optional), `amqplib >= 0.10.0` (optional) |
| `@sunxjs/schedule` | In-process Cron / Interval / Once scheduler, auto-discovery, cooperative timeout cancellation, `wrapExecution` ([Scheduling](/en/infra/schedule)) | `.` | `@sunxjs/core` | — |
| `@sunxjs/email` | Unified email delivery: Memory, Log, Resend, Webhook, optional SMTP, template registry, CRLF guard ([Email Delivery](/en/infra/email)) | `.`, `./resend`, `./webhook`, `./smtp`, `./testing` | `@sunxjs/core` | `nodemailer >= 6.9.0` (optional) |
| `@sunxjs/idempotency` | `@Idempotent` decorator, reusable Bun Redis client (atomic Lua + fencing tokens), payload fingerprinting, response replay ([Idempotency](/en/ops/idempotency)) | `.`, `./redis`, `./testing` | `@sunxjs/core`, `@sunxjs/http` | — |
| `@sunxjs/resilience` | Timeout, Retry (with RetryBudget), CircuitBreaker, Bulkhead, RateLimiter (Memory/Redis), Fallback, Hedge ([Resilience](/en/ops/resilience)) | `.`, `./http`, `./redis`, `./testing` | `@sunxjs/core` | `@sunxjs/http` (optional) |
| `@sunxjs/testing` | Zero-dep testing harness: `Test.createTestingModule()`, `overrideModule()`, auto-mocking, zero-port `request()`/`agent()`, ephemeral `TestServer`, event recorder & virtual clock ([Testing & Contract Suites](/en/reference/testing)) | `.` | `@sunxjs/core` | `@sunxjs/http` (optional) |

:::tip Runtime Baseline

All packages target the **Bun runtime** and build directly on native `Bun.serve`, `Bun.YAML`, `Bun.file`, `Bun.S3Client`, `Bun.RedisClient`, and `Bun.cron`. Production deployments should run **Bun `>= 1.5.0`** (explicitly declared in `engines` for all 22 `@sunxjs/*` packages).

:::

## Module Dependency Graph

Every package layers strictly above `@sunxjs/core` with **zero circular dependencies**. The microkernel has no knowledge of HTTP, queues, caching, or telemetry implementations:

```text
                    [ Optional Build / Preload DevDependency ]
                                 @sunxjs/transform
                         (emits Symbol.for("sunx:deps"))
                                        │
                                        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                       Layer 0 · Microkernel (Zero Deps)                 │
│                                 @sunxjs/core                              │
│   Module / DI · Config · EventBus · Lifecycle · Scope · Logger Contract │
└────┬────────────┬────────────┬────────────┬────────────┬────────────┬───┘
     │            │            │            │            │            │
     ▼            ▼            ▼            ▼            ▼            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│               Layer 1 · Orthogonal Infra & Protocol (core only)         │
│  @sunxjs/http  @sunxjs/rpc*  @sunxjs/cache  @sunxjs/storage  @sunxjs/queue        │
│  @sunxjs/schedule  @sunxjs/email  @sunxjs/logger*  @sunxjs/resilience*          │
│  (* optional peer bridges to @sunxjs/http / @sunxjs/queue / @connectrpc)    │
└─────────┬───────────────────────────────────────────────┬───────────────┘
          │                                               │
          ▼                                               ▼
┌─────────────────────────────────────┐   ┌───────────────────────────────┐
│      Layer 2 · HTTP Extensions      │   │   Layer 2 · Cross-Cutting     │
│  @sunxjs/openapi   @sunxjs/idempotency  │   │      @sunxjs/observability      │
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
| `@sunxjs/core` | `createApp`, `defineModule`, `@Module`, `@Injectable`, `createToken`, `inject`, `Config`, `loadConfig`, `loadEnvConfig`, `createLogger`, `packageLogger`, `createEventBus`, built-in tokens (`LOGGER`, `EVENT_BUS`, `MODULES`, `APPLICATION_LIFECYCLE`), and error classes |
| `@sunxjs/transform` | `createTransformPlugin()` for `Bun.build({ plugins: [...] })` and `Bun.plugin(...)` |
| `@sunxjs/transform/preload` | Preload entrypoint for `bun --preload @sunxjs/transform/preload` and `bunfig.toml` |

### Web, RPC & API Documentation

| Import Path | Primary Exports |
|---|---|
| `@sunxjs/http` | `HttpFactory`, `HttpModule`, `HttpServer`, route decorators (`@Controller`, `@Get`, `@Post`, etc.), `@Middleware`, `@WebSocket`, `CookieJar`, `HttpSession`, `MemorySessionStore`, `getSession`, `ErrorFilter`, `HttpError` hierarchy |
| `@sunxjs/http/typebox` | TypeBox schema adapter (optional peer `@sinclair/typebox`; Zod, Valibot, and ArkType work natively via Standard Schema v1 without an adapter) |
| `@sunxjs/http-cors` / `-csrf` / `-helmet` / `-rate-limit` / `-body-limit` / `-etag` / `-cache` / `-basic-auth` / `-health` / `-timing` / `-static` / `-msgpack` / `-compress` / `-ip-filter` / `-webhook` / `-proxy` | 16 standalone zero-dependency HTTP middleware packages: `cors()`, `csrf()`, `helmet()`, `rateLimit()`, `bodyLimit()`, `etag()`, `cache()`, `basicAuth()`, `health()`, `timing()`, `serveStatic()`, `msgpack()`, `compress()`, `ipFilter()`, `webhook()`, `proxy()` |
| `@sunxjs/rpc` | `defineProcedure`, `defineRpcRouter`, `mergeRpcRouters`, `RpcServer`, `createRpcServer`, `RpcModule`, `RpcMiddleware`, `rpcMiddleware`, `createRpcClient`, `createRpcStateKey`, `JsonRpcCodec`, `RPC_CODES`, `RPC_EVENTS`, and `RpcError` hierarchy |
| `@sunxjs/rpc/connect` | `defineConnectService`, `ConnectServer`, `createConnectServer`, `ConnectModule`, `ConnectMiddleware`, `connectMiddleware`, `isNativeGrpcContentType`, `detectConnectProtocol` (built-in zero-dep Connect / gRPC-Web engine + optional `@connectrpc/connect` & `@bufbuild/protobuf` bridge) |
| `@sunxjs/rpc/testing` | `createTestRpcClient()`, `verifyRpcCodecContract()` |
| `@sunxjs/graphql` | `GraphQLModule`, `GraphQLServer`, `GraphQLSchemaHost`, `GraphQLMiddleware`, `@ObjectType`/`@InputType`/`@InterfaceType`/`@Field`/`@Resolver`/`@Query`/`@Mutation`/`@Subscription`/`@ResolveField`/`@Args`, `PartialType`/`PickType`/`OmitType`/`IntersectionType`, `PubSub`, `defineLoader`, `Loader`, `depthLimit`, `complexityLimit`, `DocumentCache`, `createGraphQLWsHandler`, `GRAPHQL_EVENTS` |
| `@sunxjs/openapi` | `OpenApiModule`, document builder, OpenAPI decorators (`@ApiOperation`, `@ApiResponse`, `@ApiTags`, etc.), `OpenApiError` hierarchy |
| `@sunxjs/openapi/scalar` | Scalar interactive docs renderer (optional peer `@scalar/api-reference`) |
| `@sunxjs/openapi/swagger` | Swagger UI docs renderer (optional peer `swagger-ui-dist`) |
| `@sunxjs/openapi/testing` | `DOCS_CONTRACT_DOCUMENT`, `verifyDocsRendererContract()` |
| `@sunxjs/auth` | `defineAuth`, `AuthModule`, `AuthService`, `createAuthService`, `definePolicy`, `matchPermission`, `MemoryAuthStore`, `CacheAuthStore`, `hashPassword`/`verifyPassword`/`needsPasswordRehash`, `signJwt`/`verifyJwt`, ALS context, `AUTH_EVENTS`, `AuthError` hierarchy |
| `@sunxjs/auth/http` | `createHttpAuth`, `httpAuth`, `HttpAuthMiddleware`, `HttpAuthModule`, `@Public`/`@RequireAuth`/`@RequireRoles`/`@RequirePermissions`/`@UsePolicy`, signed cookies & WebSocket upgrade auth (optional peer `@sunxjs/http`) |
| `@sunxjs/auth/rpc` | `createRpcAuth`, `rpcAuth`, `rpcAuthMeta`, `getRpcSession`, `requireRpcSession`, `authErrorToRpc` (optional peer `@sunxjs/rpc`) |
| `@sunxjs/auth/graphql` | `createGraphQLAuth`, `authErrorToGraphQL`, `getGraphQLSession`, `requireGraphQLSession` (optional peer `@sunxjs/graphql`) |
| `@sunxjs/auth/redis` | `RedisAuthStore` (reusable Bun `RedisClient` + atomic Lua scripts) |
| `@sunxjs/auth/testing` | `createTestAuth()`, `verifyAuthStoreContract()`, `createFakeRedisAuthClient()` |

:::info CLI Tool

`@sunxjs/openapi` ships the `sunx-openapi` executable (`./src/cli.ts`) to emit static `openapi.json` / `openapi.yaml` specifications offline in CI for SDK generation and breaking-change checks.

:::

### Observability & Structured Logging

| Import Path | Primary Exports |
|---|---|
| `@sunxjs/logger` | `createStructuredLogger`, `LoggerModule`, `STRUCTURED_LOGGER`, `ConsoleTransport`, `FileTransport`, `StreamTransport`, `MemoryTransport`, `jsonFormat`, `prettyFormat`, ALS context helpers, W3C `traceparent` codec, `scheduleTraceWrapper`, `emailTraceHook`, `LoggerError` hierarchy |
| `@sunxjs/logger/http` | `httpLogging()` HTTP structured logging & trace-propagation middleware (optional peer `@sunxjs/http`) |
| `@sunxjs/logger/queue` | `queueTraceInterceptor()` and `queueLoggingObserver()` (optional peer `@sunxjs/queue`) |
| `@sunxjs/logger/testing` | `createTestLogger()`, `verifyLogTransportContract()` |
| `@sunxjs/observability` | Umbrella export for `Telemetry` contracts, `safeTelemetry()`, `ObservabilityModule` (defaults `global: true`, `autoInstrument: true`), and all 11 subsystem bridges |
| `@sunxjs/observability/http` | `httpTelemetry()` HTTP metrics & server span bridge |
| `@sunxjs/observability/rpc` | `rpcTelemetry()` RPC unary & streaming metrics and server span bridge |
| `@sunxjs/observability/sql` | `sqlTelemetry()` low-cardinality SQL metrics and sanitized `db.statement` span bridge |
| `@sunxjs/observability/auth` | `authTelemetry()` auth/authorization event metrics & span bridge |
| `@sunxjs/observability/cache` | `cacheTelemetry()` cache hit-rate, latency, and error bridge |
| `@sunxjs/observability/schedule` | `scheduleTelemetry()` scheduled job metrics & span bridge |
| `@sunxjs/observability/storage` | `storageTelemetry()` storage operation latency, byte-size, and span bridge |
| `@sunxjs/observability/queue` | `queueTelemetry()` and `queueEventsTelemetry()` producer/consumer telemetry bridges |
| `@sunxjs/observability/email` | `emailTelemetry()` single & batch email delivery telemetry bridge |
| `@sunxjs/observability/idempotency` | `idempotencyTelemetry()` idempotency hit/replay/conflict metrics & span bridge |
| `@sunxjs/observability/resilience` | `resilienceTelemetry()` circuit-breaker, retry, rate-limit, and bulkhead metrics bridge |
| `@sunxjs/observability/otel` | `createOtelTelemetry()`, `createOtelLogContextProvider()` (duck-typed against `@opentelemetry/api`) |
| `@sunxjs/observability/prometheus` | `createPrometheusTelemetry()`, `PROMETHEUS_CONTENT_TYPE`, `DEFAULT_PROMETHEUS_BUCKETS` |

### Infrastructure & Reliability

| Import Path | Primary Exports |
|---|---|
| `@sunxjs/cache` | `CacheModule`, `Cache`, `MemoryStore`, `CacheError` hierarchy, multi-level & invalidation contracts |
| `@sunxjs/drizzle` | `DrizzleModule`, `@InjectDrizzle`, `@InjectTransactionHost`, `@Transactional`, `DrizzleTransactionHost`, `bunSqlOf`, `classifySqlError`, `drizzleCheck`, `drizzleInMemory`, `DRIZZLE_EVENTS` |
| `@sunxjs/prisma` | `PrismaModule`, `@InjectPrisma`, `@InjectTransactionHost`, `@Transactional`, `PrismaTransactionHost`, `classifyPrismaError`, `prismaErrors`, `prismaCheck`, `PRISMA_EVENTS` |
| `@sunxjs/cache/testing` | `verifyCacheStoreContract()`, `verifyCacheNotifierContract()` |
| `@sunxjs/storage` | `StorageModule`, `Storage`, `StorageManager`, `MemoryStorageDriver`, `LocalStorageDriver`, `S3StorageDriver`, `StorageError` hierarchy |
| `@sunxjs/storage/testing` | `verifyStorageDriverContract()` |
| `@sunxjs/queue` | `QueueModule`, `QueueManager`, `@Processor`, `MemoryQueueDriver`, `QUEUE_EVENTS`, `QueueError` hierarchy |
| `@sunxjs/queue/redis` | `RedisQueueDriver` (Bun-native `Bun.RedisClient` + Streams + Lua/EVALSHA) |
| `@sunxjs/queue/bullmq` | `BullMQQueueDriver` (optional peer `bullmq >= 5.0.0`) |
| `@sunxjs/queue/rabbitmq` | `RabbitMQQueueDriver` (optional peer `amqplib >= 0.10.0`) |
| `@sunxjs/queue/testing` | `verifyQueueDriverContract()` |
| `@sunxjs/schedule` | `ScheduleModule`, `Scheduler`, `createScheduler`, `@Cron`/`@Interval`/`@Once`, `CronExpression`, `SCHEDULE_EVENTS`, `ScheduleError` hierarchy |
| `@sunxjs/email` | `EmailModule`, `Mailer`, `MemoryEmailTransport`, `LogEmailTransport`, `EmailError` hierarchy |
| `@sunxjs/email/resend` | `ResendEmailTransport` (native `fetch`, zero third-party deps) |
| `@sunxjs/email/webhook` | `WebhookEmailTransport` (native `fetch`, custom signatures & retries) |
| `@sunxjs/email/smtp` | `SmtpEmailTransport` (optional peer `nodemailer >= 6.9.0`) |
| `@sunxjs/email/testing` | `verifyEmailTransportContract()` |
| `@sunxjs/idempotency` | `IdempotencyModule`, `IdempotencyService`, `@Idempotent`, `MemoryIdempotencyStore`, `IDEMPOTENCY_EVENTS`, `IdempotencyError` hierarchy |
| `@sunxjs/idempotency/redis` | `RedisIdempotencyStore` (reusable Bun `RedisClient` + 4 atomic Lua scripts) |
| `@sunxjs/idempotency/testing` | `createFakeRedisClient()`, `verifyIdempotencyStoreContract()` |
| `@sunxjs/resilience` | `ResilienceModule`, `ResilienceRegistry`, `Policy` pipeline and 7 resilience strategies, `MemoryRateLimitStore`, `RESILIENCE_EVENTS`, `ResilienceError` hierarchy |
| `@sunxjs/resilience/http` | HTTP route resilience decorators & middleware (optional peer `@sunxjs/http`) |
| `@sunxjs/resilience/redis` | `RedisRateLimitStore` (reusable Bun `RedisClient` + atomic Lua sliding-window / token-bucket) |
| `@sunxjs/resilience/testing` | `verifyRateLimitStoreContract()` |

### Testing Utilities

| Import Path | Primary Exports |
|---|---|
| `@sunxjs/testing` | `Test`, `TestingModuleBuilder`, `createTestingModule`, `createTestApp`, `request`, `createTestAgent`, `TestRequest`, `createTestServer`, `createEventRecorder`, `TEST_CLOCK`, `createTestClock`, `createSpy`, `createAutoMock`, `createAutoMocker`, `TestingError` / `TestingConfigurationError` / `TestingAssertionError` |

## Next Steps

- Review cross-package typed errors, event names, and log conventions: [Errors, Events & Logs](/en/reference/conventions)
- Write fast, deterministic unit and adapter contract tests: [Testing & Contract Suites](/en/reference/testing)
- Explore hot-path optimizations, benchmarks, and production tuning: [Performance & Benchmarks](/en/reference/performance)
