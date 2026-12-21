import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { SQL } from "bun";
import { Sql, SqlModule, unwrapSql, type SqlObservation } from "../index.ts";

interface UserRow {
  readonly id: number;
  readonly name: string;
}

@Injectable(Sql)
class UsersRepository {
  constructor(private readonly sql: SQL) {}

  async migrate(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL
      )
    `;
  }

  async create(name: string): Promise<UserRow> {
    const [row] = await this.sql<UserRow[]>`
      INSERT INTO users ${this.sql({ name })}
      RETURNING id, name
    `;
    if (!row) {
      throw new Error("Expected inserted user row.");
    }
    return row;
  }

  async list(): Promise<UserRow[]> {
    return this.sql<UserRow[]>`SELECT id, name FROM users ORDER BY id`;
  }
}

const observations: SqlObservation[] = [];

const dbModule = SqlModule.forRoot({
  adapter: "sqlite",
  filename: ":memory:",
  observer: {
    onOperation(obs) {
      observations.push(obs);
    },
  },
});

const usersModule = defineModule({
  name: "Users",
  imports: [dbModule],
  providers: [UsersRepository],
  exports: [UsersRepository],
});

const app = createApp({
  name: "SqlExample",
  imports: [usersModule, dbModule],
});

await app.init();
await app.start();

const sql = app.get(Sql);
const repo = app.get(UsersRepository);
console.log("sql instanceof SQL:", sql instanceof SQL);
console.log("unwrapped instanceof SQL:", unwrapSql(sql) instanceof SQL);

await repo.migrate();
await repo.create("Alice");
await repo.create("Bob");
console.log("users:", await repo.list());

const health = await app.get(SqlModule.manager()).check();
console.log("health:", health);
console.log(
  "traced statements:",
  observations.map((o) => ({
    op: o.operation,
    cmd: o.command,
    stmt: o.statement,
    rows: o.rowCount,
  })),
);

await app.close();
