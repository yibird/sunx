# Providers

Providers are the fundamental building blocks managed by the Sunx dependency injection (DI) container — services, repositories, controllers, configuration objects, and factory-created clients are all providers.

## Why Sunx avoids `reflect-metadata`

Legacy TypeScript DI frameworks rely on `experimentalDecorators`, `emitDecoratorMetadata`, and `reflect-metadata` to inspect constructor parameter types at runtime. Sunx deliberately omits that stack:

- **Standards aligned**: uses TC39 Stage 3 standard decorators with zero legacy compiler flags.
- **No hidden global state**: every dependency edge is explicit and statically inspectable without global metadata registries.
- **Single-file binary friendly**: works cleanly with `bun build --compile` without losing metadata to type erasure.

## Three dependency declaration mechanisms

Sunx offers three complementary ways to declare dependencies. You can pick one convention or mix them within the same codebase.

### 1. Explicit declaration: `@Injectable(...)` or `static readonly inject`

The recommended zero-build approach: pass runtime tokens to `@Injectable(...)` in constructor parameter order, or declare `static readonly inject` (a `static get inject()` getter also works to avoid ESM TDZ issues).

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

// Option 1A: decorator form (argument order matches constructor parameters)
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

// Option 1B: equivalent static property (no decorator needed)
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

### 2. Build/preload AST inference: `@sunxjs/transform`

If you prefer omitting `@Injectable(...)` lists and letting constructor annotations drive injection, enable `@sunxjs/transform`. It parses the AST during preload or bundling and attaches `Symbol.for("sunx:deps")` metadata. For non-class tokens such as interfaces or third-party clients, annotate parameters with `Injected<typeof TOKEN>` (erased at runtime):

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

## Overview of the 4 provider recipes

Inside a module's `providers` array, besides passing a class constructor shorthand, Sunx supports four provider object recipes (defaulting to `scope: "singleton"` and `eager: true`):

| Recipe | Example | Best suited for |
| --- | --- | --- |
| **Class** (shorthand / `useClass`) | `CatsService` or `{ provide: CATS_REPOSITORY, useClass: MemoryCatsRepository, inject?, scope?, eager? }` | Regular services, controllers, or binding an abstract token to a concrete class |
| **Value** (`useValue`) | `{ provide: CATS_CONFIG, useValue: { maxItems: 100 } }` | Constants, static configuration, pre-built external objects, or test doubles |
| **Factory** (`useFactory` / `provideFactory`) | `provideFactory({ provide: CLIENT, inject: [Config], useFactory: (cfg) => createClient(cfg) })` | Dynamic creation, async initialization (returning a `Promise`), or `{ token, optional: true }` |
| **Alias** (`useAlias`) | `{ provide: LEGACY_REPO, useAlias: CATS_REPOSITORY }` | Forwarding a token to an existing provider without instantiating a copy (inherits target scope) |

:::tip Zero-overhead typing with `provideFactory`

Importing `provideFactory(...)` from `@sunxjs/core` infers `useFactory` parameter types directly from the `inject` tuple (turning optional entries into `T | undefined`) and checks the return type against `provide` with zero runtime overhead.

:::

For full examples, `eager: false` lazy singletons, and scope semantics (`singleton` / `scoped` / `transient`), continue to [Custom Providers](/en/guide/core/custom-providers) and [Injection Scopes](/en/guide/core/scopes-and-lifecycle).
