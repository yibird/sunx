# Providers

Providers are the fundamental building blocks managed by the Sunx dependency injection (DI) container — services, repositories, controllers, configuration objects, and factory-created clients are all providers.

## Why Sunx avoids `reflect-metadata`

Legacy TypeScript DI frameworks rely on `experimentalDecorators`, `emitDecoratorMetadata`, and `reflect-metadata` to inspect constructor parameter types at runtime. Sunx deliberately omits that stack:

- **Standards aligned**: uses TC39 Stage 3 standard decorators with zero legacy compiler flags.
- **No hidden global state**: every dependency edge is explicit and statically inspectable without global metadata registries.
- **Single-file binary friendly**: works cleanly with `bun build --compile` without losing metadata to type erasure.

## Three dependency declaration mechanisms

Sunx offers three complementary ways to declare dependencies. You can pick one convention or mix them within the same codebase.

### 1. Build/preload AST inference: `@sunxjs/transform` (Recommended)

The officially recommended way to declare dependencies: enable `@sunxjs/transform` so constructor type annotations drive injection directly without repeating `@Injectable(...)` token lists. It parses the AST during preload or bundling and attaches `Symbol.for("sunx:deps")` metadata. For non-class tokens such as interfaces or third-party clients, annotate parameters with `Injected<typeof TOKEN>` (erased at runtime):

```toml
# bunfig.toml
preload = ["@sunxjs/transform/preload"]

[test]
preload = ["@sunxjs/transform/preload"]
```

```ts
// src/cats.service.ts (no @Injectable needed)
import { LOGGER, type Injected } from "@sunxjs/core";
import { CATS_REPOSITORY } from "./tokens.ts";

export class CatsService {
  // Class tokens use their class type; non-class tokens use Injected<typeof TOKEN>
  constructor(
    private readonly repo: Injected<typeof CATS_REPOSITORY>,
    private readonly logger: Injected<typeof LOGGER>,
  ) {}
}
```

See [Automatic DI (Transform)](/en/guide/core/transform) for preload setup and the `createTransformPlugin` bundler plugin.

### 2. Explicit declaration: `@Injectable(...)` or `static readonly inject`

For a zero-build setup, pass runtime tokens to `@Injectable(...)` in constructor parameter order, or declare `static readonly inject` (a `static get inject()` getter also works to avoid ESM TDZ issues):

```ts
// src/cats.service.ts
import { createToken, Injectable, LOGGER, type Logger } from "@sunxjs/core";

export interface CatsRepository {
  findAll(): Promise<string[]>;
}
export interface CacheClient {
  get(key: string): Promise<string | null>;
}

export const CATS_REPOSITORY = createToken<CatsRepository>("cats:repo");
export const CACHE = createToken<CacheClient>("cats:cache");

// Option 2A: decorator form (argument order matches constructor parameters)
@Injectable(CATS_REPOSITORY, LOGGER)
export class CatsService {
  constructor(
    private readonly repo: CatsRepository,
    private readonly logger: Logger,
  ) {}

  async list(): Promise<string[]> {
    this.logger.info("Listing cats");
    return this.repo.findAll();
  }
}

// Option 2B: equivalent static property (no decorator needed)
export class CatsSummaryService {
  static readonly inject = [CATS_REPOSITORY, LOGGER] as const;

  constructor(
    private readonly repo: CatsRepository,
    private readonly logger: Logger,
  ) {}
}
```

:::info Where to declare optional dependencies

`@Injectable(...)` and `static inject` **only accept** runtime `InjectionToken` values (classes, symbols, or strings). To mark a dependency as optional (resolving to `undefined` when absent), use `{ token, optional: true }` inside a provider object's `inject` array:

```ts
// Inside a module's providers array
{
  provide: CatsService,
  useClass: CatsService,
  // Resolves the second parameter to undefined when CACHE is not visible (creation errors still throw)
  inject: [CATS_REPOSITORY, { token: CACHE, optional: true }],
}
```

:::

### 3. Synchronous construction escape hatch: `inject(TOKEN)`

`inject(token)` lets you synchronously read a token visible to the current module from inside a **class constructor body or field initializer**. It accepts a single argument `token`:

```ts
// src/cats.service.ts
import { inject, Injectable, LOGGER } from "@sunxjs/core";
import { CATS_REPOSITORY } from "./tokens.ts";

// Still annotate @Injectable() to signal zero declared constructor parameters
@Injectable()
export class CatsService {
  // Valid only while the container synchronously constructs this instance
  private readonly repo = inject(CATS_REPOSITORY);
  private readonly logger = inject(LOGGER);

  list() {
    this.logger.info("Listing cats via field inject");
    return this.repo.findAll();
  }
}
```

:::warning Important limitations of `inject()`

- **Excluded from the compile-time dependency graph**: dependencies fetched via `inject()` skip startup visibility, scope-violation, and circular-dependency checks.
- **Strict timing constraint**: works **only** during synchronous class construction; calling it in factories, async callbacks, route handlers, or regular methods throws `InjectionContextError`.
- **Context restrictions**: cannot resolve async creations, transients, or scoped bindings when no matching scope context is active.

Prefer constructor injection (`@Injectable(...)`, `static inject`, or `@sunxjs/transform`) for application code; reserve `inject()` for escape-hatch scenarios like base classes or fixed constructor signatures.

:::

## Typed non-class tokens with `createToken<T>`

Interfaces and function types are erased at runtime and cannot act as DI tokens. Call `createToken<T>(description)` to create a unique `Symbol` branded as `TypedToken<T>`:

```ts
// src/tokens.ts
import { createToken } from "@sunxjs/core";

export interface CatsRepository {
  findAll(): Promise<string[]>;
}

// Unique runtime Symbol; description is used only in errors and diagnostics
export const CATS_REPOSITORY = createToken<CatsRepository>("cats:repo");
```

:::tip Identical descriptions create distinct tokens

Every call to `createToken("cats:repo")` produces a brand-new `Symbol`. Export a single shared constant from a module rather than calling `createToken` with the same description in multiple files.

:::

## Overview of the 4 provider forms

Inside a module's `providers` array, besides passing a class constructor shorthand, Sunx supports four provider object forms (defaulting to `scope: "singleton"` and `eager: true`):

| Form | Example | Best suited for |
| --- | --- | --- |
| **Class** (shorthand / `useClass`) | `CatsService` or `{ provide: CATS_REPOSITORY, useClass: MemoryCatsRepository, inject?, scope?, eager? }` | Regular services, controllers, or binding an abstract token to a concrete class |
| **Value** (`useValue`) | `{ provide: CATS_CONFIG, useValue: { maxItems: 100 } }` | Constants, static configuration, pre-built external objects, or test doubles |
| **Factory** (`useFactory` / `provideFactory`) | `provideFactory({ provide: CLIENT, inject: [Config], useFactory: (cfg) => createClient(cfg) })` | Dynamic creation, async initialization (returning a `Promise`), or `{ token, optional: true }` |
| **Alias** (`useAlias`) | `{ provide: LEGACY_REPO, useAlias: CATS_REPOSITORY }` | Forwarding a token to an existing provider without instantiating a copy (inherits target scope) |

:::tip Zero-overhead typing with `provideFactory`

Importing `provideFactory(...)` from `@sunxjs/core` infers `useFactory` parameter types directly from the `inject` tuple (turning optional entries into `T | undefined`) and checks the return type against `provide` with zero runtime overhead.

:::

### 1. Class (shorthand / `useClass`)

**When to use**: regular services and controllers, or binding an abstract token to a concrete implementation class (and optionally overriding `inject`, `scope`, or `eager`).

```ts
// src/cats.module.ts
import { defineModule, Injectable } from "@sunxjs/core";
import { CATS_REPOSITORY, CatsService, type CatsRepository } from "./cats.service.ts";

@Injectable()
export class MemoryCatsRepository implements CatsRepository {
  async findAll(): Promise<string[]> {
    return ["Milo", "Luna"];
  }
}

export const CatsModule = defineModule({
  name: "CatsModule",
  providers: [
    // Class shorthand: equivalent to { provide: CatsService, useClass: CatsService }
    CatsService,
    // Object form: bind an abstract token to a concrete implementation
    {
      provide: CATS_REPOSITORY,
      useClass: MemoryCatsRepository,
      scope: "singleton", // Optional: "singleton" (default) | "scoped" | "transient"
      eager: true, // Default true; eager: false is only valid for singletons
    },
  ],
  exports: [CatsService],
});
```

### 2. Value (`useValue`)

**When to use**: static configuration objects, constants, pre-built external clients, or test doubles. The container never calls `new` on the value and never disposes it on `app.close()`.

```ts
// src/cats.config.ts
import { createToken, defineModule } from "@sunxjs/core";

export interface CatsConfig {
  readonly maxItems: number;
}

export const CATS_CONFIG = createToken<CatsConfig>("cats:config");

export const CatsConfigModule = defineModule({
  name: "CatsConfigModule",
  providers: [
    {
      provide: CATS_CONFIG,
      useValue: { maxItems: 100 },
    },
  ],
  exports: [CATS_CONFIG],
});
```

### 3. Factory (`useFactory` / `provideFactory`)

**When to use**: dynamic creation logic, reading other dependencies/config, wrapping third-party SDK setup, async initialization (returning a `Promise`), or declaring optional dependencies via `{ token, optional: true }`.

```ts
// src/cats.client.ts
import { createToken, defineModule, provideFactory } from "@sunxjs/core";
import { CACHE } from "./cats.service.ts";
import { CATS_CONFIG } from "./cats.config.ts";

export interface CatsClient {
  fetchList(): Promise<string[]>;
}

export const CATS_CLIENT = createToken<CatsClient>("cats:client");

export const CatsClientModule = defineModule({
  name: "CatsClientModule",
  providers: [
    provideFactory({
      provide: CATS_CLIENT,
      inject: [
        CATS_CONFIG,
        { token: CACHE, optional: true }, // Inferred as CacheClient | undefined
      ],
      // Async factories are also supported: async (config, cache) => { ... }
      useFactory: (config, cache) => ({
        async fetchList() {
          const cached = await cache?.get("cats:all");
          if (cached) return JSON.parse(cached) as string[];
          return [`limit:${config.maxItems}`];
        },
      }),
    }),
  ],
  exports: [CATS_CLIENT],
});
```

### 4. Alias (`useAlias`)

**When to use**: forwarding a legacy token to an existing provider, or exposing the same class instance under both its concrete class token and an abstract token. Unlike `useClass`, `useAlias` **never creates a second instance** and inherits the target's scope.

```ts
// src/cats.alias.ts
import { createToken, defineModule } from "@sunxjs/core";
import { CATS_REPOSITORY, type CatsRepository } from "./cats.service.ts";
import { MemoryCatsRepository } from "./cats.module.ts";

export const LEGACY_CATS_REPOSITORY = createToken<CatsRepository>("cats:legacy-repo");

export const CatsAliasModule = defineModule({
  name: "CatsAliasModule",
  providers: [
    { provide: CATS_REPOSITORY, useClass: MemoryCatsRepository },
    // Reuses the same instance without constructing a copy
    { provide: LEGACY_CATS_REPOSITORY, useAlias: CATS_REPOSITORY },
  ],
  exports: [CATS_REPOSITORY, LEGACY_CATS_REPOSITORY],
});
```

For advanced details (compile-time checks, resource ownership, test overrides), `eager: false` lazy singletons, and scope semantics (`singleton` / `scoped` / `transient`), continue to [Custom Providers](/en/guide/core/custom-providers) and [Injection Scopes](/en/guide/core/scopes-and-lifecycle).
