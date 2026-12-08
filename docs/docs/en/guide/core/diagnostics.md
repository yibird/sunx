# Diagnostics & Errors

As a modular application reaches production scale, architectural visibility and predictable error handling become essential:

1. **Architectural visibility**: inspect the compiled module and provider graph automatically in CI tests or DevTools.
2. **Lifecycle tracing**: observe state transitions, instance creation/disposal, and lifecycle hook failures in real time.
3. **Structured error contracts**: branch on stable machine-readable error codes rather than fragile human-readable messages.

`@sunx/core` provides `app.graph()`, the `diagnostics` sink, and `AppError` / `ERROR_CODES` out of the box.

## Dependency Graph Inspection (`app.graph()`)

After `app.init()` succeeds (and before `app.close()`), call `app.graph()` to obtain a deeply frozen `DependencyGraphSnapshot`:

```ts
export interface DependencyGraphSnapshot {
  readonly modules: readonly { readonly name: string; readonly imports: readonly string[] }[];
  readonly providers: readonly {
    readonly token: string;
    readonly module: string;
    readonly scope: "singleton" | "scoped" | "transient";
    readonly kind: "class" | "value" | "factory" | "alias";
  }[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
}
```

### Example 1: Automated Architecture Boundary Test in CI

Turn architectural rules into fast `bun:test` assertions:

```ts
import { expect, test } from "bun:test";
import { createApp } from "@sunx/core";
import { RootModule } from "./app.module.ts";

test("BillingModule must never depend on OrdersModule internals", async () => {
  await using app = createApp(RootModule);
  await app.init();

  const graph = app.graph();
  const illegalEdges = graph.edges.filter(
    (edge) => edge.from.startsWith("BillingModule.") && edge.to.startsWith("OrdersModule."),
  );

  expect(illegalEdges).toEqual([]);
});
```

### Example 2: Exporting a Visual Dependency Topology

Generate a diagram string for documentation or DevTools in five lines:

```ts
const snapshot = app.graph();
const lines = ["graph LR"];
for (const edge of snapshot.edges) {
  lines.push(`  "${edge.from}" --> "${edge.to}"`);
}
console.log(lines.join("\n"));
```

## Runtime Diagnostics Callback (`diagnostics`)

Pass a `diagnostics` sink to `createApp()` or `HttpFactory.create()` to observe state changes, module compilation, instance creation/disposal, and lifecycle hook failures. **Exceptions thrown inside your callback are isolated** so diagnostics can never disrupt your application:

```ts
import { createApp, type DiagnosticEvent } from "@sunx/core";
import { RootModule } from "./app.module.ts";

const app = createApp(RootModule, {
  diagnostics(event: DiagnosticEvent) {
    switch (event.type) {
      case "application.state.changed":
        console.log(`[state] ${event.from} -> ${event.to}`);
        break;
      case "module.compiled":
        console.log(`[module] compiled ${event.module}`);
        break;
      case "provider.instance.created":
        console.log(`[di] created ${event.provider}`);
        break;
      case "provider.instance.disposed":
        console.log(`[di] disposed ${event.provider}`);
        break;
      case "lifecycle.hook.failed":
        console.error(`[hook] ${event.hook} failed on ${event.provider}:`, event.error);
        break;
    }
  },
});
```

### All 5 `DiagnosticEvent` Variants

| `event.type` | Payload Fields | When Emitted |
|---|---|---|
| `application.state.changed` | `from`, `to` | Every state machine transition (`created` → `initializing` → `initialized` → `starting` → `running`, etc.) |
| `module.compiled` | `module` | After `app.init()` compiles the graph, once per module in topological order |
| `provider.instance.created` | `provider` | When the container constructs and adopts an object instance (formatted as `` `<Module>.<Token>` ``) |
| `provider.instance.disposed` | `provider` | When the container begins disposing an owned instance |
| `lifecycle.hook.failed` | `hook`, `provider`, `error` | When `onModuleInit`, `onApplicationBootstrap`, `onApplicationReady`, `onReady`, `onApplicationShutdown`, `onModuleDestroy`, or `dispose` throws |

:::info Automatic Bridging to `app.logger`

Even without a custom `diagnostics` callback, setting `logger.level` to `"debug"` automatically forwards routine diagnostic events to `app.logger.debug(...)`, and any non-`"silent"` logger always records `lifecycle.hook.failed` via `app.logger.error(...)`. See [Logger](/en/guide/core/logger).

:::

## Structured Errors: `AppError` & `ERROR_CODES`

Every framework error thrown by `@sunx/core` extends `AppError` and exposes a frozen, readonly `code: AppErrorCode`.

**Contract: always branch on `error.code` or `instanceof` — never regex-match human-readable `error.message` text.** Messages improve over time; error codes in `ERROR_CODES` are never renamed or reused.

```ts
import { AppError, ERROR_CODES, ShutdownTimeoutError } from "@sunx/core";

try {
  await app.close();
} catch (error) {
  if (error instanceof ShutdownTimeoutError) {
    // Equivalent to error instanceof AppError && error.code === ERROR_CODES.ShutdownTimeout
    console.error(`Shutdown timed out during "${error.phase}" after ${error.timeout}ms`);
  } else if (error instanceof AppError) {
    console.error(`Core error [${error.code}]:`, error.message);
  }
}
```

### Complete `@sunx/core` Error Code Reference

| Code | `ERROR_CODES` Key | Subclass | Meaning |
|---|---|---|---|
| `SWC2001` | `ProviderNotFound` | `ProviderNotFoundError` | Token is not visible in the requesting module |
| `SWC2002` | `ProviderRegistration` | `ProviderRegistrationError` | Invalid provider shape, duplicate registration, unknown override, or lazy startup hook |
| `SWC2003` | `ModuleDefinition` | `ModuleDefinitionError` | Invalid module definition, invalid export, or ambiguous import |
| `SWC2004` | `ModuleCircularDependency` | `ModuleCircularDependencyError` | Circular module `imports` |
| `SWC2005` | `CircularDependency` | `CircularDependencyError` | Circular provider dependency |
| `SWC2006` | `DependencyMetadata` | `DependencyMetadataError` | Missing metadata, unsupported version, or `unresolved` constructor parameter |
| `SWC2007` | `ProviderNotExported` | `ProviderNotExportedError` | Token exists in an imported module but is not listed in its `exports` |
| `SWC2008` | `ApplicationState` | `ApplicationStateError` | API called in an invalid application state |
| `SWC2009` | `Lifecycle` | `LifecycleError` | Lifecycle hook failed (`hook`, `provider`, `cause`) |
| `SWC2010` | `ApplicationStartup` | `AppError` | Wrapper for uncategorized `init()` / `start()` errors |
| `SWC2011` | `ProviderCreation` | `ProviderCreationError` | Class constructor or `useFactory` threw (`providerPath`, `cause`) |
| `SWC2012` | `ScopeViolation` | `ScopeViolationError` | Missing/disposed `ScopeContext` or Singleton depending on Scoped |
| `SWC2014` | `ShutdownTimeout` | `ShutdownTimeoutError` | `app.close()` exceeded `closeTimeout` (`phase`, `timeout`) |
| `SWC2015` | `ProviderNotReady` | `ProviderNotReadyError` | Synchronous `get()` hit an async factory in progress or a Transient provider |
| `SWC2016` | `InjectionContext` | `InjectionContextError` | `inject()` called outside container-managed class construction |
| `SWC2017` | `Config` | `ConfigError` | Config loading, parsing, forbidden key, validation, or `getOrThrow()` failure |

See [Error Codes, Events & Logs](/en/reference/conventions) for all 13 packages' reserved code ranges (`SXL1000`–`SXR11999`).

## Next Steps

- Eliminate manual `@Injectable(...)` lists with OXC AST analysis: [Auto DI (Transform)](/en/guide/core/transform)
- Wire structured logging, metrics, and tracing end-to-end: [Reliability & Ops Overview](/en/ops/overview)
