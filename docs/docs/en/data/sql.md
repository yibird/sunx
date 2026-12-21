---
title: SQL
---

# SQL (`@sunxjs/sql`)

`@sunxjs/sql` is a thin, **zero-third-party-runtime-dependency** module wrapping Bun 1.5+'s native `Bun.SQL`. It exposes the real `Bun.SQL` client (`instanceof SQL`) while adding startup verification, health checks, named connections, sanitized query tracing, and handle unwrapping.

## Installation

```bash
bun add @sunxjs/core @sunxjs/sql
```

## Quick Start

### 1. Default Connection & `Sql` Injection

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import type { SQL } from "bun";
import { Sql, SqlModule } from "@sunxjs/sql";

@Injectable(Sql)
class UsersRepository {
  constructor(private readonly sql: SQL) {}

  async findById(id: number) {
    const [user] = await this.sql`SELECT id, name FROM users WHERE id = ${id}`;
    return user;
  }

  async create(name: string) {
    const [user] = await this.sql`
      INSERT INTO users ${this.sql({ name })}
      RETURNING id, name
    `;
    return user;
  }
}

const dbModule = SqlModule.forRoot({
  adapter: "sqlite",
  filename: ":memory:",
  verifyConnection: true, // Runs SELECT 1 during init() (default true)
  closeTimeout: 5_000,    // Milliseconds (converted to seconds for sql.close({ timeout }), default 5000)
});

const usersModule = defineModule({
  name: "Users",
  imports: [dbModule],
  providers: [UsersRepository],
});

const app = createApp({ name: "App", imports: [usersModule, dbModule] });
await app.init();
await app.start();

// Also accepts a URL string: SqlModule.forRoot("postgres://user:pass@localhost:5432/app")
const health = await app.get(SqlModule.manager()).check();
console.log(health); // { name: "default", status: "up", latencyMs: ... }

await app.close();
```

### 2. Named Connections & Async Configuration

```ts
import { Config } from "@sunxjs/core";
import { SqlModule } from "@sunxjs/sql";

const primaryDb = SqlModule.forRootAsync({
  inject: [Config],
  useFactory: (config) => ({
    url: config.getOrThrow<string>("database.url"),
    max: 20, // Connection pool size
  }),
});

const analyticsDb = SqlModule.forRoot({
  name: "analytics",
  url: "postgres://reader:pass@localhost:5432/analytics",
  max: 5,
});

// Inject via SqlModule.token("analytics") and SqlModule.manager("analytics")
```

### 3. Sanitized Query Tracing & Handle Unwrapping

```ts
import { SQL } from "bun";
import { bindSqlHandle, sanitizeSql, traceSql, unwrapSql } from "@sunxjs/sql";

const traced = traceSql(new SQL("sqlite://:memory:"), {
  name: "primary",
  observer: {
    onOperation(obs) {
      // obs.statement is sanitized (e.g. "SELECT * FROM users WHERE id = ?") with no bound values
      console.log(obs.operation, obs.command, obs.statement, obs.durationMs);
    },
  },
});

console.log(traced instanceof SQL); // true
const raw = unwrapSql(traced);      // Underlying real Bun.SQL instance

const ormWrapper = bindSqlHandle({ client: traced }, traced);
console.log(unwrapSql(ormWrapper) === raw); // true

const safe = sanitizeSql("SELECT * FROM users WHERE email = 'alice@acme.dev'");
// => "SELECT * FROM users WHERE email = ?"
```

## API Overview

| Export | Description |
|---|---|
| `Sql` | Default connection DI token (`TypedToken<SQL>`) |
| `SqlModule.forRoot(url, options?)` / `forRoot(options)` | Register a synchronous connection |
| `SqlModule.forRootAsync({ name?, imports?, inject?, useFactory })` | Register an async container-configured connection |
| `SqlModule.token(name?)` / `SqlModule.manager(name?)` | Stable DI tokens for named connections and `SqlManager` |
| `SqlManager` | `verify()`, `check()`, `close()`, and Core lifecycle hooks |
| `traceSql(sql, options?)` | Lazy tracing proxy preserving `instanceof SQL` (no-op without observer) |
| `sanitizeSql(query, maxLength?)` | Single-pass SQL sanitizer stripping comments and literals |
| `bindSqlHandle(wrapper, sql)` / `unwrapSql(value)` | `WeakMap`-backed underlying `Bun.SQL` handle association |
| `SQL_EVENTS` | Stable `sql.connection.*` domain event constants |
| Errors | `SqlError`, `SqlConfigurationError`, `SqlConnectionError`, `SqlClosedError` |
