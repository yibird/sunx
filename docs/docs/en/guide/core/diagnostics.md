# Diagnostics & Errors

As a modular application reaches production scale, architectural visibility and predictable error handling become essential:

1. **Architectural visibility**: inspect the compiled module and provider graph automatically in CI tests or DevTools.
2. **Lifecycle tracing**: observe state transitions, instance creation/disposal, and lifecycle hook failures in real time.
3. **Structured error contracts**: branch on typed exception classes (`instanceof`) and structured fields rather than fragile human-readable messages.

`@sunxjs/core` provides `app.graph()`, the `diagnostics` sink, and the `AppError` hierarchy out of the box.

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
import { createApp } from "@sunxjs/core";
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
import { createApp, type DiagnosticEvent } from "@sunxjs/core";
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

## Structured Errors: `AppError`

Every framework error thrown by `@sunxjs/core` extends `AppError` with a dedicated subclass (`name` preserves the exact class name).

**Contract: always branch on `instanceof` and typed fields (`phase`, `timeout`, `providerPath`, etc.) — never regex-match human-readable `error.message` text.**

```ts
import { AppError, ShutdownTimeoutError } from "@sunxjs/core";

try {
  await app.close();
} catch (error) {
  if (error instanceof ShutdownTimeoutError) {
    console.error(`Shutdown timed out during "${error.phase}" after ${error.timeout}ms`);
  } else if (error instanceof AppError) {
    console.error(`Core error [${error.name}]:`, error.message);
  }
}
```

### Complete `@sunxjs/core` Error Reference

| Error Class | Meaning |
|---|---|
| `ProviderNotFoundError` | Token is not visible in the requesting module |
| `ProviderRegistrationError` | Invalid provider shape, duplicate registration, unknown override, or lazy startup hook |
| `ModuleDefinitionError` | Invalid module definition, invalid export, or ambiguous import |
| `ModuleCircularDependencyError` | Circular module `imports` |
| `CircularDependencyError` | Circular provider dependency |
| `DependencyMetadataError` | Missing metadata, unsupported version, or `unresolved` constructor parameter |
| `ProviderNotExportedError` | Token exists in an imported module but is not listed in its `exports` |
| `ApplicationStateError` | API called in an invalid application state |
| `LifecycleError` | Lifecycle hook failed (`hook`, `provider`, `cause`) |
| `AppError` | Base error class and wrapper for uncategorized `init()` / `start()` errors |
| `ProviderCreationError` | Class constructor or `useFactory` threw (`providerPath`, `cause`) |
| `ScopeViolationError` | Missing/disposed `ScopeContext` or Singleton depending on Scoped |
| `ShutdownTimeoutError` | `app.close()` exceeded `closeTimeout` (`phase`, `timeout`) |
| `ProviderNotReadyError` | Synchronous `get()` hit an async factory in progress or a Transient provider |
| `InjectionContextError` | `inject()` called outside container-managed class construction |
| `ConfigError` | Config loading, parsing, forbidden key, validation, or `getOrThrow()` failure |

See [Errors, Events & Logs](/en/reference/conventions) for the complete cross-package error hierarchy, event catalog, and logging conventions.

## Next Steps

- Eliminate manual `@Injectable(...)` lists with OXC AST analysis: [Auto DI (Transform)](/en/guide/core/transform)
- Wire structured logging, metrics, and tracing end-to-end: [Reliability & Ops Overview](/en/ops/overview)
