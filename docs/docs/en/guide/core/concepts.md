# Core Concepts

When you first open a Sunx codebase, you will encounter terms like **Module**, **Provider**, **Token**, **Scope**, **Lifecycle**, and **DynamicModule**. They sound formal, but every single one exists to solve one practical problem: **as a backend grows, how do we keep code cleanly separated, dependencies predictable, startup ordered, and shutdown safe?**

This page skips abstract theory and walks you through all **6 core concepts** in plain English, paired with small runnable demos for every tricky scenario.

---

## Concept Relationship Overview

Think of a Sunx application like a well-run **restaurant**:

```text
Application (the entire restaurant)
├── Module (departments: Kitchen, Cashier, Delivery)
│    ├── Provider (staff & equipment inside a department: chefs, ovens, POS)
│    ├── Token (the claim ticket used to request a specific provider)
│    └── exports (the serving window: only exported providers are visible to other modules)
├── Scope (how long an item lives: Singleton = shared, Scoped = per table/request, Transient = single-use)
└── Lifecycle (opening & closing routine: prep init → open doors start → stop seating & clean up close)
```

Let's walk through each concept with a runnable demo.

---

## 1. Dependency Injection (DI) & Providers

### Design Motivation

Without DI, wiring a real service turns into a brittle pyramid of manual construction:

```ts
// Manual wiring: adding one parameter to a low-level class forces edits everywhere
const config = loadMyConfig();
const db = new Database(config.dbUrl);
const userRepo = new UserRepository(db);
const emailClient = new EmailClient(config.smtp);
const orderService = new OrderService(userRepo, emailClient);
```

In Sunx, each class declares **what it needs**, and the container constructs and wires everything in dependency order at boot. Anything managed by the container (a class, constant value, factory function, or alias) is called a **Provider**.

### Minimal Runnable Example

```ts
// demo-di.ts — run with: bun run demo-di.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

@Injectable()
class TaxCalculator {
  calc(amount: number) {
    return Math.round(amount * 0.1);
  }
}

// Declare that OrderService needs TaxCalculator
@Injectable(TaxCalculator)
class OrderService {
  constructor(private readonly tax: TaxCalculator) {}

  quote(amount: number) {
    const tax = this.tax.calc(amount);
    return { subtotal: amount, tax, total: amount + tax };
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [TaxCalculator, OrderService],
});

const app = createApp(AppModule);
await app.init();

const orders = app.get(OrderService);
console.log(orders.quote(100)); // { subtotal: 100, tax: 10, total: 110 }

await app.close();
```

### What `@Injectable(...)` Actually Does

Because Sunx uses zero `reflect-metadata`, TypeScript erases constructor parameter types at runtime. `@Injectable(...dependencies)` explicitly **declares the class's constructor dependency list**:

- **Writes a static dependency table**: equivalent to defining a read-only, non-enumerable `static inject = [...]` property, telling the container which dependencies to pass into `new OrderService(...)` **in exact parameter order**.
- **Supports required and optional dependencies**: accepts class constructors, tokens (`createToken()`), and `{ token, optional: true }` (resolves to `undefined` when not visible).
- **Compile-time type checking**: uses `ResolvedDependencies<D>` to verify that the decorator argument list matches the `constructor(...)` parameter types — missing or reordered dependencies fail `tsc`.
- **Declares dependencies only (does not register)**: you still must list the class inside a module's `providers: [...]` array.
- **Zero-dependency classes**: writing `@Injectable()` on a class with no constructor arguments (like `TaxCalculator`) explicitly marks its dependency table as empty (`[]`). It can also be omitted on provably zero-argument classes (`isProvablyZeroArgClass`).

:::tip Tired of repeating `@Injectable(...)`?

Enable the optional [Auto DI (Transform)](/en/guide/core/transform) preload plugin and Sunx infers constructor dependencies at load time automatically — no `@Injectable(...)` needed.

:::

---

## 2. Tokens: Type Identifiers for Non-Classes and Multiple Instances

### When to Use a Token

Using `TaxCalculator` directly works great when there is one class and one instance. Two everyday situations need something more:

1. **You want to inject an interface, plain object, or third-party SDK instance** (TypeScript interfaces vanish at runtime).
2. **You have two instances of the same type** — for example, a "session Redis" and a "product-cache Redis".

Use `createToken<Type>("name")` to create a unique, type-safe key.

### Example: Injecting Two Distinct Redis Clients

```ts
// demo-token.ts — run with: bun run demo-token.ts
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";

interface CacheClient {
  get(key: string): string | undefined;
}

// Two distinct tokens distinguish two instances of the same interface
const SESSION_REDIS = createToken<CacheClient>("app:redis:session");
const PRODUCT_REDIS = createToken<CacheClient>("app:redis:product");

@Injectable(SESSION_REDIS, PRODUCT_REDIS)
class CheckoutService {
  constructor(
    private readonly sessionRedis: CacheClient,
    private readonly productRedis: CacheClient,
  ) {}

  summary(sessionId: string, sku: string) {
    return {
      user: this.sessionRedis.get(sessionId),
      price: this.productRedis.get(sku),
    };
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [
    { provide: SESSION_REDIS, useValue: { get: (k) => `user-of-${k}` } },
    { provide: PRODUCT_REDIS, useValue: { get: (k) => `price-of-${k}` } },
    CheckoutService,
  ],
});

const app = createApp(AppModule);
await app.init();
console.log(app.get(CheckoutService).summary("s1", "sku-99"));
// { user: "user-of-s1", price: "price-of-sku-99" }
await app.close();
```

---

## 3. Modules: Private by Default, Explicit `exports`

### The Need for Module Boundaries

Once a service reaches 50+ classes, unrestricted global visibility lets order logic reach directly into another domain's private database repository — quickly turning the codebase into a tangled ball of mud.

Sunx enforces two simple rules:
- Every provider inside a module is **private by default**.
- Only providers listed in `exports` can be injected by other modules that `imports` it.
- Violating a boundary fails immediately during `app.init()` with `ProviderNotExportedError`, long before production traffic hits.

### Example: Encapsulating a Private Repository Behind a Public Service

```ts
// demo-module.ts — run with: bun run demo-module.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

// --- Users Module ---
@Injectable()
class UserRepository {
  // Internal persistence layer — hidden from other modules
  findName(id: string) {
    return id === "u1" ? "Ada" : "Guest";
  }
}

@Injectable(UserRepository)
class UserService {
  constructor(private readonly repo: UserRepository) {}
  getDisplayName(id: string) {
    return this.repo.findName(id);
  }
}

const UsersModule = defineModule({
  name: "UsersModule",
  providers: [UserRepository, UserService],
  exports: [UserService], // Expose UserService only; keep UserRepository private
});

// --- Orders Module ---
@Injectable(UserService) // Allowed: UsersModule exported UserService
// @Injectable(UserRepository) // Fails at init() with ProviderNotExportedError: not exported!
class OrderService {
  constructor(private readonly users: UserService) {}
  greetBuyer(userId: string) {
    return `Hello, ${this.users.getDisplayName(userId)} — your order is confirmed!`;
  }
}

const OrdersModule = defineModule({
  name: "OrdersModule",
  imports: [UsersModule],
  providers: [OrderService],
  exports: [OrderService],
});

const RootModule = defineModule({
  name: "RootModule",
  imports: [OrdersModule],
});

const app = createApp(RootModule);
await app.init();
console.log(app.get(OrderService).greetBuyer("u1"));
// Hello, Ada — your order is confirmed!
await app.close();
```

---

## 4. Scopes: How Long an Instance Lives

Not every object should be shared globally. Sunx supports three scopes:

| Scope | Lifetime | Typical Examples |
|---|---|---|
| **`singleton` (default)** | One shared instance per `Application`, destroyed on `app.close()` | Database pools, Redis clients, stateless services |
| **`scoped`** | One instance per `ScopeContext` (e.g. one HTTP request or one queue job), automatically disposed when the scope ends | Per-request DB transactions, request-local caches |
| **`transient`** | Fresh instance on every injection / resolution | Stateful builders, one-off helpers |

### Edge Case: Singleton Injection of a `scoped` Provider

If a globally shared `OrderService` (`singleton`) injected a per-request database transaction `RequestTx` (`scoped`), the **very first request's transaction would stick inside `OrderService` forever**, leaking across every subsequent request!

Sunx catches this "captive dependency" at `app.init()` with `ScopeViolationError`. Instead, mark request-bound handlers as `scope: "scoped"` and resolve them inside a scope:

```ts
// demo-scope.ts — run with: bun run demo-scope.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";

@Injectable()
class RequestTx {
  readonly txId = `tx_${Math.random().toString(36).slice(2, 7)}`;

  dispose() {
    // Automatically invoked when the scope finishes
    console.log(`Disposing transaction ${this.txId}`);
  }
}

@Injectable(RequestTx)
class CheckoutHandler {
  constructor(private readonly tx: RequestTx) {}
  run(orderId: string) {
    return `Order ${orderId} ran inside ${this.tx.txId}`;
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [
    { provide: RequestTx, useClass: RequestTx, scope: "scoped" },
    { provide: CheckoutHandler, useClass: CheckoutHandler, scope: "scoped" },
  ],
});

const app = createApp(AppModule);
await app.init();

// Each request gets its own isolated scope (@sunxjs/http handles this automatically)
for (const orderId of ["ord_1", "ord_2"]) {
  await using scope = app.createScope("request");
  const handler = await scope.resolve(CheckoutHandler);
  console.log(handler.run(orderId));
}
// Output:
// Order ord_1 ran inside tx_xxxxx
// Disposing transaction tx_xxxxx
// Order ord_2 ran inside tx_yyyyy
// Disposing transaction tx_yyyyy

await app.close();
```

---

## 5. Lifecycle: Ordered Startup & Graceful Shutdown

Two classic production failures are:
1. **Serving HTTP traffic before database connections are ready** (instant 500s on boot).
2. **Killing the process mid-request during deployments**, dropping in-flight payments and buffered logs.

Sunx runs initialization **in dependency order** and teardown **in reverse order**:

```text
1. app.init()   ──▶ Load config → validate graph → create singletons → onModuleInit() (connect DB)
2. app.start()  ──▶ onApplicationBootstrap() → onApplicationReady() (open HTTP port, start workers)
3. Running      ──▶ Serve traffic & jobs...
4. app.close()  ──▶ onApplicationShutdown() (stop accepting traffic, drain in-flight work)
                ──▶ Dispose open scopes → onModuleDestroy() / dispose() (close DB pools)
                ──▶ Flush buffered logger automatically
```

### Example: Ordered DB Connection & Graceful Teardown

```ts
// demo-lifecycle.ts — run with: bun run demo-lifecycle.ts
import {
  createApp,
  defineModule,
  Injectable,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable()
class DatabasePool implements OnModuleInit, OnModuleDestroy {
  connected = false;

  async onModuleInit() {
    console.log("1. [onModuleInit] Connecting database pool...");
    this.connected = true;
  }

  async onModuleDestroy() {
    console.log("4. [onModuleDestroy] All work drained — closing database pool");
    this.connected = false;
  }
}

@Injectable(DatabasePool)
class WorkerRunner implements OnApplicationReady, OnApplicationShutdown {
  constructor(private readonly db: DatabasePool) {}

  onApplicationReady() {
    console.log(`2. [onApplicationReady] DB ready=${this.db.connected} — starting workers`);
  }

  async onApplicationShutdown() {
    console.log("3. [onApplicationShutdown] Stopping new work & draining active jobs...");
  }
}

const AppModule = defineModule({
  name: "AppModule",
  providers: [DatabasePool, WorkerRunner],
});

const app = createApp(AppModule);
await app.init();
await app.start();
await app.close();
// Always prints strictly in 1 → 2 → 3 → 4 order!
```

---

## 6. Built-In Tokens & `forRoot` / `forRootAsync`

### Four Built-In Tokens

Every module can inject these four built-in tokens without importing anything extra:

| Built-in Token | Resolves To | Common Use |
|---|---|---|
| `Config` / `AppConfig` | `Config<T>` | Type-safe reads from config files & env vars (`config.values.http.port` / `config.get("http.port")`) |
| `LOGGER` | `Logger` | Structured logging (automatically upgraded when you pass `@sunxjs/logger`) |
| `EVENT_BUS` | `EventBus` | In-process domain events (e.g. `order.created`) |
| `APPLICATION_LIFECYCLE` | `ApplicationLifecycle` | Subscribe to `onReady()` or read the shutdown `signal` |

### Purpose of `forRoot` and `forRootAsync`

Across Sunx (`HttpModule`, `CacheModule`, `QueueModule`, `StorageModule`, `EmailModule`, `LoggerModule`, etc.), configuration always follows the same two-method pattern:

- **`XxxModule.forRoot(options)`**: Use when options are known up front (local scripts, tests, static defaults).
- **`XxxModule.forRootAsync({ inject: [AppConfig], useFactory })`**: Use when options come from typed `AppConfig` (or base `Config` / another DI provider; **recommended for production**).

### Comparison: `forRoot` vs `forRootAsync`

```ts
import { defineModule } from "@sunxjs/core";
import { CacheModule } from "@sunxjs/cache";
import { HttpModule } from "@sunxjs/http";
import { AppConfig } from "./config.ts";

// Static configuration — concise for prototypes and tests
const DevModule = defineModule({
  name: "DevModule",
  imports: [
    CacheModule.forRoot({ local: { maxEntries: 5_000 } }),
    HttpModule.forRoot({ prefix: "/api", server: { port: 3000 } }),
  ],
});

// Dynamic configuration — injects typed AppConfig directly
const ProdModule = defineModule({
  name: "ProdModule",
  imports: [
    CacheModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        local: {
          maxEntries: config.values.cache.maxEntries,
          defaultTtl: config.values.cache.defaultTtlMs,
        },
      }),
    }),
    HttpModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        prefix: config.values.http.prefix,
        server: { port: config.values.http.port },
      }),
    }),
  ],
});
```

---

## Quick Reference

| Concept | Plain-English Summary | Deep Dive |
|---|---|---|
| **Provider & Token** | An object managed by DI + the ticket used to request it | [Modules & Dependency Injection](/en/guide/core/modules-and-di) |
| **Module** | A private boundary; only `exports` are visible outside | [Modules & Dependency Injection](/en/guide/core/modules-and-di) |
| **Scope** | `singleton` shared, `scoped` per request, `transient` fresh each time | [Scopes & Lifecycle](/en/guide/core/scopes-and-lifecycle) |
| **Lifecycle** | Connect dependencies before traffic; drain traffic before closing | [Scopes & Lifecycle](/en/guide/core/scopes-and-lifecycle) |
| **Configuration** | Multi-env files + env var overrides + startup schema validation | [Configuration](/en/guide/core/configuration) |
| **Transform** | Optional build-time plugin that removes `@Injectable(...)` boilerplate | [Auto DI (Transform)](/en/guide/core/transform) |

## Next Steps

- Explore all 4 provider types, test `overrides`, and error diagnostics: [Modules & Dependency Injection](/en/guide/core/modules-and-di)
- Learn multi-environment config loading & validation: [Configuration](/en/guide/core/configuration)
- Jump straight into building HTTP APIs: [HTTP Architecture Overview](/en/web/overview)
