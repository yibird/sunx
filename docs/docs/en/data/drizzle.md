---
title: Drizzle
---

# Drizzle ORM (`@sunxjs/drizzle`)

`@sunxjs/drizzle` integrates **Drizzle ORM 1.0** (currently targeting `drizzle-orm@1.0.0-rc.6`) into `@sunxjs/core` for Bun's native drivers (`drizzle-orm/bun-sql/*` and `drizzle-orm/bun-sqlite`). Key features:

- Four mutually exclusive connection sources: `sql` (reuses an `@sunxjs/sql` pool), `connection` (module-owned `Bun.SQL`), `client` (borrowed `Bun.SQL` or `bun:sqlite` `Database`), and `db` (pre-built instance such as `withReplicas()`);
- `AsyncLocalStorage`-backed `DrizzleTransactionHost` and `@Transactional()`, making injected databases follow active transactions automatically;
- `bun:sqlite` single-connection safety: rejects async `db.transaction()` callbacks and serializes concurrent transactions per `Database` instance via `SqliteTurnCoordinator`;
- `bunSqlOf()` / `host.sql` to access the underlying `Bun.SQL` transaction handle, `classifySqlError()`, `drizzleCheck()`, and `drizzleInMemory()`.

## Installation

```bash
bun add @sunxjs/drizzle drizzle-orm@1.0.0-rc.6
# Optional: share an @sunxjs/sql connection pool via sql: "default"
bun add @sunxjs/sql
```

## Drizzle 1.0 Differences

- **Use `defineRelations()`** and pass `relations` (instead of the legacy 0.45 `schema` option, which remains forwarded if supplied).
- **Object filter syntax**: `db.query.users.findFirst({ where: { id } })`.
- **Driver constructors**: always call `drizzle({ client })` rather than passing the client positionally.

## Defining Tables & Relations

```ts
// src/db/schema.ts
import { defineRelations } from "drizzle-orm";
import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
});

export const posts = pgTable("posts", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  authorId: integer("author_id")
    .notNull()
    .references(() => users.id),
});

// Declare relations with Drizzle 1.0's defineRelations()
export const relations = defineRelations({ users, posts }, (r) => ({
  posts: {
    author: r.one.users({
      from: r.posts.authorId,
      to: r.users.id,
    }),
  },
}));
```

## Registering `DrizzleModule`

### 1. Four Mutually Exclusive Sources

Every `DrizzleModule.forRoot()` call accepts **exactly one** of `sql`, `connection`, `client`, or `db`:

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { DrizzleModule } from "@sunxjs/drizzle";
import { SqlModule } from "@sunxjs/sql";
import { relations } from "./db/schema";

@Module({
  imports: [
    // Option A (recommended): reuse SqlModule's pool; SqlModule owns pool shutdown
    SqlModule.forRoot(process.env.DATABASE_URL!),
    DrizzleModule.forRoot({
      sql: "default", // equivalent to sql: true; pass connection name for named pools
      relations,
      casing: "snake_case", // optional key mapping
    }),
  ],
})
export class AppModule {}
```

Other sources:

```ts
// Option B: module creates and owns a Bun.SQL client (verifies with SELECT 1 and closes on shutdown)
// SQLite URLs/options automatically enable safeIntegers: true
DrizzleModule.forRoot({
  name: "analytics",
  connection: { url: process.env.ANALYTICS_DATABASE_URL! },
  relations,
  verifyConnection: true, // default: true
  closeTimeout: 5, // seconds to wait for in-flight queries on shutdown
});

// Option C: borrow an existing Bun.SQL or bun:sqlite Database (not closed by default)
DrizzleModule.forRoot({
  name: "local",
  client: sqliteDb,
  relations,
  autoCloseConnection: false, // set true to close on app shutdown
  acquireTimeout: 5_000, // bun:sqlite transaction queue timeout (ms)
});

// Option D: borrow a pre-built Drizzle database (e.g., withReplicas())
DrizzleModule.forRoot({
  name: "ro",
  db: replicatedDb,
  autoCloseConnection: true, // closes $primary and every $replicas $client
});
```

### 2. Async Configuration (`forRootAsync`)

Supports `useFactory`, `useClass`, and `useExisting` (mutually exclusive):

```ts
import { Config } from "@sunxjs/core";
import { DrizzleModule } from "@sunxjs/drizzle";
import { relations } from "./db/schema";

DrizzleModule.forRootAsync({
  name: "default",
  inject: [Config] as const,
  useFactory: (config) => ({
    connection: config.get("DATABASE_URL"),
    relations,
    logger: config.get("NODE_ENV") !== "production",
  }),
});
```

## Injection & Transactions

### `@InjectDrizzle()` and `@Transactional()`

Injected databases are transaction-aware proxies: inside an active transaction every query routes to the transaction object; outside it falls back to the main database. Collaborating services automatically join without changing method signatures:

```ts
import { Injectable } from "@sunxjs/core";
import { InjectDrizzle, Transactional } from "@sunxjs/drizzle";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { posts, users, type relations } from "./db/schema";

type AppDb = BunSQLDatabase<typeof relations>;

@Injectable()
export class UserRepository {
  @InjectDrizzle()
  db!: AppDb;

  async findById(id: number) {
    return this.db.query.users.findFirst({ where: { id } });
  }

  async create(name: string, email: string) {
    const [row] = await this.db.insert(users).values({ name, email }).returning();
    return row!;
  }
}

@Injectable()
export class OnboardingService {
  @InjectDrizzle()
  db!: AppDb;

  constructor(private readonly users: UserRepository) {}

  @Transactional<AppDb>({
    config: { isolationLevel: "read committed" },
  })
  async register(name: string, email: string) {
    // Both inserts run in the same transaction and roll back together on error
    const user = await this.users.create(name, email);
    await this.db.insert(posts).values({ title: "Welcome", authorId: user.id });
    return user;
  }
}
```

### `DrizzleTransactionHost`

Inject `DrizzleTransactionHost` via `@InjectTransactionHost()` for explicit propagation modes, `afterCommit()` hooks, `withoutTransaction()`, and `AbortSignal` rollback:

```ts
import { Injectable } from "@sunxjs/core";
import {
  bunSqlOf,
  DrizzleTransactionHost,
  InjectDrizzle,
  InjectTransactionHost,
} from "@sunxjs/drizzle";

@Injectable()
export class OrderService {
  @InjectDrizzle()
  db!: any;

  @InjectTransactionHost()
  host!: DrizzleTransactionHost<any>;

  async checkout(signal: AbortSignal) {
    return this.host.withTransaction({ signal }, async () => {
      // 1. Runs only after the outermost transaction commits (dropped on savepoint rollback)
      this.host.afterCommit(() => {
        console.log("Order committed, publish domain event");
      });

      // 2. Nested savepoint: failures roll back only inner changes
      await this.host
        .withTransaction({ propagation: "nested" }, async () => {
          // tentative write
        })
        .catch(() => undefined);

      // 3. Extract the active Bun.SQL transaction handle (throws NoTransactionError on bun:sqlite)
      const sql = this.host.sql; // same as bunSqlOf(this.db)
      await sql`SELECT 1`;
    });
  }
}
```

| Propagation | When a transaction is already active | `config` allowed? |
|---|---|---|
| `"required"` (default) | Joins the active transaction | No (throws `DrizzleTransactionError`) |
| `"nested"` | Opens a savepoint | No (throws `DrizzleTransactionError`) |
| `"requiresNew"` | Starts an independent top-level transaction (rejected on single-connection `bun:sqlite`) | Yes |

## `bun:sqlite` Single-Connection Safety

- `installSqliteSyncTransactionGuard()` intercepts async callbacks passed to `db.transaction()` on module-built `bun:sqlite` instances, preventing silent early commits at the first `await`.
- `SqliteTurnCoordinator` serializes turns per underlying `Database` instance (via `WeakMap`), even across multiple named `DrizzleModule` registrations sharing one SQLite handle. Waiting longer than `acquireTimeout` throws `AcquireTimeoutError`.

## Error Classification, Health Checks & Testing

```ts
import { classifySqlError, drizzleCheck, drizzleInMemory } from "@sunxjs/drizzle";

// 1. Classify DrizzleQueryError and underlying PG / MySQL / SQLite driver errors
try {
  await db.insert(users).values({ name: "Alice", email: "alice@example.com" });
} catch (error) {
  const kind = classifySqlError(error);
  // "unique" | "foreignKey" | "missingReference" | "notNull" | "check" | "invalidValue" | "conflict" | undefined
  if (kind === "unique") {
    // map to HTTP 409 Conflict
  }
}

// 2. Health check compatible with @sunxjs/http-health health() (pings $primary and all $replicas)
const check = drizzleCheck(db);

// 3. In-memory bun:sqlite helper for fast unit tests (disposed via Symbol.dispose)
using testDb = drizzleInMemory({
  relations,
  setup: (client) => {
    client.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE)");
  },
});
await testDb.host.withTransaction(async () => {
  await testDb.insert(users).values({ name: "Test", email: "t@example.com" });
});
```

## API Summary

| Export | Description |
|---|---|
| `DrizzleModule` | `forRoot(options)` / `forRootAsync(options)` dynamic module |
| `getDrizzleToken(name?)` / `getDrizzleTransactionHostToken(name?)` | Strongly typed DI tokens |
| `@InjectDrizzle(name?)` / `@InjectTransactionHost(name?)` | TC39 Stage 3 field injection decorators |
| `@Transactional(nameOrOptions?)` | TC39 Stage 3 method transaction decorator |
| `DrizzleTransactionHost` | Explicit control: `withTransaction`, `afterCommit`, `withoutTransaction`, `runWithSignal`, `sql` |
| `bunSqlOf(txOrDb)` | Extract the active `Bun.SQL` transaction handle |
| `classifySqlError(error)` | Normalize PG / MySQL / SQLite constraint & conflict errors |
| `drizzleCheck(db)` | Health check factory (supports `withReplicas()`) |
| `drizzleInMemory(options?)` | In-memory `bun:sqlite` test database with transaction proxy & `Symbol.dispose` |
| `DRIZZLE_EVENTS` | `drizzle.database.{connected,closed}`, `drizzle.transaction.{started,committed,rolledBack,afterCommitFailed}` |
