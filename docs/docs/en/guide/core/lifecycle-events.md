# Lifecycle Events

Sunx models application startup, readiness, draining, teardown, and shutdown timeouts as a deterministic state machine. Database pools, background queue consumers, and HTTP servers all plug into explicit phases — rolling back cleanly when startup fails and releasing resources in reverse creation order on exit.

> This chapter covers the state machine, all 5 lifecycle interfaces, `Disposable` fallback priority, `createApp()` vs `HttpFactory.create()`, `closeTimeout` protection, and external resource ownership rules. For `Singleton`, `Scoped`, and `Transient` boundaries and captive-dependency protection, read [Injection scopes](/en/guide/core/scopes-and-lifecycle).

## Application State Machine (7 Main States + `failed`)

`ApplicationState` defines 8 valid states: the happy path moves strictly through **`created` → `initializing` → `initialized` → `starting` → `running` → `stopping` → `stopped`**, while initialization/startup errors or shutdown timeouts transition to **`failed`**:

```mermaid
stateDiagram-v2
  [*] --> created
  created --> initializing: "init()"
  initializing --> initialized: "compile + eager + onModuleInit"
  initializing --> failed: "error (rollback)"
  initialized --> starting: "start() / listen()"
  starting --> running: "bootstrap + ready + onReady"
  starting --> failed: "error (rollback)"
  running --> stopping: "stop() / close()"
  stopping --> stopped: "shutdown / closeScopes / destroy"
  stopping --> failed: "ShutdownTimeoutError"
  created --> stopping: "close()"
  initialized --> stopping: "close()"
  failed --> stopping: "close()"
  stopped --> [*]
  failed --> [*]
```

| State | Allowed Transitions | Description |
|---|---|---|
| `created` | `init()`, `close()` | Initial state returned by `createApp()`; dependency graph is not compiled yet |
| `initializing` | (non-reentrant) | Loads config, compiles the module graph, creates eager singletons, and runs `onModuleInit()`; `close()` is rejected |
| `initialized` | `start()`, `get()`, `resolve()`, `createScope()`, `module()`, `graph()`, `close()` | Initialization finished; singletons and `graph()` are available; `HttpFactory.create()` returns in this state |
| `starting` | (non-reentrant) | Runs `onApplicationBootstrap()` then `onApplicationReady()`; errors abort the lifecycle signal and roll back |
| `running` | `stop()`, `close()`, all resolution & scope APIs | All bootstrap and ready hooks succeeded, then `APPLICATION_LIFECYCLE.onReady()` callbacks run synchronously |
| `stopping` | Concurrent `close()` shares the same Promise | Running `shutdown`, `closeScopes`, or `destroy`; `APPLICATION_LIFECYCLE.signal` is already aborted |
| `stopped` | Idempotent `close()` | All teardown completed cleanly; cannot re-initialize or resolve providers |
| `failed` | Idempotent `close()` | Initialization/startup failed (rolled back) or shutdown timed out (container marked closed) |

## Exact Execution Order of the 5 Lifecycle Interfaces & `Disposable`

:::warning Scope Restriction

Lifecycle hooks (`onModuleInit`, `onApplicationBootstrap`, `onApplicationReady`, `onApplicationShutdown`, `onModuleDestroy`) run **only on container-created Singleton instances**. Lazy singletons (`eager: false`) cannot implement the three startup hooks (compilation throws `ProviderRegistrationError`); use `Disposable` for `Scoped` and `Transient` instances.

:::

| Phase | Interface / Method | When It Runs | Order | Typical Responsibility |
|---|---|---|---|---|
| 1 | `OnModuleInit` (`onModuleInit()`) | End of `app.init()` (after all eager singletons are constructed) | **Creation order** | Local state initialization after dependencies are ready, subscribing to `EVENT_BUS`, indexing |
| 2 | `OnApplicationBootstrap` (`onApplicationBootstrap()`) | Phase 1 of `app.start()` | **Creation order** | Connecting to external services, discovering routes/handlers via `MODULES`, preparing background tasks |
| 3 | `OnApplicationReady` (`onApplicationReady()`) | Phase 2 of `app.start()` (after all `bootstrap` hooks succeed, before `lifecycle.onReady()`) | **Creation order** | Binding HTTP ports, starting schedulers and queue workers that depend on completed bootstrap |
| — | `APPLICATION_LIFECYCLE.onReady(cb)` | Right after state transitions to `running` | **Registration order (sync)** | Starting background loops once the app is fully ready; throwing aborts the signal and rolls back |
| 4 | `OnApplicationShutdown` (`onApplicationShutdown()`) | Phase 1 of `app.stop()` / `app.close()` | **Reverse creation order** | Stop accepting new traffic, drain in-flight HTTP requests and active jobs |
| 5 | `ScopeContext.dispose()` | Phase 2 of `app.close()` (`closeScopes`) | **Reverse creation order** | Automatically dispose any still-open scopes |
| 6 | `OnModuleDestroy` (`onModuleDestroy()`) | Phase 3 of `app.close()` (after scopes dispose) | **Reverse creation order** | Release module-level logical resources and background handles |
| 7 | `Disposable` (`dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()`) | Final step of `app.close()` (after `OnModuleDestroy`), or during `scope.dispose()` | **Reverse creation order** | Close underlying connection pools, file handles, and sockets |

### `Disposable` Fallback Priority Rules

When disposing an owned instance, the container picks and invokes **at most one** method (tracked by a `WeakSet` so disposal never runs twice) in strict priority order:

1. `instance.dispose()` (primary contract, highest priority)
2. `instance[Symbol.asyncDispose]()`
3. `instance[Symbol.dispose]()`

If a class implements both `dispose()` and `[Symbol.asyncDispose]()` (so callers can also use `await using` standalone), the container invokes **only `dispose()`** during shutdown.

```ts
import {
  Injectable,
  type Disposable,
  type OnApplicationBootstrap,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable()
export class DatabaseWorker
  implements
    OnModuleInit,
    OnApplicationBootstrap,
    OnApplicationReady,
    OnApplicationShutdown,
    OnModuleDestroy,
    Disposable
{
  onModuleInit() {
    // 1. app.init(): local setup and event subscriptions
  }

  async onApplicationBootstrap() {
    // 2. app.start() phase 1: establish external connections
  }

  onApplicationReady() {
    // 3. app.start() phase 2: begin consuming work once bootstrap finishes
  }

  async onApplicationShutdown() {
    // 4. app.stop() / app.close(): stop accepting new work and drain in-flight tasks
  }

  async onModuleDestroy() {
    // 5. app.close() (scopes already disposed): release module-level state
  }

  async dispose() {
    // 6. Final app.close() step: close pools; takes priority over Symbol.asyncDispose / Symbol.dispose
  }

  async [Symbol.asyncDispose]() {
    // Fallback only if dispose() is absent; still supports standalone `await using worker = ...`
    await this.dispose();
  }
}
```

### Error Aggregation & Idempotency Guarantees

- Failures in one instance during `shutdown()`, `closeScopes()`, or `destroy()` never block remaining instances from cleaning up; all errors are collected into an `AggregateError`.
- `app.stop()` can only be called while `running`. `app.close()` is idempotent and shares a single Promise across concurrent callers; if `app.stop()` is currently in flight, `app.close()` awaits it first to avoid running shutdown and destroy concurrently.

## `createApp()` vs `HttpFactory.create()`

| Feature | `createApp(RootModule, opts)` | `HttpFactory.create(RootModule, opts)` |
|---|---|---|
| Returned state | `created` (not compiled yet) | `initialized` (auto-runs `app.init()`, calls `close()` on failure) |
| How `start()` runs | Manual `await app.start()` | `await app.listen(port?)` calls `app.start()` (calls `close()` on failure) |
| How `stop()` / `close()` run | Manual `await app.stop()` / `await app.close()` | `enableShutdownHooks()` / `shutdownHooks` traps OS signals for graceful `close()` |
| `await using` support | Supported (delegates to `close()`) | Supported (delegates to `close()`) |
| Best suited for | Workers, CLIs, queue consumers, fine-grained tests | HTTP / WebSocket / SSE services |

```ts
// Option A: Core manual orchestration (workers, CLIs, tests)
import { createApp } from "@sunxjs/core";
import { WorkerModule } from "./worker.module.ts";

await using app = createApp(WorkerModule, {
  closeTimeout: 10_000, // Total deadline across the entire close sequence (ms)
});
await app.init(); // compile + eager singletons + onModuleInit
await app.start(); // onApplicationBootstrap + onApplicationReady + onReady
// ... leaving the block runs close() (shutdown -> closeScopes -> destroy)

// Option B: HTTP application factory (production API servers)
import { HttpFactory } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";

const httpApp = await HttpFactory.create(AppModule, {
  port: 3000,
  closeTimeout: 15_000,
  // Also accepts a signal array ["SIGTERM"] or { signals: ["SIGINT", "SIGTERM"], onAfterClose }
  shutdownHooks: true,
});
// Runs start(), binds the port, and handles SIGINT / SIGTERM with graceful close()
await httpApp.listen();
```

`@sunxjs/http` also provides a one-liner `serve(AppModule, { port: 3000, signals: true, application: { closeTimeout: 15_000 } })`, which wraps `HttpFactory.create()` and `listen()`.

:::tip Automatic Startup Rollback

Whether you use `createApp()` or `HttpFactory.create()`, if any async factory, lifecycle hook, or `onReady` callback throws during `init()` or `start()`, the framework **synchronously aborts `APPLICATION_LIFECYCLE.signal`**, disposes any open scopes, destroys already-created singletons in reverse order, transitions to `failed`, and preserves the original root cause error.

:::

## Shutdown Timeout Protection (`closeTimeout`)

In container orchestrators such as Kubernetes, you must bound teardown duration so a stalled socket cannot hang process exit forever. Pass a positive finite millisecond value to `closeTimeout` (invalid values immediately throw `RangeError`):

```ts
import { createApp, ShutdownTimeoutError } from "@sunxjs/core";
import { AppModule } from "./app.module.ts";

const app = createApp(AppModule, {
  // Single shared deadline covering shutdown -> closeScopes -> destroy
  closeTimeout: 10_000,
});

try {
  await app.close();
} catch (error) {
  if (error instanceof ShutdownTimeoutError) {
    // Alert using structured fields: phase and timeout (ms)
    console.error(`Shutdown timed out during "${error.phase}" after ${error.timeout}ms`);
  } else {
    throw error;
  }
}
```

- When the deadline expires, `app.close()` throws `ShutdownTimeoutError` whose `phase` identifies the exact stage: `"running shutdown hooks"`, `"disposing scopes"`, or `"destroying providers"`.
- **Never masquerades as cleanly stopped**: on `ShutdownTimeoutError`, the container calls `markClosed()` to block further resolutions and transitions to `failed` (not `stopped`).
- Inside `finally`, references are still cleared, auto-created event buses are cleared, and `logger.flush?.()` is invoked on a best-effort basis.

## External Resource Ownership Rules

The container enforces a strict "whoever creates it, disposes it" contract:

| Resource Origin | Lifecycle Hooks Called? | Auto-Disposed / Cleared? |
|---|---|---|
| Singleton created by `useClass` / `useFactory` | Yes (startup hooks require `eager: true`) | Yes, in reverse order during `app.close()` |
| `Scoped` / `Transient` created in a `ScopeContext` | No | Only if it defines `dispose()` / `Symbol.asyncDispose` / `Symbol.dispose`, on `scope.dispose()` |
| **External object/client registered via `useValue`** | **No** | **No — never auto-closed** |
| **External `options.logger`** | **No** | **No** — only best-effort `logger.flush?.()` on close; never closed |
| **External `options.events`** | **No** | **No** — only an auto-created `EventBus` runs `events.clear()` on close |
| **Pre-built `Config` instance passed via `options.config`** | **No** | **No** (registered as `useValue`) |

If you inject an externally constructed database pool or Redis client via `useValue`, close it in your own entrypoint's `finally` block — or switch to `useFactory` with `dispose()` so the container owns its lifecycle. See [Async providers](/en/guide/core/async-providers) for async factory initialization and deduplication details.

## Next Steps

- Propagate standard `AbortSignal` end to end across HTTP, background jobs, and shutdown: [Cancellation](/en/guide/core/cancellation)
- Review `Singleton`, `Scoped`, and `Transient` boundaries and captive-dependency checks: [Injection scopes](/en/guide/core/scopes-and-lifecycle)
- Learn async factory initialization and deduplication: [Async providers](/en/guide/core/async-providers)
