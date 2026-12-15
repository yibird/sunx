# Infrastructure Conventions

Sunx splits core backend infrastructure into five orthogonal packages with **zero third-party runtime dependencies in their core entrypoints**: `@sunxjs/cache`, `@sunxjs/storage`, `@sunxjs/queue`, `@sunxjs/schedule`, and `@sunxjs/email`. All five share one unified design language across module wiring, resource ownership, side-channel observability, structured logging, graceful shutdown, and adapter contract testing — so learning one immediately teaches you the rest.

## Quick Decision Matrix

| Use Case | Package | Third-Party Runtime Deps | Base Error Class | Built-in / Official Adapters | Contract Suite |
|---|---|---|---|---|---|
| Hot-key caching, thundering-herd coalescing, multi-node L1/L2 eventual consistency | [`@sunxjs/cache`](/en/infra/cache) | None | `CacheError` | `MemoryStore`; pluggable `CacheStore` / `CacheNotifier` | `@sunxjs/cache/testing` |
| Avatars, report exports, streaming uploads, presigned URLs | [`@sunxjs/storage`](/en/infra/storage) | None (native `Bun.file` / `Bun.S3Client`) | `StorageError` | `MemoryStorageDriver`, `LocalStorageDriver`, `S3StorageDriver` | `@sunxjs/storage/testing` |
| Async load leveling, retries with backoff, delayed jobs, DLQ replay | [`@sunxjs/queue`](/en/infra/queue) | Core none; optional peers `bullmq` / `amqplib` | `QueueError` | `MemoryQueueDriver`, `/redis` (native `Bun.RedisClient`), `/bullmq`, `/rabbitmq` | `@sunxjs/queue/testing` |
| In-process Cron, fixed interval, and one-shot delayed triggers | [`@sunxjs/schedule`](/en/infra/schedule) | None (native `Bun.cron`) | `ScheduleError` | In-process engine (pair with `@sunxjs/queue` for durable execution) | — (no pluggable driver) |
| Transactional emails, typed templates, attachments, staging safety redirect | [`@sunxjs/email`](/en/infra/email) | Core none; optional peer `nodemailer` | `EmailError` | `MemoryEmailTransport`, `LogEmailTransport`, `/resend`, `/webhook`, `/smtp` | `@sunxjs/email/testing` |

:::tip Clear Responsibility Boundaries

- Use `@sunxjs/schedule` for **when to trigger**, and hand off to `@sunxjs/queue` whenever you need **durable execution, retries, or cluster-wide single execution**.
- Use `@sunxjs/email` for **synchronous or retryable single/batch delivery**, and run it inside a `@sunxjs/queue` worker when you need **async load leveling, persistent buffering, and DLQ replay**.

:::

## 1. Module Registration & Standalone Factories

Every infrastructure package exposes both a **DI dynamic module** and a **container-free standalone factory** backed by the exact same runtime implementation:

| Package | DI Sync / Async Module | Exported DI Tokens | Standalone Factory |
|---|---|---|---|
| `@sunxjs/cache` | `CacheModule.forRoot()` / `forRootAsync()` | `Cache` | `await createCache(options)` |
| `@sunxjs/storage` | `StorageModule.forRoot()` / `forRootAsync()` | `Storage`, `StorageManager` | `createStorage(options)` / `createStorageManager(options)` |
| `@sunxjs/queue` | `QueueModule.forRoot()` / `forRootAsync()` | `QueueManager` | `createQueueManager(options)` |
| `@sunxjs/schedule` | `ScheduleModule.forRoot()` / `forRootAsync()` | `Scheduler` | `createScheduler(options)` |
| `@sunxjs/email` | `EmailModule.forRoot()` / `forRootAsync()` | `Mailer` | `createMailer(options)` |

### Explicit Module Visibility & Eager Async Validation

Sunx deliberately avoids hidden global modules. Call `forRoot()` or `forRootAsync()` once per application, then import that **same returned `DynamicModule` reference** into both the root module and any feature module that injects the service (see [Modules & Dependency Injection](/en/guide/core/modules-and-di)):

```ts
import { createApp, defineModule } from "@sunxjs/core";
import { Cache, CacheModule } from "@sunxjs/cache";
import { EmailModule, Mailer } from "@sunxjs/email";
import { ResendEmailTransport } from "@sunxjs/email/resend";
import { AppConfig } from "./config.ts";

const cacheModule = CacheModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    namespace: config.values.cache.namespace,
    defaultTtl: config.values.cache.defaultTtl,
  }),
});

const emailModule = EmailModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    from: config.values.mail.from,
    transport: new ResendEmailTransport({
      apiKey: config.values.mail.resendApiKey,
    }),
  }),
});

// Feature modules explicitly import the shared DynamicModule references they need
const usersModule = defineModule({
  name: "Users",
  imports: [cacheModule, emailModule],
  providers: [UserService],
});

const app = createApp(
  defineModule({
    name: "Root",
    imports: [cacheModule, emailModule, usersModule],
  }),
);
```

Every `forRootAsync()` validates its outer shape (`useFactory`, `imports`, `inject`) **immediately at call time** and validates the resolved config object right after factory resolution (Fail-Closed), so misconfigurations fail fast at boot instead of during live traffic.

## 2. Strict Resource Ownership (`owns*` Convention)

Production services frequently share a single connection pool across multiple modules — for instance, sharing one `Bun.RedisClient` across queues and caches, or one `Bun.S3Client` across storage disks. To prevent one module's shutdown from unexpectedly tearing down a shared client, Sunx enforces one universal ownership rule:

- **Auto-created defaults**: Always **owned** by the module and closed idempotently on `close()` / `stop()` / `dispose()`.
- **Externally injected instances**: **Never closed** by default; transfer close responsibility explicitly via `owns*: true` only when that instance is dedicated to the module.

| Package | Ownership Flags | Default Behavior |
|---|---|---|
| `@sunxjs/cache` | `local.ownsStore`, `remote.ownsStore`, `consistency.ownsNotifier` | Auto-created default `MemoryStore` is owned; custom stores/notifiers default to `false` |
| `@sunxjs/storage` | `StorageOptions.ownsDriver`; `S3StorageDriver.ownsClient` (readonly) | Auto-created default `MemoryStorageDriver` is owned; external `driver` defaults to `false`; injected `S3Client` is never closed; `StorageManager` closes only disks it created from `StorageOptions`, not pre-built `Storage` instances |
| `@sunxjs/queue` | `QueueModuleOptions.ownsDriver` (alias `closeDriver`) | Auto-created `MemoryQueueDriver` is owned; external `driver` defaults to `false`; `RedisQueueDriver` never closes injected `client`; `RabbitMQQueueDriver` never closes injected `connection` / `channel` |
| `@sunxjs/email` | `MailerOptions.ownsTransport`; `SmtpEmailTransportOptions.ownsTransporter` | Auto-created `MemoryEmailTransport` is owned; external `transport` defaults to `false`; `SmtpEmailTransport` closes only transporters it created, not injected `transporter` instances |

```ts
import { createMailer } from "@sunxjs/email";
import { SmtpEmailTransport } from "@sunxjs/email/smtp";

// Dedicated SMTP pool owned by this Mailer — closed automatically on scope exit
await using mailer = createMailer({
  from: "no-reply@example.com",
  transport: new SmtpEmailTransport({
    host: "smtp.example.com",
    port: 587,
    pool: true,
    auth: { user: "apikey", pass: process.env.SMTP_PASS! },
  }),
  ownsTransport: true,
});
```

## 3. Multi-Observer Side-Channel Isolation (`observers[]`)

Production deployments often feed Prometheus metrics, OpenTelemetry spans, and audit sinks simultaneously. Sunx treats all instrumentation as strictly isolated side channels:

- **Composable fan-out**: `@sunxjs/cache`, `@sunxjs/storage`, and `@sunxjs/email` accept both single `observer` and array `observers` (merged in order); `@sunxjs/queue` accepts `observers: QueueObserver[]` and emits `QUEUE_EVENTS` on `EVENT_BUS`; `@sunxjs/schedule` emits `SCHEDULE_EVENTS` on `EVENT_BUS`.
- **Full fault isolation**: Both synchronous throws and asynchronous Promise rejections from any observer or event listener are caught independently so they never break sibling observers or alter business results.
- **Low-cardinality & privacy-safe**: Observations are frozen records that **never** include raw cache keys, object keys, `jobId`, recipient email addresses, or message bodies — preventing metric cardinality explosions and PII leakage.

Wire up metrics in one line with [`@sunxjs/observability`](/en/ops/observability):

```ts
import { CacheModule } from "@sunxjs/cache";
import { EmailModule } from "@sunxjs/email";
import { QueueModule } from "@sunxjs/queue";
import { StorageModule } from "@sunxjs/storage";
import {
  cacheTelemetry,
  emailTelemetry,
  queueTelemetry,
  storageTelemetry,
} from "@sunxjs/observability";

CacheModule.forRoot({ observers: [cacheTelemetry(telemetry, { namespace: "catalog" })] });
StorageModule.forRoot({ observers: [storageTelemetry(telemetry, { disk: "uploads" })] });
QueueModule.forRoot({ observers: [queueTelemetry(telemetry, { driver: "redis" })] });
EmailModule.forRoot({ observers: [emailTelemetry(telemetry, { transport: "resend" })] });
```

## 4. Structured Logging (`packageLogger`)

Every infrastructure package wraps the Core `LOGGER` exactly once via `packageLogger(logger, "<package>")` from `@sunxjs/core`:

- Automatically attaches a stable `package` field (`"cache"`, `"storage"`, `"queue"`, `"schedule"`, `"email"`).
- Every log record carries a stable dot-separated `event` field (such as `cache.l1BackfillFailed`, `storage.putFailed`, `queue.job.retrying`, `schedule.skipped`, `email.sent`) so alerts and log queries match on machine-readable fields rather than prose strings.
- Failures inside a custom `Logger` (`child()` or log methods) are fully isolated and never affect runtime behavior.
- Pair with [`@sunxjs/logger`](/en/ops/logger) propagators (`queueTraceInterceptor()`, `scheduleTraceWrapper()`, `emailTraceHook()`) to carry W3C `traceparent` and `X-Request-Id` end-to-end across HTTP, Queue, Schedule, and Email.

## 5. Lifecycle, `[Symbol.asyncDispose]()`, & Graceful Shutdown

All infrastructure facades (`Cache`, `Storage`, `StorageManager`, `QueueManager`, `Scheduler`, `Mailer`) implement a consistent lifecycle contract:

- **Core lifecycle hooks**:
  - Active runners (`QueueManager`, `Scheduler`) discover and validate decorated providers in `onApplicationBootstrap()`, start workers/timers in `onApplicationReady()` (after all business hooks succeed), drain gracefully in `onApplicationShutdown()`, and guarantee fallback cleanup in `onModuleDestroy()`.
  - Passive clients (`Cache`, `Storage`, `StorageManager`, `Mailer`) close owned resources idempotently in `onApplicationShutdown()` and `onModuleDestroy()`, ensuring zero leaks even if `app.init()` or `app.start()` rolls back midway.
- **Standard TC39 `AsyncDisposable`**: Every facade implements `dispose()` and `[Symbol.asyncDispose]()`, enabling ergonomic `await using` blocks in scripts and tests:

```ts
import { createCache } from "@sunxjs/cache";
import { createStorage } from "@sunxjs/storage";
import { createQueueManager } from "@sunxjs/queue";
import { createScheduler } from "@sunxjs/schedule";
import { createMailer } from "@sunxjs/email";

await using cache = await createCache({ namespace: "cli" });
await using storage = createStorage();
await using queues = createQueueManager();
await using scheduler = createScheduler();
await using mailer = createMailer({ from: "bot@example.com" });
// All resources drain and close cleanly in reverse order on scope exit
```

- **Non-blocking timers**: Background sweepers, retry backoff sleeps, shutdown wait timers, and default system clock timers call `.unref?.()` so they never hang process exit (only `ScheduleModuleOptions.keepAlive: true` intentionally keeps an active scheduler alive).

## 6. Adapter Contract Test Suites (`/testing`)

When writing a custom store, storage driver, queue backend, or email transport, validate compliance with the framework-agnostic `/testing` contract suites. Simply `await` them inside `bun:test`, Vitest, or any script — failures throw an `Error` naming the exact failing contract case:

| Subpath | Exported Verifiers | Verified Semantics |
|---|---|---|
| `@sunxjs/cache/testing` | `verifyCacheStoreContract()`, `verifyCacheNotifierContract()` | Read/write/delete, TTL expiry, Glob deletion, optional `keys()` / `close()`, Pub/Sub delivery, and reconnect callbacks |
| `@sunxjs/storage/testing` | `verifyStorageDriverContract()` | Put/get (bytes, text, JSON, stream, Range), empty objects, overwrites, paginated `list()`, optional `copy`/`deleteMany`/`presign`/`close` |
| `@sunxjs/queue/testing` | `verifyQueueDriverContract()` | Enqueue/consume/ack/nack, retries, concurrency, pause/resume, plus capability-driven checks for delay, priority, deduplication, lookup, DLQ, and stats |
| `@sunxjs/email/testing` | `verifyEmailTransportContract()` | Single/multi-recipient sends, headers/tags/idempotencyKey, binary & inline `cid` attachments, optional `sendBatch`/`verify`/idempotent `close` |

See [Error, Event & Log Conventions](/en/reference/conventions) and [Testing & Contract Verification](/en/reference/testing) for cross-package guarantees.

## Next Steps

- [Multi-Level Cache (`@sunxjs/cache`)](/en/infra/cache) — L1/L2 architecture, Singleflight coalescing, and Redis production adapter.
- [Object Storage (`@sunxjs/storage`)](/en/infra/storage) — Multi-disk management, local symlink protection, and native `Bun.S3Client` streaming uploads.
- [Job Queue (`@sunxjs/queue`)](/en/infra/queue) — Four-driver comparison, honest capability matrix, DLQ replay, and trace propagation.
- [Task Scheduling (`@sunxjs/schedule`)](/en/infra/schedule) — Declarative & dynamic scheduling, overlap policies, and cooperative cancellation.
- [Email Delivery (`@sunxjs/email`)](/en/infra/email) — Five transports, header-injection defense, `overrideTo` safety, and async queue delivery.
