---
title: Prisma
---

# Prisma 8 (`@sunxjs/prisma`)

`@sunxjs/prisma` targets **Prisma 8**'s contract-based pure-TypeScript runtimes (`@prisma/orm-postgres` and `@prisma/orm-sqlite`). No Rust engine or legacy `@prisma/client` is required — it runs directly on Bun 1.5+:

- Three mutually exclusive client sources: `target: "postgres" | "sqlite"` (lazily imports `@prisma/orm-*/runtime`), `client` (pre-built client), and `factory` (sync/async factory);
- `AsyncLocalStorage`-backed `PrismaTransactionHost` and `@Transactional()`: redirects `orm`, `sql`, `raw`, `prepare`, `fragment`, `toSql`, `query`, and `execute` to the active transaction while keeping `connect`, `close`, `runtime`, `enums`, `nativeEnums`, `contract`, `context`, and `stack` pinned to the root client;
- Supports nested savepoints (`propagation: "nested"`), `requiresNew`, `afterCommit()` callbacks, `withoutTransaction()`, and `AbortSignal` rollback;
- Ships `classifyPrismaError()` / `prismaErrors()` (covering Prisma 8 structured errors, `SqlQueryError` driver causes, and classic `P20xx` codes) and `prismaCheck()`.

## Installation

```bash
bun add @sunxjs/prisma
# Install the runtime package matching your database
bun add @prisma/orm-postgres   # PostgreSQL
# or
bun add @prisma/orm-sqlite     # SQLite
```

## Defining a Contract (Prisma 8)

Prisma 8 describes models via a contract — either emitted (`contract.json` + `contract.d.ts` loaded via `contractFromJson()`) or authored directly in TypeScript with `defineContract()`:

```ts
// src/db/contract.ts
import {
  defineContract,
  field,
  model,
  sqlite3_38,
  sqliteDriver,
  type,
} from "@prisma/orm-sqlite/contract-builder";

export const contract = defineContract({
  // Declare database and driver capabilities explicitly
  requiredCapabilities: [...sqlite3_38, ...sqliteDriver],
  models: {
    Account: model("Account", {
      fields: {
        id: field.column(type.Int()).id(),
        name: field.column(type.Text()),
        balance: field.column(type.Int()),
      },
    }),
  },
});
```

> Note: On PostgreSQL, `db.orm` is namespaced (e.g. `db.orm.public.Account`). On SQLite it is a single unbound namespace (e.g. `db.orm.Account`).

## Registering `PrismaModule`

### 1. Three Mutually Exclusive Sources

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { PrismaModule } from "@sunxjs/prisma";
import { contract } from "./db/contract";

@Module({
  imports: [
    // Option A: lazily loads @prisma/orm-postgres/runtime and manages lifecycle
    PrismaModule.forRoot({
      target: "postgres",
      contract,
      url: process.env.DATABASE_URL!,
      poolOptions: { max: 10, idleTimeoutMillis: 30_000 },
      autoConnect: true, // default true: calls client.connect() on init
      verifyConnection: true, // default false: runs SELECT 1 probe on init when true
      autoDisconnect: true, // default true for target/factory; calls client.close() on shutdown
    }),
  ],
})
export class AppModule {}
```

SQLite, borrowed `client`, and `factory`:

```ts
// SQLite target
PrismaModule.forRoot({
  name: "local",
  target: "sqlite",
  contract,
  path: "./data/app.db",
});

// Borrow a pre-built client (autoDisconnect defaults to false)
PrismaModule.forRoot({
  name: "borrowed",
  client: prebuiltClient,
  autoDisconnect: false,
});

// Custom sync/async factory (autoDisconnect defaults to true)
PrismaModule.forRoot({
  name: "custom",
  factory: async () => createMyPrismaClient(),
});
```

### 2. Async Configuration (`forRootAsync`)

Supports `useFactory`, `useClass`, and `useExisting`:

```ts
import { Config } from "@sunxjs/core";
import { PrismaModule } from "@sunxjs/prisma";
import { contract } from "./db/contract";

PrismaModule.forRootAsync({
  name: "default",
  inject: [Config] as const,
  useFactory: (config) => ({
    target: "postgres",
    contract,
    url: config.get("DATABASE_URL"),
    verifyConnection: config.get("NODE_ENV") === "production",
  }),
});
```

## Injection & Transactions

### `@InjectPrisma()` and `@Transactional()`

```ts
import { Injectable } from "@sunxjs/core";
import { InjectPrisma, Transactional } from "@sunxjs/prisma";
import type sqlite from "@prisma/orm-sqlite/runtime";
import type { contract } from "./db/contract";

type AppDb = ReturnType<typeof sqlite<typeof contract>>;

@Injectable()
export class LedgerService {
  @InjectPrisma()
  db!: AppDb;

  async adjust(id: number, delta: number) {
    // Inside a transaction, this.db.orm routes to the active TransactionContext
    const account = await this.db.orm.Account.where({ id }).first();
    await this.db.orm.Account.where({ id }).updateFirst({
      balance: account!.balance + delta,
    });
  }
}

@Injectable()
export class TransferService {
  static inject = [LedgerService] as const;

  constructor(private readonly ledger: LedgerService) {}

  @Transactional<AppDb>({
    config: { isolationLevel: "serializable" },
  })
  async transfer(fromId: number, toId: number, amount: number) {
    // Both updates share one interactive transaction and roll back together on failure
    await this.ledger.adjust(fromId, -amount);
    await this.ledger.adjust(toId, amount);
  }
}
```

### `PrismaTransactionHost`

```ts
import { Injectable } from "@sunxjs/core";
import {
  InjectPrisma,
  InjectTransactionHost,
  PrismaTransactionHost,
} from "@sunxjs/prisma";

@Injectable()
export class CheckoutService {
  @InjectPrisma()
  db!: any;

  @InjectTransactionHost()
  host!: PrismaTransactionHost<any>;

  async placeOrder(signal: AbortSignal) {
    return this.host.withTransaction({ signal }, async () => {
      // Runs after outermost commit; discarded if its savepoint rolls back
      this.host.afterCommit(() => {
        console.log("Order committed");
      });

      // Nested savepoint (rejects config options)
      await this.host
        .withTransaction({ propagation: "nested" }, async () => {
          // tentative write
        })
        .catch(() => undefined);

      // Escape the active transaction context temporarily
      await this.host.withoutTransaction(async () => {
        await this.db.orm.Account.where({ id: 1 }).first();
      });
    });
  }
}
```

### Transaction Proxy Routing

| Member / Call | Inside Active Transaction | Outside Transaction |
|---|---|---|
| `orm`, `sql`, `raw`, `prepare`, `fragment`, `toSql`, `query`, `execute` | Active `host.tx` | `host.client` |
| `transaction(fn, options?)` | Nested savepoint (throws `PrismaTransactionError` if `options` provided) | Top-level transaction with `options` |
| `connect`, `close`, `runtime`, `enums`, `nativeEnums`, `contract`, `context`, `stack` | Always `host.client` | `host.client` |

## Error Classification & Health Checks

```ts
import { classifyPrismaError, prismaCheck, prismaErrors } from "@sunxjs/prisma";

try {
  await db.orm.Account.create({ id: 1, name: "dup", balance: 0 });
} catch (error) {
  // Handles Prisma 8 structured errors, SqlQueryError driver causes, and P20xx codes
  const kind = classifyPrismaError(error);
  const info = prismaErrors(error);
  // info?.kind === "unique", info?.retryable === false
  if (kind === "unique") {
    // map to HTTP 409 Conflict
  }
}

// Health check compatible with @sunxjs/http-health health()
// Uses codecId "sqlite/integer@1" for SQLite and "pg/int4@1" for Postgres by default
const check = prismaCheck(db);
```

## API Summary

| Export | Description |
|---|---|
| `PrismaModule` | `forRoot(options)` / `forRootAsync(options)` dynamic module |
| `getPrismaToken(name?)` / `getPrismaTransactionHostToken(name?)` | Strongly typed DI tokens |
| `@InjectPrisma(name?)` / `@InjectTransactionHost(name?)` | TC39 Stage 3 field injection decorators |
| `@Transactional(nameOrOptions?)` | TC39 Stage 3 method transaction decorator |
| `PrismaTransactionHost` | Explicit control: `withTransaction`, `afterCommit`, `withoutTransaction`, `runWithSignal`, `isTransactionActive` |
| `classifyPrismaError(error)` / `prismaErrors(error)` | Normalize Prisma 8 structured errors, `SqlQueryError` causes, and `P20xx` codes (with `retryable`) |
| `prismaCheck(client, options?)` | Health check factory (supports custom `ping` or `codecId` override) |
| `PRISMA_EVENTS` | `prisma.client.{connected,closed}`, `prisma.transaction.{started,committed,rolledBack,afterCommitFailed}` |
