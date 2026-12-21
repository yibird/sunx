# Modules

Modules are the organizational boundary of a Sunx application. They group related services, controllers, tokens, and external integrations while controlling visibility through explicit `imports` and `exports`.

## Private by default and explicit exports

In Sunx, **every provider declared inside a module is private by default**:

- If `CatsModule` declares `CatsService`, only providers inside `CatsModule` can inject it.
- Even when `AppModule` imports `CatsModule`, it cannot inject `CatsService` unless `CatsModule` explicitly lists it in `exports` (attempting to do so throws `ProviderNotExportedError`).

In contrast, the Core kernel automatically exposes these built-in tokens to **every module** without manual imports:

| Built-in token (runtime value) | TypeScript type | Purpose |
| --- | --- | --- |
| `Config` | `Config` (subclasses also register their own token) | Access strongly typed application configuration |
| `LOGGER` | `Logger` | Application-level structured logger |
| `EVENT_BUS` | `EventBus` | Application-level typed event bus |
| `APPLICATION_LIFECYCLE` | `ApplicationLifecycle` | Read shutdown `signal` and register `onReady` callbacks |
| `MODULES` | `ModuleRegistry` | Read-only module registry used by framework integration packages |

## `@Module` vs `defineModule`

Sunx supports two equivalent ways to define a module — the `@Module(...)` class decorator and the `defineModule(...)` helper:

```ts
// Option 1: @Module decorator (class reference is identity; class name is used in diagnostics)
import { Module } from "@sunxjs/core";
import { CatsController } from "./cats.controller.ts";
import { CatsService } from "./cats.service.ts";

@Module({
  providers: [CatsService, CatsController],
  exports: [CatsService],
})
export class CatsModule {}
```

```ts
// Option 2: defineModule (object reference is identity; pass name for clearer diagnostics)
import { defineModule } from "@sunxjs/core";
import { CatsController } from "./cats.controller.ts";
import { CatsService } from "./cats.service.ts";

export const CatsModule = defineModule({
  name: "CatsModule",
  providers: [CatsService, CatsController],
  exports: [CatsService],
});
```

| Feature | `@Module(options)` | `defineModule(definition)` |
| --- | --- | --- |
| Module identity (deduplication) | Class constructor reference | Returned object reference |
| Diagnostic name | Automatically uses the class name | Optional explicit `name` field |
| Supported fields | `imports`, `providers`, `exports` | `name`, `imports`, `providers`, `exports` |
| Compile-time validation | Enforced via `CheckedModule<O>` | Enforced via `CheckedModule<T>` |

:::info Compile-time `CheckedModule` validation

Both `@Module` and `defineModule` apply `CheckedModule<T>` at the type level with zero runtime cost. It validates every `TypedToken` and class token inside `providers`:

- `useValue` matches the `provide` token's value type
- `useClass` produces an instance assignable to the `provide` token
- `useFactory` returns a value (supporting `Awaited<Result>`) assignable to the `provide` token
- `useAlias` points to a target token assignable to the `provide` token

Any mismatch surfaces immediately as a TypeScript error instead of failing later at runtime.

:::

## Feature modules, shared modules, and re-exporting

### Feature modules

Organize domain logic into dedicated feature modules (such as `CatsModule`) and assemble them in your root `AppModule`:

```ts
// src/cats/cats.module.ts
import { Module } from "@sunxjs/core";
import { CatsController } from "./cats.controller.ts";
import { CatsService } from "./cats.service.ts";

@Module({
  providers: [CatsService, CatsController],
  // Export only services meant for other modules; controllers usually stay private
  exports: [CatsService],
})
export class CatsModule {}
```

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { CatsModule } from "./cats/cats.module.ts";

@Module({
  imports: [HttpModule.forRoot(), CatsModule],
})
export class AppModule {}
```

### Shared modules

Because modules are deduplicated by class reference (or object reference), when multiple feature modules import the same `SharedModule`, the container compiles it **once** and shares its singleton instances:

```ts
// src/shared/shared.module.ts
import { createToken, Module } from "@sunxjs/core";

export const APP_CLOCK = createToken<{ now(): number }>("app:clock");

@Module({
  providers: [{ provide: APP_CLOCK, useValue: { now: () => Date.now() } }],
  exports: [APP_CLOCK],
})
export class SharedModule {}
```

### Module re-exporting

A module can list an **imported module** directly inside `exports` to re-export that module's entire export surface to upstream consumers:

```ts
// src/core/core.module.ts
import { Module } from "@sunxjs/core";
import { SharedModule } from "../shared/shared.module.ts";

@Module({
  imports: [SharedModule],
  // Re-export SharedModule wholesale so importers of CoreModule get APP_CLOCK automatically
  exports: [SharedModule],
})
export class CoreModule {}
```

:::warning Avoiding export ambiguity

If module A imports modules B and C, both export **different provider instances** for the same token, and module A does not declare that token locally, compilation fails loudly instead of silently picking one. Local declarations always take precedence over imported bindings.

:::

## Dynamic module preview: `forRoot()` and `forRootAsync()`

When a module accepts configuration (ports, prefixes, connection strings, or options read asynchronously from `Config`), Sunx follows the `forRoot(options)` / `forRootAsync(options)` convention returning a `DynamicModule` (such as `HttpModule.forRoot({ prefix: "/api" })`):

```ts
// Configure a dynamic module asynchronously from container dependencies
import { Config, Module } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";

@Module({
  imports: [
    HttpModule.forRootAsync({
      // Declare dependencies needed by useFactory (such as the built-in Config)
      inject: [Config],
      useFactory: (config) => ({
        prefix: config.get("http.prefix") ?? "/api",
      }),
    }),
  ],
})
export class AppModule {}
```

`DynamicModule` also supports `rootToken` to guarantee that a singleton root binding (such as `HttpServer`) is registered only once per application graph. Continue to [Dynamic Modules](/en/guide/core/dynamic-modules) and [Module Visibility & Boundaries](/en/guide/core/modules-and-di) for the full guide.
