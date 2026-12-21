# Custom Providers

For most feature code, listing a bare class in `providers: [OrderService]` is all you need. When you need to bind an **interface abstraction, pre-built external client, configuration constant, asynchronously initialized SDK, optional plugin**, or alias an abstract token to an existing class without creating a second instance, use the full `Provider<T>` object forms provided by `@sunxjs/core`.

For module encapsulation boundaries, default privacy, and dependency declaration precedence, see [Module boundaries](/en/guide/core/modules-and-di) first.

## Overview of All Four `Provider<T>` Forms

`Provider<T>` is a discriminated union of four mutually exclusive object shapes. During `app.init()`, the compiler validates every entry: **exactly one of `useValue`, `useClass`, `useFactory`, or `useAlias` must be specified**, and invalid field combinations fail fast with `ProviderRegistrationError`.

| Kind | Required Fields | Optional Fields | Created By | Lifecycle Hooks / Auto-Dispose? | Typical Use Case |
| --- | --- | --- | --- | --- | --- |
| `ValueProvider<T>` | `provide`, `useValue` | None (`scope`/`eager`/`inject` rejected) | External caller | No (externally owned) | Constants, pre-built clients, test fakes |
| `ClassProvider<T>` | `provide`, `useClass` | `inject`, `scope`, `eager` | Container | Yes (hooks on `singleton` only) | Binding an abstract token to a class, overriding deps |
| `FactoryProvider<T>` | `provide`, `useFactory` | `inject`, `scope`, `eager` | Container (`async` supported) | Yes (hooks on `singleton` only) | Async handshakes, third-party SDKs, conditional setup |
| `AliasProvider<T>` | `provide`, `useAlias` | None (inherits target `scope`) | Target provider | Follows target provider | Forwarding an abstract token to an existing singleton |

### 1. `ValueProvider` (`useValue`)

Binds an existing object, function, or primitive directly to a token. The container never invokes `new` and never wraps the reference:

```ts
import { createToken, defineModule } from "@sunxjs/core";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
}

export const RETRY_POLICY = createToken<RetryPolicy>("http:retry-policy");
export const SERVICE_REGION = createToken<string>("app:region");

export const ConfigValuesModule = defineModule({
  name: "ConfigValuesModule",
  providers: [
    // Exposes the exact reference; no container instantiation occurs
    { provide: SERVICE_REGION, useValue: "us-east-1" },
    {
      provide: RETRY_POLICY,
      useValue: Object.freeze({ maxAttempts: 3, baseDelayMs: 200 }),
    },
  ],
  exports: [SERVICE_REGION, RETRY_POLICY],
});
```

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | Yes | Class constructor, `TypedToken<T>`, plain `symbol`, or `string` |
| `useValue` | `T` | Yes | External value reference exposed directly (`undefined`, `null`, primitives, or objects) |

### 2. `ClassProvider` (`useClass`)

Instructs the container to construct the specified class with `new`. Bare class shorthand (`providers: [OrderService]`) is identical to `{ provide: OrderService, useClass: OrderService }`. Use the object form when binding an abstract token to a concrete class, swapping implementations, or overriding `scope`, `eager`, or `inject`:

```ts
import { createToken, defineModule } from "@sunxjs/core";
import { AppConfig } from "./config.ts";

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
}

export const CACHE_STORE = createToken<CacheStore>("cache:store");

class MemoryCacheStore implements CacheStore {
  private readonly data = new Map<string, string>();
  constructor(private readonly config: AppConfig) {}

  async get(key: string) {
    return this.data.get(`${this.config.values.cache.namespace}:${key}`) ?? null;
  }

  async set(key: string, value: string) {
    this.data.set(`${this.config.values.cache.namespace}:${key}`, value);
  }
}

export const CacheModule = defineModule({
  name: "CacheModule",
  providers: [
    {
      provide: CACHE_STORE,
      useClass: MemoryCacheStore,
      // Provider-level inject has highest precedence (overrides @Injectable / static inject / Transform)
      inject: [AppConfig],
      scope: "singleton", // Optional: "singleton" (default) | "scoped" | "transient"
      eager: true, // Default true; false applies only to singletons and defers creation until first resolve
    },
  ],
  exports: [CACHE_STORE],
});
```

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | Yes | — | Token being registered |
| `useClass` | `Constructor<T>` | Yes | — | Must be a constructible class (`[[Construct]]`) |
| `inject` | `readonly ProviderDependency[]` | No | Class metadata | Positional dependency tokens (supports `{ token, optional: true }`); length must be >= `useClass.length` |
| `scope` | `ProviderScope` | No | `"singleton"` | Reuse boundary: `"singleton"`, `"scoped"`, or `"transient"` |
| `eager` | `boolean` | No | `true` | `singleton` only; `false` defers creation until first resolution and disallows startup hooks |

:::warning `eager: false` cannot be combined with non-singleton scopes or startup hooks

Passing `eager` on a `scoped` or `transient` provider, or implementing `onModuleInit`, `onApplicationBootstrap`, or `onApplicationReady` on a lazy (`eager: false`) `useClass` provider, fails during `app.init()` with `ProviderRegistrationError`.

:::

### 3. `FactoryProvider` (`useFactory`) and `provideFactory()`

Use `FactoryProvider` when construction needs **conditional branching, third-party SDK setup, combining multiple dependencies into a plain object, or asynchronous handshakes**. Factory functions do **not** run inside the synchronous `inject()` context; declare every dependency explicitly in `inject`.

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | Yes | — | Token being registered |
| `useFactory` | `(...deps: any[]) => T \| Promise<T>` | Yes | — | Sync or async factory; returned Promises are awaited only for factory providers |
| `inject` | `readonly ProviderDependency[]` | No | `[]` | Positional dependencies passed to the factory; length must be >= `useFactory.length` |
| `scope` | `ProviderScope` | No | `"singleton"` | Reuse boundary |
| `eager` | `boolean` | No | `true` | `singleton` only; see [Async providers](/en/guide/core/async-providers) for async factory behavior |

Plain object literals `{ provide, inject, useFactory }` cannot automatically infer `useFactory` parameter types from `inject`. Prefer the zero-overhead **`provideFactory()`** helper: at runtime it simply returns its argument (`return provider`), while at compile time it infers every parameter type (including `| undefined` for optional dependencies) and checks the return type:

```ts
import { createToken, defineModule, LOGGER, provideFactory, type Logger } from "@sunxjs/core";
import { AppConfig } from "./config.ts";

export interface HttpClient {
  request(path: string): Promise<Response>;
}

export interface MetricsCollector {
  recordLatency(path: string, ms: number): void;
}

export const HTTP_CLIENT = createToken<HttpClient>("http:client");
export const METRICS = createToken<MetricsCollector>("observability:metrics");

export const HttpClientModule = defineModule({
  name: "HttpClientModule",
  providers: [
    // Zero runtime overhead: (config, logger, metrics) are inferred automatically
    provideFactory({
      provide: HTTP_CLIENT,
      inject: [
        AppConfig,
        LOGGER,
        { token: METRICS, optional: true }, // Inferred as MetricsCollector | undefined
      ],
      useFactory: (config, logger, metrics) => {
        const baseUrl = config.values.http.prefix;
        return {
          async request(path: string) {
            const startedAt = performance.now();
            const res = await fetch(`${baseUrl}${path}`);
            const costMs = performance.now() - startedAt;
            // metrics may be undefined; enforced by TypeScript
            metrics?.recordLatency(path, costMs);
            logger.debug("Upstream request finished", { path, costMs, status: res.status });
            return res;
          },
        };
      },
    }),
  ],
  exports: [HTTP_CLIENT],
});
```

:::tip When to use an async `useFactory`

When a factory returns `Promise<T>` (for example opening a database pool or fetching JWKS keys), `eager: true` (default) awaits it in dependency order during `app.init()` and automatically rolls back already-created resources on failure. See [Async providers](/en/guide/core/async-providers).

:::

### 4. `AliasProvider` (`useAlias`)

When the same class must be exposed under both its **concrete class token** and an **abstract interface token**, avoid writing `{ provide: PAYMENT_GATEWAY, useClass: StripeGateway }` — that constructs **two** separate `StripeGateway` instances. Use `useAlias` instead:

```ts
import { createToken, defineModule, Injectable } from "@sunxjs/core";

export interface PaymentGateway {
  charge(amountCents: number): Promise<string>;
}

export const PAYMENT_GATEWAY = createToken<PaymentGateway>("payment:gateway");

@Injectable()
export class StripeGateway implements PaymentGateway {
  async charge(amountCents: number) {
    return `stripe_${amountCents}`;
  }
}

export const PaymentModule = defineModule({
  name: "PaymentModule",
  providers: [
    // Constructs exactly one StripeGateway instance
    StripeGateway,
    // Forwards the abstract token to StripeGateway; never instantiates twice and inherits effective scope
    { provide: PAYMENT_GATEWAY, useAlias: StripeGateway },
  ],
  exports: [PAYMENT_GATEWAY],
});
```

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `provide` | `InjectionToken<T>` | Yes | Alias token being registered |
| `useAlias` | `InjectionToken<T>` | Yes | Target token (must be visible in this module); self-cycles or alias cycles throw `CircularDependencyError` |

:::info Scope inheritance semantics

`AliasProvider` does not accept `scope`, `eager`, or `inject`. At compile time it recursively inherits the target provider's effective scope, so an alias pointing to a `scoped` provider is treated as `scoped` by captive-dependency checks.

:::

## Typed Tokens & Compile-Time `CheckedModule` Validation

At runtime, `createToken<T>(description)` simply creates a plain `Symbol(description)`. **Two calls with the same description always produce distinct tokens**, eliminating string key collisions:

```ts
import { createToken } from "@sunxjs/core";

export interface Clock {
  now(): Date;
}

export const CLOCK = createToken<Clock>("app:clock");
export const CLOCK_DUPLICATE = createToken<Clock>("app:clock");
// CLOCK === CLOCK_DUPLICATE is false
```

At compile time, `createToken<T>()` returns a branded `TypedToken<T>`. Both `defineModule()` and `@Module()` validate their `providers` array through `CheckedModule<T>`, catching mismatches for typed tokens (`TypedToken` or class constructors) directly in **`tsc` before you ever run `app.init()`**:

| Provider Form | `CheckedModule` Type Check |
| --- | --- |
| `useValue` | `Value` must be assignable to the token's value type |
| `useClass` | Constructed `Instance` must be assignable to the token's value type |
| `useFactory` | `Awaited<Result>` must be assignable to the token's value type (handles sync & `Promise<T>`) |
| `useAlias` | Resolved type of the alias target token must be assignable to the `provide` token's value type |

```ts
import { createToken, defineModule } from "@sunxjs/core";

const PORT = createToken<number>("http:port");
const LABEL = createToken<string>("http:label");

defineModule({
  providers: [
    // ✅ Valid: number matches TypedToken<number>
    { provide: PORT, useValue: 3000 },

    // ❌ tsc error: string is not assignable to number
    // { provide: PORT, useValue: "3000" },

    // ❌ tsc error: Awaited<Promise<number>> is not assignable to string
    // { provide: LABEL, useFactory: async () => 3000 },

    // ❌ tsc error: alias target PORT (number) is not assignable to LABEL (string)
    // { provide: LABEL, useAlias: PORT },
  ],
});
```

## Optional Dependencies: `{ token, optional: true }`

When an integration or cross-cutting capability (such as metrics, audit hooks, or an optional cache) may not exist in every deployment topology, use an `OptionalDependency<T>` object `{ token, optional: true }` inside a provider-level `inject` array:

```ts
import { createToken, defineModule, provideFactory } from "@sunxjs/core";

export interface Telemetry {
  track(event: string): void;
}

export const TELEMETRY = createToken<Telemetry>("app:telemetry");
export const ORDER_PROCESSOR = createToken<{ process(id: string): void }>("orders:processor");

export const OrdersModule = defineModule({
  name: "OrdersModule",
  providers: [
    provideFactory({
      provide: ORDER_PROCESSOR,
      // Resolves to undefined when TELEMETRY is not visible (unregistered or not exported)
      inject: [{ token: TELEMETRY, optional: true }],
      useFactory: (telemetry) => ({
        process(id: string) {
          telemetry?.track(`order.processed:${id}`);
        },
      }),
    }),
  ],
  exports: [ORDER_PROCESSOR],
});
```

:::warning Key semantics: missing yields `undefined`, creation errors still propagate

- **Only invisibility falls back to `undefined`**: when lookup throws `ProviderNotFoundError` or `ProviderNotExportedError`, the slot becomes `undefined` (and the `mocker` fallback is not invoked).
- **Creation failures are never swallowed**: if `TELEMETRY` is visible and registered but its constructor or `useFactory` throws, `app.init()` still fails with `ProviderCreationError`.
- **Cycle and scope checks still apply**: visible optional dependencies participate in the compiled dependency graph like any other edge.

:::

## Resource Ownership: `useValue` vs `useClass` / `useFactory`

Knowing who owns a resource prevents double-closing shared pools or leaking handles:

| Owner | Provider Form | Lifecycle Hooks Invoked? | Auto-Disposed by Container? |
| --- | --- | --- | --- |
| **External caller** | `useValue` | No | **No** (caller remains responsible for cleanup) |
| **Container** | `useClass`, `useFactory` | Yes (`singleton` only) | **Yes** (if instance exposes a supported disposer) |

For container-owned instances, teardown (`app.close()`, `scope.dispose()`, or startup rollback) inspects and invokes **only the highest-priority** disposer method present (never twice):

1. `dispose()` (recommended; implements `Disposable`)
2. `[Symbol.asyncDispose]()`
3. `[Symbol.dispose]()`

```ts
import { createToken, defineModule, provideFactory, type Disposable } from "@sunxjs/core";

export interface Pool extends Disposable {
  query(sql: string): Promise<unknown[]>;
}

export const DB_POOL = createToken<Pool>("db:pool");

// Case A: Created by the container via useFactory → app.close() calls pool.dispose()
export const ManagedDbModule = defineModule({
  name: "ManagedDbModule",
  providers: [
    provideFactory({
      provide: DB_POOL,
      useFactory: async () => {
        const pool = await openPool();
        return pool; // Implements dispose(), so it is tracked as container-owned
      },
    }),
  ],
  exports: [DB_POOL],
});

// Case B: Externally created pool passed via useValue → app.close() NEVER disposes it
export function createExternalDbModule(externalPool: Pool) {
  return defineModule({
    name: "ExternalDbModule",
    providers: [{ provide: DB_POOL, useValue: externalPool }],
    exports: [DB_POOL],
  });
}
```

:::info Why doesn't `useValue` auto-dispose?

`useValue` is commonly used to share a pre-warmed client across multiple `Application` instances or reuse a test double across suites. Auto-disposing an external reference during `app.close()` would break the caller's ownership contract.

:::

## Exporting Custom Tokens & Overriding in Tests

Just like classes, custom tokens are **private to their declaring module by default**. List them in `exports` so importing modules can inject them. In tests, replace any token at its **original declaration site** with `createApp(..., { overrides })` or `@sunxjs/testing`'s `Test.createTestingModule()` without cloning the module tree:

```ts
import { createApp } from "@sunxjs/core";
import { Test } from "@sunxjs/testing";
import { RootModule } from "./app.module.ts";
import { PAYMENT_GATEWAY, type PaymentGateway } from "./payment.module.ts";

const fakeGateway: PaymentGateway = {
  async charge() {
    return "tx_mock_001";
  },
};

// Option 1: @sunxjs/core createApp(..., { overrides })
const app = createApp(RootModule, {
  overrides: [
    // Scoped to this Application instance only; unknown or duplicate tokens throw ProviderRegistrationError
    { provide: PAYMENT_GATEWAY, useValue: fakeGateway },
  ],
});
await app.init();

// Option 2: @sunxjs/testing fluent override API (supports useValue / useClass / useFactory / useAlias)
const testApp = await Test.createTestingModule(RootModule)
  .overrideProvider(PAYMENT_GATEWAY)
  .useValue(fakeGateway)
  .compile();
```

## Next Steps

- Learn async factories, concurrency deduplication, lazy loading, and startup rollback: [Async providers](/en/guide/core/async-providers)
- Review module encapsulation, visibility tables, and dependency precedence: [Module boundaries](/en/guide/core/modules-and-di)
- Explore `singleton`, `scoped`, and `transient` reuse and teardown order: [Injection scopes](/en/guide/core/scopes-and-lifecycle)
