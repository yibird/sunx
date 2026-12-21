# Async Providers

Real backend services rarely boot synchronously: you need to open database pools, connect to Redis, fetch remote secrets, or complete a JWKS handshake. `@sunxjs/core` supports returning `Promise<T>` directly from `FactoryProvider` (and `provideFactory()`), with an `eager` flag letting you choose between **zero-await hot paths after boot** and **on-demand lazy initialization**.

For full `FactoryProvider`, `provideFactory()`, and resource ownership details, see [Custom providers](/en/guide/core/custom-providers).

## Async `useFactory` & `provideFactory()`

Whenever `useFactory` returns a `Promise<T>` (such as an `async` function), the container automatically awaits completion before marking the instance ready and binding the resolved value to the `provide` token:

```ts
import { createToken, defineModule, provideFactory, type Disposable } from "@sunxjs/core";
import { AppConfig } from "./config.ts";

export interface DatabasePool extends Disposable {
  query<Row = unknown>(sql: string): Promise<Row[]>;
}

export const DB_POOL = createToken<DatabasePool>("db:pool");

export const DatabaseModule = defineModule({
  name: "DatabaseModule",
  providers: [
    provideFactory({
      provide: DB_POOL,
      inject: [AppConfig],
      // Returns Promise<DatabasePool>: the container awaits handshake before injecting into dependents
      useFactory: async (config) => {
        const pool = await connectPool(config.values.database.url);
        await pool.query("SELECT 1");
        // Disposers (dispose / Symbol.asyncDispose / Symbol.dispose) run on close or startup rollback
        return pool;
      },
    }),
  ],
  exports: [DB_POOL],
});
```

:::info Class constructors are always synchronous

Because JavaScript's `new` operator returns synchronously, `useClass` constructors are never awaited and thenable class instances are **not** unwrapped. When a class requires async setup, either:

1. Construct and await it inside an async `useFactory` / `provideFactory()`, or
2. Keep the constructor pure and perform async connection logic inside a singleton's `onModuleInit()` hook (see [Lifecycle events](/en/guide/core/lifecycle-events)).

:::

## `eager: true` (Default) vs `eager: false` (Lazy)

For `singleton`-scoped async factory providers, `eager` controls when creation runs:

| Aspect | `eager: true` (Default) | `eager: false` (Lazy) |
| --- | --- | --- |
| When created | Awaited in dependency order during `app.init()` | Skipped during `app.init()`; created on first `app.resolve()` / `scope.resolve()` |
| Dependency ordering | Upstream resolves before downstream constructors/factories run | If depended on by an `eager: true` provider, it is still awaited during `init()` |
| Hot-path `app.get(TOKEN)` | **Zero-await synchronous read** (no microtask overhead) | Throws `ProviderNotReadyError` while pending; succeeds synchronously after `resolve()` settles |
| Concurrent first calls | Already settled before `init()` completes | Automatically deduplicated: shares one `CREATING` slot and `Promise`; factory runs once |
| Failure behavior | Fails `app.init()` and rolls back created singletons | Rejects that `resolve()` and clears the slot so later `resolve()` calls can retry |
| Startup hooks | Supported on singletons | Disallowed on lazy `useClass` providers (`ProviderRegistrationError`) |

### Pattern 1: `eager: true` — Ready at Boot, Zero-Await Hot Paths

This is the recommended default for critical infrastructure (database pools, cache clients, signing keys). Everything is ready before `app.init()` returns:

```ts
import { createApp, createToken, defineModule, provideFactory } from "@sunxjs/core";

export interface JwksVerifier {
  verify(token: string): boolean;
}

export const JWKS_VERIFIER = createToken<JwksVerifier>("auth:jwks");

const AuthModule = defineModule({
  name: "AuthModule",
  providers: [
    provideFactory({
      provide: JWKS_VERIFIER,
      eager: true, // Default; may be omitted
      useFactory: async () => {
        const res = await fetch("https://auth.example.com/.well-known/jwks.json");
        const keys = await res.json();
        return {
          verify(token: string) {
            return token.length > 0 && keys !== undefined;
          },
        };
      },
    }),
  ],
  exports: [JWKS_VERIFIER],
});

const app = createApp(AuthModule);
await app.init(); // Awaits JWKS fetch before returning

// Hot-path lookup is synchronous with zero Promise / microtask overhead
const verifier = app.get(JWKS_VERIFIER);
verifier.verify("jwt-token");
```

### Pattern 2: `eager: false` — Lazy Creation with Concurrent Deduplication

Ideal for heavy, rarely triggered clients or optional subsystems:

```ts
import {
  createApp,
  createToken,
  defineModule,
  provideFactory,
  ProviderNotReadyError,
} from "@sunxjs/core";

export const REPORT_ENGINE = createToken<{ render(): string }>("report:engine");

let buildCount = 0;

const ReportModule = defineModule({
  name: "ReportModule",
  providers: [
    provideFactory({
      provide: REPORT_ENGINE,
      eager: false, // Skipped by app.init(); runs on first resolve()
      useFactory: async () => {
        buildCount += 1;
        await Bun.sleep(50);
        return { render: () => "pdf-bytes" };
      },
    }),
  ],
  exports: [REPORT_ENGINE],
});

const app = createApp(ReportModule);
await app.init(); // buildCount is still 0

// 1. Calling synchronous app.get() on a pending lazy async provider throws ProviderNotReadyError
try {
  app.get(REPORT_ENGINE);
} catch (error) {
  if (error instanceof ProviderNotReadyError) {
    // The CREATING slot is kept so a subsequent resolve() reuses the same in-flight Promise
    console.warn(error.message);
  }
}

// 2. Concurrent first resolve() calls deduplicate cleanly; the factory executes only once
const [a, b] = await Promise.all([
  app.resolve(REPORT_ENGINE),
  app.resolve(REPORT_ENGINE),
]);
console.log(a === b, buildCount); // true, 1

// 3. Once settled, synchronous app.get() works on hot paths
const readyEngine = app.get(REPORT_ENGINE);
console.log(readyEngine.render()); // "pdf-bytes"
```

:::warning Why does `app.get()` throw `ProviderNotReadyError`?

Synchronous `app.get()` never blocks the event loop waiting for a Promise. When it hits an unfinished lazy async provider, it throws `ProviderNotReadyError` with one of two precise reasons:

- First synchronous trigger when the factory returns a Promise: `"the factory returned a Promise"` (the container keeps the `CREATING` slot so a follow-up `await app.resolve()` does not invoke the factory a second time).
- While an async creation is already in flight: `"an asynchronous creation is in progress"`.

:::

:::tip Rejected lazy creations can be retried

If a lazy (`eager: false`) async singleton fails during `await app.resolve(TOKEN)` (wrapped as `ProviderCreationError`), the container deletes the failed `CREATING` slot instead of permanently caching a rejected Promise. A subsequent `await app.resolve(TOKEN)` triggers a fresh attempt.

:::

## Startup Failure Rollback Guarantee

In real services, the database pool and Redis client often connect cleanly right before a third downstream async provider fails its handshake. Without automatic rollback, those open sockets and handles leak.

Inside `app.init()`, `@sunxjs/core` guarantees deterministic **reverse-order rollback**:

1. Aborts `APPLICATION_LIFECYCLE.signal` and drops pending `onReady` callbacks;
2. Disposes any open `ScopeContext` instances in reverse order;
3. Waits for any in-flight async creation Promises to settle (`Promise.allSettled`);
4. Invokes `onModuleDestroy()` on indexed singletons in **reverse creation order**;
5. Calls `dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()` on all already-created managed singletons in **reverse creation order**;
6. Transitions the app state to `"failed"` and re-throws the **original `AppError`** (such as `ProviderCreationError`); rollback errors never mask the root startup failure.

```ts
import {
  createApp,
  createToken,
  defineModule,
  provideFactory,
  ProviderCreationError,
  type Disposable,
} from "@sunxjs/core";

const disposed: string[] = [];

const DB = createToken<Disposable>("db");
const REDIS = createToken<Disposable>("redis");
const BROKEN_MQ = createToken<{ publish(): void }>("mq");

const InfraModule = defineModule({
  name: "InfraModule",
  providers: [
    provideFactory({
      provide: DB,
      useFactory: async () => ({
        async dispose() {
          disposed.push("db");
        },
      }),
    }),
    provideFactory({
      provide: REDIS,
      inject: [DB], // Depends on DB so DB is created first and REDIS second
      useFactory: async () => ({
        async dispose() {
          disposed.push("redis");
        },
      }),
    }),
    provideFactory({
      provide: BROKEN_MQ,
      inject: [REDIS],
      useFactory: async () => {
        throw new Error("RabbitMQ handshake refused");
      },
    }),
  ],
});

const app = createApp(InfraModule);

try {
  await app.init();
} catch (error) {
  console.log(error instanceof ProviderCreationError); // true
  console.log(disposed); // ["redis", "db"] — disposed in strict reverse creation order!
  console.log(app.state); // "failed"
}
```

## Next Steps

- Review the 6-phase lifecycle, startup hooks, and shutdown timeouts: [Lifecycle events](/en/guide/core/lifecycle-events)
- Learn all four `Provider<T>` forms and ownership rules: [Custom providers](/en/guide/core/custom-providers)
- Compare `singleton`, `scoped`, and `transient` behavior: [Injection scopes](/en/guide/core/scopes-and-lifecycle)
