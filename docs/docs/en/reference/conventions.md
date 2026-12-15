# Errors, Events & Logs

All 15 Sunx packages adhere to a minimal, shared observability contract spanning typed error hierarchies, domain event names, and structured log fields. This lets application code, alerting pipelines, and third-party adapters **program against typed exception classes and structured fields** rather than scraping English error messages — while keeping every package decoupled from `@sunxjs/core`.

## 1. Error Contract

### Core Rules

1. **Typed exception classes (`instanceof`)**: Every package exports a clear base error class and granular subclasses (`name` preserves the exact class name), without maintaining a centralized numbered error-code registry. `message` is strictly for human diagnostics and may be improved over time.
2. **Structured domain fields**: When finer semantics are needed beyond the class hierarchy, errors expose typed domain fields (such as `AuthUnauthenticatedError.reason`, `AuthForbiddenError.reason`, `RpcError.rpcCode`, `HttpError.status`, or `StorageDriverError.operation`).
3. **Never match on `message`**: Application code and error filters must branch on `instanceof` and typed domain fields.
4. **Root cause & aggregation**: Underlying failures are attached via standard `{ cause }` on `error.cause`; multi-failure teardown or batch operations surface standard `AggregateError`.
5. **Standard protocol codes & optional custom business codes**:
   - `@sunxjs/rpc` keeps standard cross-protocol status codes (`RPC_CODES`, aligned 1:1 with Connect / gRPC such as `"invalid_argument"`, `"unauthenticated"`, `"not_found"`) via `RpcError.rpcCode`.
   - `@sunxjs/http`'s `HttpError` keeps an optional `code?: string` exclusively for application-defined business codes (e.g. `"ORD_1001"`).

### Error Hierarchies by Package

Each of the 13 error-bearing packages exports its own domain base error class and typed subclasses (`@sunxjs/transform` and `@sunxjs/observability` do not define separate error classes):

| Package | Base Error Class | Key Subclasses & Structured Fields |
|---|---|---|
| `@sunxjs/core` | `AppError` | `ProviderNotFoundError`, `ProviderCreationError` (`providerPath`), `ProviderRegistrationError`, `ModuleDefinitionError`, `ModuleCircularDependencyError`, `CircularDependencyError`, `DependencyMetadataError`, `ProviderNotExportedError`, `ApplicationStateError`, `LifecycleError` (`hook`/`provider`), `ScopeViolationError`, `ShutdownTimeoutError` (`phase`/`timeout`), `ProviderNotReadyError` (`provider`), `InjectionContextError`, `ConfigError` |
| `@sunxjs/logger` | `LoggerError` | `LoggerConfigurationError`, `LoggerTransportError`, `LoggerClosedError` |
| `@sunxjs/cache` | `CacheError` | `CacheConfigurationError`, `CacheKeyError`, `CacheStoreError`, `CacheSerializationError`, `CacheNotifierError` |
| `@sunxjs/schedule` | `ScheduleError` | `ScheduleConfigurationError`, `ScheduleDefinitionError`, `DuplicateScheduleError`, `ScheduleLimitError`, `ScheduleNotFoundError`, `ScheduleFinishedError`, `ScheduleStoppedError`, `ScheduleTimeoutError` |
| `@sunxjs/http` | `HttpError` / `HttpDefinitionError` / `HttpShutdownTimeoutError` | `HttpError` (`status`, `expose`, `details`, optional business `code?: string`), status subclasses (`BadRequestError`, etc.), `HttpValidationError` (`issues`), `HttpDefinitionError`, `HttpShutdownTimeoutError` (`phase`/`timeoutMs`) |
| `@sunxjs/openapi` | `OpenApiError` | `OpenApiDefinitionError` |
| `@sunxjs/storage` | `StorageError` | `StorageConfigurationError`, `StorageKeyError`, `StorageNotFoundError`, `StorageDriverError` (`operation`), `StorageCapabilityError`, `StorageSizeLimitError`, `StorageClosedError` |
| `@sunxjs/queue` | `QueueError` | `QueueConfigurationError`, `QueueDefinitionError`, `QueueDriverError`, `QueueSerializationError`, `QueueCapabilityError`, `QueueTimeoutError`, `QueueNotFoundError`, `QueueStoppedError`, `DuplicateProcessorError`, `UnrecoverableJobError` |
| `@sunxjs/email` | `EmailError` | `EmailConfigurationError`, `EmailValidationError`, `EmailTransportError`, `EmailTemplateError`, `EmailClosedError`, `EmailCapabilityError` |
| `@sunxjs/idempotency` | `IdempotencyError` | `IdempotencyConfigurationError`, `IdempotencyKeyMissingError`, `IdempotencyKeyError`, `IdempotencyConflictError` (`key`/`reason`), `IdempotencyPayloadMismatchError`, `IdempotencyStoreError`, `IdempotencyClosedError`, `IdempotencyResponseTooLargeError` |
| `@sunxjs/resilience` | `ResilienceError` | `ResilienceConfigurationError`, `ResilienceTimeoutError`, `BulkheadRejectedError`, `CircuitOpenError`, `RateLimitExceededError`, `ResiliencePolicyNotFoundError`, `ResilienceClosedError`, `ResilienceStoreError` |
| `@sunxjs/rpc` | `RpcError` | `RpcError` (standard `rpcCode: RpcStatusCode` + `httpStatus`), `RpcConfigurationError`, `RpcProcedureNotFoundError`, `RpcMethodNotAllowedError`, `RpcValidationError` (`direction`/`issues`), `RpcCodecError`, `RpcPayloadTooLargeError`, `RpcTimeoutError`, `RpcUnsupportedProtocolError`, `RpcClosedError`, `RpcClientError` |
| `@sunxjs/auth` | `AuthError` | `AuthConfigurationError`, `AuthUnauthenticatedError` (`reason`: `"not_logged_in" \| "invalid_token" \| "expired" \| "inactive" \| "kicked" \| "replaced"`), `AuthForbiddenError` (`reason`: `"missing_role" \| "missing_permission" \| "policy_denied"`), `AuthCryptoError`, `AuthStoreError` (`store`/`operation`), `AuthClosedError` |

### Error Handling Best Practices

Always branch with `instanceof` and typed domain fields rather than inspecting `error.message`:

```ts
import {
  IdempotencyConflictError,
  IdempotencyPayloadMismatchError,
} from "@sunxjs/idempotency";
import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
  ResilienceTimeoutError,
} from "@sunxjs/resilience";
import { HttpError } from "@sunxjs/http";

function mapDomainErrorToHttp(error: unknown): HttpError {
  // Recommended: branch on instanceof and domain fields; optionally attach a custom business code
  if (error instanceof IdempotencyConflictError) {
    return new HttpError(409, "Request is already being processed.", {
      code: "IDEMPOTENCY_CONFLICT",
      details: { key: error.key, reason: error.reason },
      cause: error,
    });
  }

  if (error instanceof IdempotencyPayloadMismatchError) {
    return new HttpError(422, "Idempotency key reused with a different payload.", {
      code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
      cause: error,
    });
  }

  if (error instanceof CircuitOpenError || error instanceof BulkheadRejectedError) {
    return new HttpError(503, "Upstream temporarily unavailable.", { cause: error });
  }
  if (error instanceof RateLimitExceededError) {
    return new HttpError(429, "Too many requests.", { cause: error });
  }
  if (error instanceof ResilienceTimeoutError) {
    return new HttpError(504, "Upstream timed out.", { cause: error });
  }

  // Anti-pattern (never do this): if (err.message.includes("currently in progress")) { ... }
  return new HttpError(500, "Internal Server Error", { expose: false, cause: error });
}
```

## 2. EventBus & Diagnostic Events Contract

In-process events are published through `@sunxjs/core`'s `EventBus` (`EVENT_BUS` token or `app.events`). It is intended for lightweight in-process fact notifications and does not replace durable message queues.

### Naming & Payload Rules

- **Format**: Dot-separated stable identifiers following `` `<domain>.<subject>.<action>` `` (or concise two-segment domain events like `schedule.started`), strictly `lowerCamelCase` per segment, with **past-tense** actions (`timedOut`, `deadLettered`, `halfOpened`).
- **Forbidden characters**: No `kebab-case`, `snake_case`, spaces, or localized text.
- **Import constants**: Every publishing package exports a frozen constant map (`SCHEDULE_EVENTS`, `QUEUE_EVENTS`, `IDEMPOTENCY_EVENTS`, `RESILIENCE_EVENTS`); subscribers should reference constants rather than raw string literals.
- **Frozen payloads & listener isolation**: Event payloads are `Object.freeze()` plain objects with `camelCase` fields. Listener exceptions are isolated by the publisher and never break the primary flow.
- **Deprecation**: Breaking renames are treated as removing the old name and adding a new one; during migration periods, emit both and mark the old event deprecated in documentation.

### Complete Event Catalog

#### `@sunxjs/core` Diagnostic Events (`ApplicationOptions.diagnostics`)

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

#### `@sunxjs/schedule` (`SCHEDULE_EVENTS`)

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

#### `@sunxjs/queue` (`QUEUE_EVENTS`)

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

#### `@sunxjs/idempotency` (`IDEMPOTENCY_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | First request acquired the execution lock |
| `RecordReplayed` | `idempotency.record.replayed` | Cached completed response replayed (includes `waited` flag) |
| `RecordCompleted` | `idempotency.record.completed` | Execution succeeded and persisted completed record |
| `RecordReleased` | `idempotency.record.released` | Lock released after failure or abort |
| `RecordConflict` | `idempotency.record.conflict` | Duplicate hit an active lock or `lock-only` completed record |
| `RecordMismatch` | `idempotency.record.mismatch` | Same key sent with a different payload fingerprint |
| `StoreFailed` | `idempotency.store.failed` | Underlying store failed (includes `failureMode`) |

#### `@sunxjs/resilience` (`RESILIENCE_EVENTS`)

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

#### `@sunxjs/rpc` (`RPC_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `CallStarted` | `rpc.call.started` | Unary RPC call started (`procedure`, `kind`, `protocol`) |
| `CallCompleted` | `rpc.call.completed` | Unary RPC call completed (`durationMs`) |
| `CallFailed` | `rpc.call.failed` | Unary RPC call failed (`rpcCode`, `durationMs`) |
| `StreamStarted` | `rpc.stream.started` | Server streaming call opened |
| `StreamCompleted` | `rpc.stream.completed` | Server streaming call completed (`chunks`, `durationMs`) |
| `StreamFailed` | `rpc.stream.failed` | Server streaming call failed or aborted (`chunks`, `rpcCode`) |

#### `@sunxjs/auth` (`AUTH_EVENTS`)

| Constant Key | Event Name | Meaning |
|---|---|---|
| `SessionLoggedIn` | `auth.session.loggedIn` | Subject logged in and created a session (`realm`, `sessionId`, `subjectId`, `replacedSessionIds`) |
| `SessionLoggedOut` | `auth.session.loggedOut` | Session explicitly logged out |
| `SessionKicked` | `auth.session.kicked` | Session forcefully kicked offline |
| `SessionReplaced` | `auth.session.replaced` | Session replaced by a newer login or `maxSessions` eviction |
| `SessionRenewed` | `auth.session.renewed` | Active session renewed via sliding `activeTimeout` |
| `TokenRejected` | `auth.token.rejected` | Token verification failed (`reason`) |
| `AuthzDenied` | `auth.authz.denied` | Role, permission, or resource policy denied access |
| `StoreFailed` | `auth.store.failed` | Underlying auth store operation failed |

### Typed Subscription Example

```ts
import { EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { QUEUE_EVENTS, type QueueJobDeadLetteredEvent } from "@sunxjs/queue";
import { RESILIENCE_EVENTS, type ResilienceCircuitStateEvent } from "@sunxjs/resilience";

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
import { packageLogger, type Logger } from "@sunxjs/core";

const log = packageLogger(rootLogger, "schedule");

// `package` comes from the child logger; always pass stable `event` explicitly
log.error('Schedule "nightly" failed.', error, {
  event: "schedule.runFailed",
  schedule: "nightly",
  runId: "01J9X4K8R2W7Y5M3N6P8Q0V1T2",
  durationMs: 42,
});
```

When paired with `@sunxjs/logger`'s flat JSON formatter, reserved top-level fields (`timestamp`, `level`, `message`, `event`, `package`, `traceId`, `spanId`, `requestId`, `error`) are protected against collision from business context keys. See [Structured Logging](/en/ops/logger) for details.

## 4. Compatibility & Public API Governance

While Sunx is **pre-1.0**, public contracts are governed through each package's `COMPATIBILITY.md` and automated public API snapshot tests:

- **Declared entrypoints only**: Only root exports and subpath exports listed in `package.json` `exports` are public API. Importing internal files under `src/` is unsupported.
- **Public API snapshot tests**: Every package pins its complete runtime export surface and error classes in `test/public-api.test.ts`. Adding, removing, or renaming public exports requires updating both tests and documentation in the same change.
- **Stable built-in token keys**: Runtime keys `Symbol.for("sunx:deps")` (Transform protocol v1), `Symbol.for("sunx:module")` (`@Module` class protocol), the `Config` class token, and built-in DI tokens (`sunx:logger`, `sunx:events`, `sunx:modules`, `sunx:application-lifecycle`) are cross-package contracts; changing them is a breaking change.
- **Schema evolution**: Adding fields to event payloads, error instances, or log contexts is backwards-compatible; renaming or removing fields requires a major bump or an explicit deprecation window.
