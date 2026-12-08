# Error Codes, Events & Logs

All 14 Sunx packages adhere to a minimal, shared observability contract spanning error codes, domain event names, and structured log fields. This lets application code, alerting pipelines, and third-party adapters **program against stable machine-readable fields** rather than scraping English error messages — while keeping every package decoupled from `@sunx/core`.

## 1. Error Code Contract

### Core Rules

1. **Readonly `code: string`**: Every framework error class exposes a readonly `code: string`. `name` preserves the exact class name; `message` is strictly for human diagnostics and may be improved over time.
2. **Never renamed, never reused**: Once published, an error code is permanently locked. New error semantics receive a new number; retired codes are reserved forever and never reassigned.
3. **Never match on `message`**: Application code and error filters must branch on `instanceof` or `error.code`.
4. **Root cause & aggregation**: Underlying failures are attached via standard `{ cause }` on `error.cause`; multi-failure teardown or batch operations surface standard `AggregateError`.
5. **Custom domain errors**: Application errors are not restricted to framework ranges (use your own namespace prefix such as `ORD_1001`). `HttpError` also lets business code override its default `SXH5000` via `options.code`.

### Error Code Range Registry

Each of the 12 error-bearing packages owns a dedicated, non-overlapping 1,000-code block (`@sunx/transform` and `@sunx/observability` do not allocate separate error ranges):

| Package | Prefix | Reserved Range | Exported Constant | Base Error Class |
|---|---|---|---|---|
| `@sunx/logger` | `SXL` | `SXL1000`–`SXL1999` | `LOGGER_ERROR_CODES` | `LoggerError` |
| `@sunx/core` | `SWC` | `SWC2001`–`SWC2999` | `ERROR_CODES` | `AppError` |
| `@sunx/cache` | `SXC` | `SXC3000`–`SXC3999` | `CACHE_ERROR_CODES` | `CacheError` |
| `@sunx/schedule` | `SXS` | `SXS4000`–`SXS4999` | `SCHEDULE_ERROR_CODES` | `ScheduleError` |
| `@sunx/http` | `SXH` | `SXH5000`–`SXH5999` | `HTTP_ERROR_CODES` | `HttpError` / `HttpDefinitionError` |
| `@sunx/openapi` | `SXO` | `SXO6000`–`SXO6999` | `OPENAPI_ERROR_CODES` | `OpenApiError` |
| `@sunx/storage` | `SXT` | `SXT7000`–`SXT7999` | `STORAGE_ERROR_CODES` | `StorageError` |
| `@sunx/queue` | `SXQ` | `SXQ8000`–`SXQ8999` | `QUEUE_ERROR_CODES` | `QueueError` |
| `@sunx/email` | `SXE` | `SXE9000`–`SXE9999` | `EMAIL_ERROR_CODES` | `EmailError` |
| `@sunx/idempotency` | `SXI` | `SXI10000`–`SXI10999` | `IDEMPOTENCY_ERROR_CODES` | `IdempotencyError` |
| `@sunx/resilience` | `SXR` | `SXR11000`–`SXR11999` | `RESILIENCE_ERROR_CODES` | `ResilienceError` |
| `@sunx/rpc` | `SXP` | `SXP12000`–`SXP12999` | `RPC_ERROR_CODES` | `RpcError` |

### Allocated Codes by Package

#### `@sunx/logger` (`LOGGER_ERROR_CODES`)

| Code | Constant Key | Meaning |
|---|---|---|
| `SXL1000` | `Configuration` | Invalid log level, file path, rotation, or redaction option |
| `SXL1001` | `Transport` | Transport write, flush, rotation, or close failure |
| `SXL1002` | `Closed` | Restricted operation invoked on a closed transport |

#### `@sunx/core` (`ERROR_CODES`)

| Code | Constant Key | Meaning |
|---|---|---|
| `SWC2001` | `ProviderNotFound` | Provider not visible in the current module scope |
| `SWC2002` | `ProviderRegistration` | Invalid or duplicate provider definition |
| `SWC2003` | `ModuleDefinition` | Invalid module definition or export declaration |
| `SWC2004` | `ModuleCircularDependency` | Circular dependency in module `imports` |
| `SWC2005` | `CircularDependency` | Circular dependency in the provider graph |
| `SWC2006` | `DependencyMetadata` | Missing, incompatible, or `unresolved` transform metadata |
| `SWC2007` | `ProviderNotExported` | Provider exists in an imported module but is not exported |
| `SWC2008` | `ApplicationState` | Illegal application state transition |
| `SWC2009` | `Lifecycle` | Lifecycle hook or `onReady` callback failed |
| `SWC2010` | `ApplicationStartup` | Unclassified wrapper failure during `init()` / `start()` |
| `SWC2011` | `ProviderCreation` | Provider constructor or factory threw an error |
| `SWC2012` | `ScopeViolation` | Captive scope (Singleton depending on Scoped) or missing scope |
| `SWC2014` | `ShutdownTimeout` | `closeTimeout` exceeded; reports the unfinished teardown phase |
| `SWC2015` | `ProviderNotReady` | Synchronous `get()` encountered an unready or async provider |
| `SWC2016` | `InjectionContext` | `inject()` called outside synchronous class construction |
| `SWC2017` | `Config` | Config directory, file loading, format, env, or schema error |

#### `@sunx/cache` (`CACHE_ERROR_CODES`)

| Code | Constant Key | Meaning |
|---|---|---|
| `SXC3000` | `Cache` | General cache runtime error (closed instance, Singleflight re-entrancy deadlock) |
| `SXC3001` | `Configuration` | Invalid option, missing store capability, or writing top-level `undefined` |
| `SXC3002` | `Key` | Invalid logical key, glob pattern, or `namespace` format/length |
| `SXC3003` | `Store` | Underlying L1/L2 store operation failed |
| `SXC3004` | `Serialization` | Serialization or deserialization error |
| `SXC3005` | `Notifier` | Cross-instance `CacheNotifier` subscribe, publish, or reconnect failure |

#### `@sunx/schedule` (`SCHEDULE_ERROR_CODES`)

| Code | Constant Key | Meaning |
|---|---|---|
| `SXS4000` | `Schedule` | General scheduler error |
| `SXS4001` | `Configuration` | Invalid scheduler module or operation option |
| `SXS4002` | `Definition` | Invalid cron expression, timezone, or decorated handler method |
| `SXS4003` | `Duplicate` | Duplicate schedule ID registered |
| `SXS4004` | `Limit` | Registered schedules reached `maxSchedules` limit |
| `SXS4005` | `NotFound` | Schedule ID not found |
| `SXS4006` | `Finished` | Illegal operation on a completed/failed one-shot schedule |
| `SXS4007` | `Stopped` | Restricted operation on a stopped scheduler |
| `SXS4008` | `Timeout` | Schedule execution exceeded configured `timeout` |

#### `@sunx/http` (`HTTP_ERROR_CODES`) & `@sunx/openapi` (`OPENAPI_ERROR_CODES`)

| Code | Constant | Key | Meaning |
|---|---|---|---|
| `SXH5000` | `HTTP_ERROR_CODES` | `Http` | Expected HTTP error (`HttpError`; overridable by domain code) |
| `SXH5001` | `HTTP_ERROR_CODES` | `Validation` | Route `params` / `query` / `headers` / `body` validation error |
| `SXH5002` | `HTTP_ERROR_CODES` | `Definition` | Invalid controller, route, middleware, cookie prefix, or wiring |
| `SXH5003` | `HTTP_ERROR_CODES` | `ShutdownTimeout` | HTTP drain timed out waiting for in-flight requests/connections |
| `SXO6000` | `OPENAPI_ERROR_CODES` | `OpenApi` | General OpenAPI error |
| `SXO6001` | `OPENAPI_ERROR_CODES` | `Definition` | Invalid OpenAPI configuration, route metadata, or schema conversion |

#### `@sunx/storage` (`STORAGE_ERROR_CODES`) & `@sunx/queue` (`QUEUE_ERROR_CODES`)

| Code | Constant | Keys | Meaning |
|---|---|---|---|
| `SXT7000`–`SXT7007` | `STORAGE_ERROR_CODES` | `Storage` (`7000`), `Configuration` (`7001`), `Key` (`7002`), `NotFound` (`7003`), `Driver` (`7004`), `Capability` (`7005`), `SizeLimit` (`7006`), `Closed` (`7007`) | General storage, configuration, invalid key/traversal, missing object, driver I/O, unsupported capability, size limit, and closed errors |
| `SXQ8000`–`SXQ8009` | `QUEUE_ERROR_CODES` | `Queue` (`8000`), `Configuration` (`8001`), `Definition` (`8002`), `Driver` (`8003`), `Serialization` (`8004`), `Capability` (`8005`), `Timeout` (`8006`), `NotFound` (`8007`), `Stopped` (`8008`), `DuplicateProcessor` (`8009`) | General queue, configuration, definition, driver, serialization, capability, timeout, missing job, stopped, and duplicate processor errors |

#### `@sunx/email` (`EMAIL_ERROR_CODES`), `@sunx/idempotency` (`IDEMPOTENCY_ERROR_CODES`), `@sunx/resilience` (`RESILIENCE_ERROR_CODES`) & `@sunx/rpc` (`RPC_ERROR_CODES`)

| Code | Constant | Keys | Meaning |
|---|---|---|---|
| `SXE9000`–`SXE9006` | `EMAIL_ERROR_CODES` | `Email` (`9000`), `Configuration` (`9001`), `Validation` (`9002`), `Transport` (`9003`), `Template` (`9004`), `Closed` (`9005`), `Capability` (`9006`) | General email, configuration, address/CRLF validation, transport failure, template error, closed, and unsupported capability |
| `SXI10000`–`SXI10008` | `IDEMPOTENCY_ERROR_CODES` | `Idempotency` (`10000`), `Configuration` (`10001`), `KeyMissing` (`10002`), `InvalidKey` (`10003`), `Conflict` (`10004`), `PayloadMismatch` (`10005`), `Store` (`10006`), `Closed` (`10007`), `ResponseTooLarge` (`10008`) | General idempotency, config, missing key, invalid key, in-flight/completed conflict, fingerprint mismatch, store failure, closed, and oversized response |
| `SXR11000`–`SXR11008` | `RESILIENCE_ERROR_CODES` | `Resilience` (`11000`), `Configuration` (`11001`), `Timeout` (`11002`), `BulkheadRejected` (`11003`), `CircuitOpen` (`11004`), `RateLimitExceeded` (`11005`), `PolicyNotFound` (`11006`), `Closed` (`11007`), `Store` (`11008`) | General resilience, config, timeout, bulkhead rejection, open circuit, rate limit exceeded, missing policy, closed, and rate-limit store failure |
| `SXP12000`–`SXP12010` | `RPC_ERROR_CODES` | `Rpc` (`12000`), `Configuration` (`12001`), `ProcedureNotFound` (`12002`), `MethodNotAllowed` (`12003`), `Validation` (`12004`), `Codec` (`12005`), `PayloadTooLarge` (`12006`), `Timeout` (`12007`), `UnsupportedProtocol` (`12008`), `Closed` (`12009`), `ClientTransport` (`12010`) | General RPC, config, procedure not found, method not allowed, schema validation, codec, oversized body, timeout, unsupported protocol (e.g. native gRPC 415), closed server, and client transport failure |

### Error Handling Best Practices

Always branch with `instanceof` and the exported error-code constants rather than inspecting `error.message`:

```ts
import {
  IDEMPOTENCY_ERROR_CODES,
  IdempotencyConflictError,
  IdempotencyError,
} from "@sunx/idempotency";
import { RESILIENCE_ERROR_CODES, ResilienceError } from "@sunx/resilience";
import { HttpError } from "@sunx/http";

function mapDomainErrorToHttp(error: unknown): HttpError {
  // Recommended: branch on instanceof + stable error code constants
  if (error instanceof IdempotencyConflictError) {
    return new HttpError(409, "Request is already being processed.", {
      code: error.code, // "SXI10004"
      details: { key: error.key, reason: error.reason },
      cause: error,
    });
  }

  if (error instanceof IdempotencyError && error.code === IDEMPOTENCY_ERROR_CODES.PayloadMismatch) {
    return new HttpError(422, "Idempotency key reused with a different payload.", {
      code: error.code, // "SXI10005"
      cause: error,
    });
  }

  if (error instanceof ResilienceError) {
    switch (error.code) {
      case RESILIENCE_ERROR_CODES.CircuitOpen:
      case RESILIENCE_ERROR_CODES.BulkheadRejected:
        return new HttpError(503, "Upstream temporarily unavailable.", { code: error.code, cause: error });
      case RESILIENCE_ERROR_CODES.RateLimitExceeded:
        return new HttpError(429, "Too many requests.", { code: error.code, cause: error });
      case RESILIENCE_ERROR_CODES.Timeout:
        return new HttpError(504, "Upstream timed out.", { code: error.code, cause: error });
    }
  }

  // Anti-pattern (never do this): if (err.message.includes("currently in progress")) { ... }
  return new HttpError(500, "Internal Server Error", { expose: false, cause: error });
}
```

## 2. EventBus & Diagnostic Events Contract

In-process events are published through `@sunx/core`'s `EventBus` (`EVENT_BUS` token or `app.events`). It is intended for lightweight in-process fact notifications and does not replace durable message queues.

### Naming & Payload Rules

- **Format**: Dot-separated stable identifiers following `` `<domain>.<subject>.<action>` `` (or concise two-segment domain events like `schedule.started`), strictly `lowerCamelCase` per segment, with **past-tense** actions (`timedOut`, `deadLettered`, `halfOpened`).
- **Forbidden characters**: No `kebab-case`, `snake_case`, spaces, or localized text.
- **Import constants**: Every publishing package exports a frozen constant map (`SCHEDULE_EVENTS`, `QUEUE_EVENTS`, `IDEMPOTENCY_EVENTS`, `RESILIENCE_EVENTS`); subscribers should reference constants rather than raw string literals.
- **Frozen payloads & listener isolation**: Event payloads are `Object.freeze()` plain objects with `camelCase` fields. Listener exceptions are isolated by the publisher and never break the primary flow.
- **Deprecation**: Breaking renames are treated as removing the old name and adding a new one; during migration periods, emit both and mark the old event deprecated in documentation.

### Complete Event Catalog

#### `@sunx/core` Diagnostic Events (`ApplicationOptions.diagnostics`)

:::info Diagnostics vs. EventBus

Core diagnostic events are delivered via `createApp(root, { diagnostics })`. They are **not `EventBus` events**, but they follow the exact same dot-separated `lowerCamelCase` naming and payload conventions.

:::

| Diagnostic `type` | Trigger | Key Fields |
|---|---|---|
| `application.state.changed` | Application state machine transition | `from`, `to` |
| `module.compiled` | Individual module finishes graph compilation | `module` |
| `provider.instance.created` | Container constructs a provider instance | `provider` |
| `provider.instance.disposed` | Container disposes a managed instance | `provider` |
| `lifecycle.hook.failed` | Lifecycle hook throws or rejects | `hook`, `provider`, `error` |

#### `@sunx/schedule` (`SCHEDULE_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `ScheduleRegistered` | `schedule.registered` | Schedule entry registered |
| `ScheduleRemoved` | `schedule.removed` | Schedule entry removed or auto-reclaimed |
| `SchedulePaused` | `schedule.paused` | Schedule paused |
| `ScheduleResumed` | `schedule.resumed` | Schedule resumed |
| `ScheduleSkipped` | `schedule.skipped` | Trigger skipped due to concurrency guard |
| `ScheduleStarted` | `schedule.started` | Execution started |
| `ScheduleSucceeded` | `schedule.succeeded` | Execution succeeded |
| `ScheduleFailed` | `schedule.failed` | Execution failed |
| `ScheduleTimedOut` | `schedule.timedOut` | Execution timed out |
| `SchedulerStarted` | `scheduler.started` | Scheduler started |
| `SchedulerStopping` | `scheduler.stopping` | Scheduler entered graceful drain |
| `SchedulerStopped` | `scheduler.stopped` | Scheduler fully stopped |

#### `@sunx/queue` (`QUEUE_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `JobEnqueued` | `queue.job.enqueued` | Job enqueued (includes `deduplicated` flag) |
| `JobStarted` | `queue.job.started` | Worker began executing a job |
| `JobCompleted` | `queue.job.completed` | Job completed and acknowledged |
| `JobRetrying` | `queue.job.retrying` | Job failed and scheduled for retry |
| `JobFailed` | `queue.job.failed` | Job attempt failed (includes `unrecoverable` flag) |
| `JobDeadLettered` | `queue.job.deadLettered` | Job moved to dead-letter queue |
| `JobTimedOut` | `queue.job.timedOut` | Job exceeded its `timeout` |
| `WorkerStarted` | `queue.worker.started` | Worker started consuming |
| `WorkerStopped` | `queue.worker.stopped` | Worker stopped cleanly |

#### `@sunx/idempotency` (`IDEMPOTENCY_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | First request acquired the execution lock |
| `RecordReplayed` | `idempotency.record.replayed` | Cached completed response replayed (includes `waited` flag) |
| `RecordCompleted` | `idempotency.record.completed` | Execution succeeded and persisted completed record |
| `RecordReleased` | `idempotency.record.released` | Lock released after failure or abort |
| `RecordConflict` | `idempotency.record.conflict` | Duplicate hit an active lock or `lock-only` completed record |
| `RecordMismatch` | `idempotency.record.mismatch` | Same key sent with a different payload fingerprint |
| `StoreFailed` | `idempotency.store.failed` | Underlying store failed (includes `failureMode`) |

#### `@sunx/resilience` (`RESILIENCE_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | Execution hit timeout policy |
| `RetryAttempted` | `resilience.retry.attempted` | Retry attempt scheduled (`delayMs`, `reason`) |
| `RetryExhausted` | `resilience.retry.exhausted` | Retries exhausted or denied by `RetryBudget` |
| `CircuitOpened` | `resilience.circuit.opened` | Circuit breaker tripped open |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | Circuit entered half-open probe state |
| `CircuitClosed` | `resilience.circuit.closed` | Circuit closed and recovered |
| `CircuitIsolated` | `resilience.circuit.isolated` | Circuit manually isolated |
| `CircuitRejected` | `resilience.circuit.rejected` | Call rejected fast by circuit breaker |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | Rejected due to concurrency/queue limit or timeout |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | Call rejected by rate limiter |
| `FallbackTriggered` | `resilience.fallback.triggered` | Fallback handler executed |
| `HedgeSpawned` | `resilience.hedge.spawned` | Hedged backup attempt spawned |

#### `@sunx/rpc` (`RPC_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `CallStarted` | `rpc.call.started` | Unary RPC call started (`procedure`, `kind`, `protocol`) |
| `CallCompleted` | `rpc.call.completed` | Unary RPC call completed (`durationMs`) |
| `CallFailed` | `rpc.call.failed` | Unary RPC call failed (`code`, `rpcCode`, `durationMs`) |
| `StreamStarted` | `rpc.stream.started` | Server streaming call opened |
| `StreamCompleted` | `rpc.stream.completed` | Server streaming call completed (`chunks`, `durationMs`) |
| `StreamFailed` | `rpc.stream.failed` | Server streaming call failed or aborted (`chunks`, `code`, `rpcCode`) |

### Typed Subscription Example

```ts
import { EVENT_BUS, Injectable, type EventBus } from "@sunx/core";
import { QUEUE_EVENTS, type QueueJobDeadLetteredEvent } from "@sunx/queue";
import { RESILIENCE_EVENTS, type ResilienceCircuitStateEvent } from "@sunx/resilience";

@Injectable(EVENT_BUS)
export class AlertSubscriber {
  constructor(private readonly events: EventBus) {
    this.events.on<QueueJobDeadLetteredEvent>(QUEUE_EVENTS.JobDeadLettered, (payload) => {
      // payload is a frozen plain object with stable camelCase fields
      notifyOps(`DLQ job=${payload.jobName} queue=${payload.queue} reason=${payload.reason}`);
    });

    this.events.on<ResilienceCircuitStateEvent>(RESILIENCE_EVENTS.CircuitOpened, (payload) => {
      notifyOps(`Circuit "${payload.policy}" opened (failureRate=${payload.failureRate})`);
    });
  }
}
```

## 3. Structured Logging Contract

Core `Logger` is the single logging sink across the entire framework; **packages never write directly to `console`**.

### Mandatory Rules

1. **Package-scoped logger**: Every integration package derives a child logger via `packageLogger(logger, "<package>")` to attach a stable `package` field (`"http"`, `"cache"`, `"queue"`, `"schedule"`, etc.). If a custom logger's `child()` throws, `packageLogger` safely falls back to the original instance.
2. **Mandatory `event` field**: Every structured log call must explicitly include a dot-separated `event` identifier (typically matching the corresponding domain event or failed operation). Human-readable `message` copy may change; `event` must stay stable.
3. **Pass errors as the 2nd argument**: Always call `logger.error(message, error, context)` with the raw error as the second parameter so stack traces and `cause` chains are preserved. Never pre-serialize errors into the context object.
4. **Stable `camelCase` fields**: Context fields use concise, stable `camelCase` names (`schedule`, `runId`, `store`, `method`, `path`, `gateway`, `durationMs`, `status`, `queue`, `jobId`).
5. **Side-channel isolation**: Logging is strictly a side-channel. Any exception thrown by a logger or transport is isolated and must never change business outcomes or abort shutdown.
6. **Level discipline**: Use `debug` for high-frequency happy paths, `warn` for recoverable degradation, and `error` for actionable failures. Libraries never mutate global log levels; applications control verbosity via `ApplicationOptions.logger` or `createStructuredLogger()`.

### Minimal Record Shape

```ts
import { packageLogger, type Logger } from "@sunx/core";

const log = packageLogger(rootLogger, "schedule");

// `package` comes from the child logger; always pass stable `event` explicitly
log.error('Schedule "nightly" failed.', error, {
  event: "schedule.runFailed",
  schedule: "nightly",
  runId: "01J9X4K8R2W7Y5M3N6P8Q0V1T2",
  durationMs: 42,
});
```

When paired with `@sunx/logger`'s flat JSON formatter, reserved top-level fields (`timestamp`, `level`, `message`, `event`, `package`, `traceId`, `spanId`, `requestId`, `error`) are protected against collision from business context keys. See [Structured Logging](/en/ops/logger) for details.

## 4. Compatibility & Public API Governance

While Sunx is **pre-1.0**, public contracts are governed through each package's `COMPATIBILITY.md` and automated public API snapshot tests:

- **Declared entrypoints only**: Only root exports and subpath exports listed in `package.json` `exports` are public API. Importing internal files under `src/` is unsupported.
- **Public API snapshot tests**: Every package pins its complete runtime export surface and error code constants in `test/public-api.test.ts`. Adding, removing, or renaming public exports requires updating both tests and documentation in the same change.
- **Stable built-in token keys**: Runtime keys `Symbol.for("sunx:deps")` (Transform protocol v1), `Symbol.for("sunx:module")` (`@Module` class protocol), the `Config` class token, and built-in DI tokens (`sunx:logger`, `sunx:events`, `sunx:modules`, `sunx:application-lifecycle`) are cross-package contracts; changing them is a breaking change.
- **Schema evolution**: Adding fields to event payloads, error instances, or log contexts is backwards-compatible; renaming or removing fields requires a major bump or an explicit deprecation window.
