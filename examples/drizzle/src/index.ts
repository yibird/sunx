import type { Database } from "bun:sqlite";
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { drizzleInMemory, DrizzleModule, InjectDrizzle, Transactional } from "@sunxjs/drizzle";
import { defineRelations, eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const accounts = sqliteTable("accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  balance: integer("balance").notNull(),
});

export const relations = defineRelations({ accounts });

export function initSchema(client: Database): void {
  client.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      balance INTEGER NOT NULL
    )
  `);
}

export function createDrizzleApp() {
  const db = drizzleInMemory({ relations, setup: initSchema });

  @Injectable()
  class LedgerService {
    @InjectDrizzle()
    db!: typeof db;

    async seed() {
      await this.db.insert(accounts).values([
        { name: "alice", balance: 100 },
        { name: "bob", balance: 50 },
      ]);
    }

    async balanceOf(name: string): Promise<number> {
      const row = await this.db.query.accounts.findFirst({ where: { name } });
      return row?.balance ?? 0;
    }

    @Transactional()
    async transfer(from: string, to: string, amount: number, shouldFail = false) {
      const a = await this.db.query.accounts.findFirst({ where: { name: from } });
      const b = await this.db.query.accounts.findFirst({ where: { name: to } });
      await this.db
        .update(accounts)
        .set({ balance: a!.balance - amount })
        .where(eq(accounts.name, from));
      if (shouldFail) throw new Error("insufficient-funds-rollback");
      await this.db
        .update(accounts)
        .set({ balance: b!.balance + amount })
        .where(eq(accounts.name, to));
    }
  }

  return {
    LedgerService,
    app: createApp(
      defineModule({
        name: "DrizzleDemo",
        imports: [DrizzleModule.forRoot({ db })],
        providers: [LedgerService],
      }),
    ),
  };
}

if (import.meta.main) {
  const { app, LedgerService } = createDrizzleApp();
  await app.init();
  const ledger = app.get(LedgerService);
  await ledger.seed();
  await ledger.transfer("alice", "bob", 30);
  console.log("alice:", await ledger.balanceOf("alice"), "bob:", await ledger.balanceOf("bob"));
  await app.close();
}
