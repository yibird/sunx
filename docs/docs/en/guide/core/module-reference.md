# Module Reference & Discovery

In most application code, declaring dependencies in a constructor is enough and the container wires everything automatically. Two advanced scenarios, however, require controlled, boundary-respecting resolution or metadata scanning:

1. **Module-scoped dynamic resolution**: HTTP routers, queue workers, and command dispatchers must create scopes or resolve target handlers strictly within the declaring module's visibility boundary — never bypassing `exports` to reach another module's private providers.
2. **Zero-instantiation auto-discovery**: when building framework extensions (such as a custom `@CommandHandler()` registry, event-handler scanner, or audit tool), you need to enumerate registered classes at startup **without** instantiating `eager: false` lazy singletons or `scope: "scoped"` request-level classes just to inspect metadata.

`@sunxjs/core` provides `ModuleRef`, the built-in `MODULES` (`ModuleRegistry`) token, and three zero-instantiation discovery helpers for these cases.

## Module Handles: `ModuleRef`

Calling `app.module(ModuleDef)` returns a narrow `ModuleRef` handle bound to that specific module. Unlike root `app.get()` / `app.resolve()`, **`ModuleRef` strictly enforces that module's visibility boundary**: it can only see providers declared locally in that module, providers explicitly listed in `exports` of its imports, and built-in Core tokens.

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

@Injectable()
class BillingLedger {
  // Private implementation: omitted from exports so external modules cannot access it
  record(entry: string) {
    return `recorded:${entry}`;
  }
}

@Injectable(BillingLedger)
class BillingService {
  constructor(private readonly ledger: BillingLedger) {}

  charge(amount: number) {
    return this.ledger.record(String(amount));
  }
}

@Injectable()
class AuditContext {
  readonly traceId = Bun.randomUUIDv7();
}

const BillingModule = defineModule({
  name: "BillingModule",
  providers: [
    BillingLedger, // Private: visible only inside BillingModule
    BillingService, // Public: exposed via exports
    { provide: AuditContext, useClass: AuditContext, scope: "scoped" },
  ],
  exports: [BillingService],
});

const AppModule = defineModule({
  name: "AppModule",
  imports: [BillingModule],
});

await using app = createApp(AppModule);
await app.init();

// Obtain a narrow handle scoped to BillingModule
const billingRef = app.module(BillingModule);

console.log(billingRef.name); // "BillingModule"

// Synchronously read a settled Singleton/Value
const service = billingRef.get(BillingService);
console.log(service.charge(100));

// Asynchronously resolve (supports lazy singletons and async factories)
const resolved = await billingRef.resolve(BillingService);
console.assert(resolved === service);

// Create a job scope inheriting BillingModule's visibility (default kind is "request")
await using scope = billingRef.createScope("job");
const audit = await scope.resolve(AuditContext);
console.log(audit.traceId);

// Contrast: reading an unexported provider from the root throws ProviderNotExportedError
// app.get(BillingLedger); // ❌ ProviderNotExportedError
```

### `ModuleRef` API Summary

| Member | Signature | Behavior & Constraints |
|---|---|---|
| `name` | `readonly string` | Human-readable module name (`name` for object modules, class name for `@Module` classes) |
| `get(token)` | `get<T>(token: InjectionToken<T>): T` | Synchronously reads a settled `Singleton` or `Value` visible to the module; throws on `Scoped`, `Transient`, or pending async factories |
| `resolve(token)` | `resolve<T>(token: InjectionToken<T>): Promise<T>` | Asynchronously resolves a visible `Singleton` or `Value`; throws `ScopeViolationError` for `Scoped` or `Transient` without a scope |
| `createScope(kind?)` | `createScope(kind?: ScopeKind): ScopeContext` | Creates a scope inheriting this module's visibility; `kind` is `"request"`, `"job"`, or `"custom"` (**defaults to `"request"`**) |

:::tip Default `ScopeKind` and State Requirements

`app.createScope()` defaults `kind` to `"custom"`, whereas `ref.createScope()` defaults `kind` to `"request"`. In addition, `app.module(def)` is only valid while the application is `initialized` or `running`; passing a module not present in the compiled graph throws `ModuleDefinitionError`, and calling methods after close throws `ApplicationStateError`.

:::

:::info Module Identity Matters for `app.module(def)`

Sunx indexes modules by object or `@Module` class reference identity. Always pass the **exact same reference** used in `imports` (for example, the same `FeatureModule` class or object returned by `defineModule()`). See [Injection scopes](/en/guide/core/scopes-and-lifecycle) and [Circular dependency](/en/guide/core/circular-dependency) for visibility rules and `ProviderNotExportedError`.

:::

## Built-In Kernel Token: `MODULES` (`ModuleRegistry`)

Infrastructure and extension modules typically do not hold a reference to `app`, yet still need to obtain a `ModuleRef` or enumerate registered class providers. Inject the reserved built-in `MODULES` token (typed as `ModuleRegistry`):

```ts
export interface ClassProviderDescriptor {
  readonly module: ModuleInput; // Module definition reference that declared the provider
  readonly token: InjectionToken; // Registered token (class or custom token)
  readonly ctor: new (...args: never[]) => unknown; // Concrete constructor function
}

export interface ModuleRegistry {
  module(definition: ModuleInput): ModuleRef;
  classProviders(): readonly ClassProviderDescriptor[];
}
```

| Method | Return Type | Notes |
|---|---|---|
| `registry.module(definition)` | `ModuleRef` | Equivalent to `app.module(definition)`; available once compilation finishes during `init()` (including inside `onModuleInit` and `onApplicationBootstrap`) |
| `registry.classProviders()` | `readonly ClassProviderDescriptor[]` | Returns a frozen list of class providers in dependency-graph compilation order (including `eager: false`, `scope: "scoped"`, and `scope: "transient"`) **without instantiating any class** |

:::warning Do Not Treat `MODULES` as a Business-Layer Service Locator

`MODULES` is intended for integration packages (HTTP, Schedule, Queue) and internal framework extensions. Application services should rely on constructor injection; pulling dependencies dynamically through `MODULES` in business code bypasses compile-time graph clarity.

:::

## Zero-Instantiation Auto-Discovery Helpers

`@sunxjs/core` provides three read-only helpers built on top of `ModuleRegistry` (used directly by `@sunxjs/http` for controller and error-filter discovery):

| Function | Parameters | Return Type | Purpose |
|---|---|---|---|
| `findClassProviderModules(source, target, options?)` | `source`: `ModuleRegistry \| readonly ClassProviderDescriptor[]`; `target`: `InjectionToken`; `options?.matchConstructor?: boolean` | `readonly ModuleInput[]` | Finds every unique module declaring the target class provider in compilation order (frozen). Matches `descriptor.token === target` by default; pass `matchConstructor: true` to also match custom tokens registered with `useClass: target` |
| `indexClassProviderModules(source)` | `source`: `ModuleRegistry \| readonly ClassProviderDescriptor[]` | `ReadonlyMap<InjectionToken, readonly ModuleInput[]>` | Builds a single-pass `token → modules[]` read-only index for batch module ownership inference across many classes (controllers, middleware, processors) |
| `readModuleDefinition(input)` | `input`: `ModuleInput` | `ModuleDefinition` | Reads `name`, `imports`, `providers`, and `exports` of either a plain `defineModule()` object or a `@Module`-decorated class without altering identity; throws `ModuleDefinitionError` on invalid input or undecorated classes |

:::info Why `classProviders()` Never Triggers Instantiation

`classProviders()` reads only the compiled `CompiledGraph` descriptors, skipping `useValue`, `useFactory`, `useAlias`, and the internal Core module that has no user `definition`. Even `eager: false`, `scope: "scoped"`, and `scope: "transient"` classes appear in the list without ever invoking their constructors.

:::

## Walkthrough: Zero-Instantiation `@CommandHandler()` Registry

The following complete example combines `MODULES`, `findClassProviderModules`, `indexClassProviderModules`, and `readModuleDefinition` with a standard TC39 decorator and `WeakMap` to build a custom command registry in `onApplicationBootstrap()` — with zero `reflect-metadata` and without instantiating lazy or scoped handlers during startup:

```ts
import {
  createApp,
  findClassProviderModules,
  indexClassProviderModules,
  Injectable,
  Module,
  MODULES,
  readModuleDefinition,
  type InjectionToken,
  type ModuleInput,
  type ModuleRegistry,
  type OnApplicationBootstrap,
} from "@sunxjs/core";

// 1. Store decorator metadata in a WeakMap (no prototype mutation, no reflect-metadata)
const commandMetadata = new WeakMap<Function, string>();

export function CommandHandler(commandName: string) {
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    commandMetadata.set(target, commandName);
    return target;
  };
}

interface CommandEntry {
  readonly module: ModuleInput;
  readonly token: InjectionToken<{ execute(payload: unknown): Promise<unknown> }>;
  readonly ctor: Function;
}

// 2. Scan classProviders during bootstrap to map commandName -> (module, token)
@Injectable(MODULES)
export class CommandBus implements OnApplicationBootstrap {
  private readonly handlers = new Map<string, CommandEntry>();

  constructor(private readonly registry: ModuleRegistry) {}

  onApplicationBootstrap() {
    // Inspect all class providers without instantiating lazy / scoped / transient classes
    const descriptors = this.registry.classProviders();
    // Build a one-pass token -> declaring modules index to avoid O(n²) scans
    const moduleIndex = indexClassProviderModules(descriptors);

    for (const descriptor of descriptors) {
      const commandName = commandMetadata.get(descriptor.ctor);
      if (!commandName) continue;

      if (this.handlers.has(commandName)) {
        throw new Error(`Duplicate command handler registered for "${commandName}".`);
      }

      // Ensure unambiguous ownership (use findClassProviderModules if matching useClass)
      const owners = moduleIndex.get(descriptor.token) ?? [];
      if (owners.length > 1) {
        const names = owners.map((mod) => readModuleDefinition(mod).name ?? String(mod));
        throw new Error(
          `Command "${commandName}" is ambiguously declared in: ${names.join(", ")}.`,
        );
      }

      this.handlers.set(commandName, {
        module: descriptor.module,
        token: descriptor.token as CommandEntry["token"],
        ctor: descriptor.ctor,
      });
    }
  }

  // Query declaring modules for a handler (also matches useClass constructors)
  modulesFor(target: InjectionToken): readonly ModuleInput[] {
    return findClassProviderModules(this.registry, target, { matchConstructor: true });
  }

  // 3. Instantiate the handler lazily inside its declaring module's scope only on execution
  async execute(commandName: string, payload: unknown): Promise<unknown> {
    const entry = this.handlers.get(commandName);
    if (!entry) {
      throw new Error(`Unknown command "${commandName}".`);
    }

    // Respect the declaring module's visibility boundary and auto-dispose scoped resources
    const ref = this.registry.module(entry.module);
    await using scope = ref.createScope("job");
    const handler = await scope.resolve(entry.token);
    return handler.execute(payload);
  }
}

// 4. Scoped command handler: discovered at bootstrap without being instantiated
@Injectable()
class RequestAudit {
  readonly id = Bun.randomUUIDv7();
}

@CommandHandler("invoice.issue")
@Injectable(RequestAudit)
class IssueInvoiceHandler {
  constructor(private readonly audit: RequestAudit) {}

  async execute(payload: unknown) {
    return { auditId: this.audit.id, payload };
  }
}

@Module({
  providers: [
    { provide: RequestAudit, useClass: RequestAudit, scope: "scoped" },
    // Registered as scoped, yet safely discovered by CommandBus.onApplicationBootstrap()
    { provide: IssueInvoiceHandler, useClass: IssueInvoiceHandler, scope: "scoped" },
  ],
})
class BillingModule {}

@Module({
  imports: [BillingModule],
  providers: [CommandBus],
  exports: [CommandBus],
})
class AppModule {}

// 5. Boot the app and dispatch a command
await using app = createApp(AppModule);
await app.init();
await app.start(); // IssueInvoiceHandler has NOT been instantiated yet

const bus = app.get(CommandBus);
console.log(bus.modulesFor(IssueInvoiceHandler).length); // 1
const result = await bus.execute("invoice.issue", { amount: 4200 });
console.log(result);
```

### Reading Any Module Shape with `readModuleDefinition()`

When writing static inspection scripts or plugins that accept either `defineModule({...})` objects or `@Module({...})` classes, call `readModuleDefinition(mod)` to read the fields uniformly without duplicating decorator metadata checks:

```ts
import { readModuleDefinition, type ModuleInput } from "@sunxjs/core";

export function listExportedCount(mod: ModuleInput): number {
  // Returns the decorator options view for @Module classes or the object itself for plain modules
  const definition = readModuleDefinition(mod);
  return definition.exports?.length ?? 0;
}
```

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `ModuleDefinitionError: Module "..." is not part of this application.` | The reference passed to `app.module(def)` differs from the one in `imports` (for example, calling a factory twice) | Reuse the exact same module object/class reference |
| `ProviderNotExportedError` | Calling `ref.get()` / `ref.resolve()` on a private provider owned by an imported module | Add the token to the declaring module's `exports`, or use that module's own `ModuleRef` |
| `findClassProviderModules()` returns `[]` | The provider is registered via `{ provide: TOKEN, useClass: Impl }` and you queried `Impl` | Pass `{ matchConstructor: true }` so `descriptor.ctor` is matched too |
| `ApplicationStateError: The module registry is not available...` | Calling `registry.module()` / `classProviders()` before compilation or after close | Run discovery inside `onModuleInit()` or `onApplicationBootstrap()` |

## Next Steps

- Understand `Singleton`, `Scoped`, and `Transient` boundaries plus captive-dependency guards: [Injection scopes](/en/guide/core/scopes-and-lifecycle)
- Decouple cyclic module or provider dependencies cleanly: [Circular dependency](/en/guide/core/circular-dependency)
- Inspect the full application state machine and lifecycle hook ordering: [Lifecycle events](/en/guide/core/lifecycle-events)
