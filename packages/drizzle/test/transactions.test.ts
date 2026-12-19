import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createApp, createEventBus, Injectable, Module } from "@sunxjs/core";
import { defineRelations, eq } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  AcquireTimeoutError,
  bunSqlOf,
  classifySqlError,
  DRIZZLE_EVENTS,
  DrizzleModule,
  drizzleInMemory,
  DrizzleTransactionError,
  getDrizzleTransactionHostToken,
  InjectDrizzle,
  InjectTransactionHost,
  NoTransactionError,
  Transactional,
  TransactionFinishedError,
  type DrizzleTransactionHost,
} from "../index.ts";

const accounts = sqliteTable("accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  balance: integer("balance").notNull(),
});

const relations = defineRelations({ accounts });

function initSchema(client: Database): void {
  client.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      balance INTEGER NOT NULL
    )
  `);
}

describe("DrizzleTransactionHost & @Transactional()", () => {
  it("commits and rolls back across collaborating services via @InjectDrizzle()", async () => {
    const db = drizzleInMemory({ relations, setup: initSchema });

    @Injectable()
    class LedgerService {
      @InjectDrizzle()
      db!: typeof db;

      async debit(name: string, amount: number) {
        const row = await this.db.query.accounts.findFirst({ where: { name } });
        await this.db
          .update(accounts)
          .set({ balance: row!.balance - amount })
          .where(eq(accounts.name, name));
      }

      async credit(name: string, amount: number) {
        const row = await this.db.query.accounts.findFirst({ where: { name } });
        await this.db
          .update(accounts)
          .set({ balance: row!.balance + amount })
          .where(eq(accounts.name, name));
      }
    }

    @Injectable()
    class TransferService {
      @InjectDrizzle()
      db!: typeof db;

      @InjectTransactionHost()
      host!: DrizzleTransactionHost<any>;

      static inject = [LedgerService] as const;

      constructor(private readonly ledger: LedgerService) {}

      @Transactional()
      async transfer(from: string, to: string, amount: number, shouldFail = false) {
        await this.ledger.debit(from, amount);
        if (shouldFail) throw new Error("boom");
        await this.ledger.credit(to, amount);
      }

      // @ts-expect-error @Transactional() rejects synchronous return types at compile time
      @Transactional()
      syncBad(): string {
        return "not-a-promise";
      }
    }

    @Module({
      imports: [DrizzleModule.forRoot({ client: db.$client, relations })],
      providers: [LedgerService, TransferService],
    })
    class AppModule {}

    const bus = createEventBus();
    const txEvents: string[] = [];
    bus.on(DRIZZLE_EVENTS.TransactionStarted, () => {
      txEvents.push("started");
    });
    bus.on(DRIZZLE_EVENTS.TransactionCommitted, () => {
      txEvents.push("committed");
    });
    bus.on(DRIZZLE_EVENTS.TransactionRolledBack, () => {
      txEvents.push("rolledBack");
    });

    const app = await createApp(AppModule, { events: bus });

    await app.init();
    const svc = app.get(TransferService);
    await svc.db.insert(accounts).values([
      { name: "a", balance: 100 },
      { name: "b", balance: 50 },
    ]);

    await svc.transfer("a", "b", 30, false);
    expect((await svc.db.query.accounts.findFirst({ where: { name: "a" } }))?.balance).toBe(70);
    expect((await svc.db.query.accounts.findFirst({ where: { name: "b" } }))?.balance).toBe(80);

    await expect(svc.transfer("a", "b", 10, true)).rejects.toThrow("boom");
    expect((await svc.db.query.accounts.findFirst({ where: { name: "a" } }))?.balance).toBe(70);
    expect((await svc.db.query.accounts.findFirst({ where: { name: "b" } }))?.balance).toBe(80);

    await expect(svc.syncBad() as unknown as Promise<string>).rejects.toThrow(
      DrizzleTransactionError,
    );
    expect(txEvents).toContain("started");
    expect(txEvents).toContain("committed");
    expect(txEvents).toContain("rolledBack");

    await app.close();
    db.close();
  });

  it("supports required, nested savepoints, requiresNew, and rejects config on join/nest", async () => {
    const db = drizzleInMemory({ relations, setup: initSchema });
    const host = db.host;

    await host.withTransaction(async () => {
      await db.insert(accounts).values({ name: "outer", balance: 1 });

      // propagation: "required" 加入外层事务
      await host.withTransaction({ propagation: "required" }, async () => {
        await db.insert(accounts).values({ name: "joined", balance: 2 });
      });

      // nested savepoint 失败只回滚内部变更
      await expect(
        host.withTransaction({ propagation: "nested" }, async () => {
          await db.insert(accounts).values({ name: "rolled-back-sp", balance: 3 });
          throw new Error("sp-fail");
        }),
      ).rejects.toThrow("sp-fail");

      // nested savepoint 成功则随外层一起提交
      await host.withTransaction({ propagation: "nested" }, async () => {
        await db.insert(accounts).values({ name: "kept-sp", balance: 4 });
      });

      // 在加入或嵌套事务时传入 config 必须拒绝
      await expect(
        host.withTransaction(
          { propagation: "required", config: { behavior: "immediate" } },
          async () => {},
        ),
      ).rejects.toThrow(DrizzleTransactionError);
      await expect(
        host.withTransaction(
          { propagation: "nested", config: { behavior: "immediate" } },
          async () => {},
        ),
      ).rejects.toThrow(DrizzleTransactionError);
    });

    const names = (
      await db.select({ name: accounts.name }).from(accounts).orderBy(accounts.id)
    ).map((r) => r.name);
    expect(names).toEqual(["outer", "joined", "kept-sp"]);

    // bun:sqlite 单连接拒绝在活跃事务中开启 requiresNew
    await expect(
      host.withTransaction(async () => {
        await host.withTransaction({ propagation: "requiresNew" }, async () => {});
      }),
    ).rejects.toThrow(DrizzleTransactionError);

    db.close();
  });

  it("handles afterCommit ordering, savepoint drop, failure isolation, and TransactionFinishedError", async () => {
    const db = drizzleInMemory({ relations, setup: initSchema });
    const host = db.host;
    const log: string[] = [];

    let lateError: unknown;
    let triggerLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      triggerLate = resolve;
    });
    let lateDone!: Promise<void>;

    await host.withTransaction(async () => {
      host.afterCommit(() => {
        log.push("outer-1");
      });

      // 回滚的 savepoint 上的 afterCommit 被丢弃
      await expect(
        host.withTransaction({ propagation: "nested" }, async () => {
          host.afterCommit(() => {
            log.push("dropped-sp");
          });
          throw new Error("abort-sp");
        }),
      ).rejects.toThrow("abort-sp");

      // 提交的 savepoint 上的 afterCommit 合并到父事务
      await host.withTransaction({ propagation: "nested" }, async () => {
        host.afterCommit(() => {
          log.push("merged-sp-throws");
          throw new Error("hook-error");
        });
        host.afterCommit(() => {
          log.push("merged-sp-2");
        });
      });

      // 从事务内部派生的异步任务保留已结束的 ALS 帧
      lateDone = lateGate.then(() => {
        try {
          host.afterCommit(() => {
            log.push("late");
          });
        } catch (err) {
          lateError = err;
        }
      });
    });

    triggerLate();
    await lateDone;

    expect(log).toEqual(["outer-1", "merged-sp-throws", "merged-sp-2"]);
    expect(lateError).toBeInstanceOf(TransactionFinishedError);

    // 事务外调用 afterCommit 立即执行
    let ranOutside = false;
    host.afterCommit(() => {
      ranOutside = true;
    });
    expect(ranOutside).toBe(true);

    db.close();
  });

  it("supports withoutTransaction() and cancellable AbortSignal rollback", async () => {
    const db = drizzleInMemory({ relations, setup: initSchema });
    const host = db.host;

    const controller = new AbortController();
    await expect(
      host.withTransaction({ signal: controller.signal }, async () => {
        await db.insert(accounts).values({ name: "will-abort", balance: 10 });
        controller.abort(new Error("client-disconnected"));
        await Bun.sleep(0);
      }),
    ).rejects.toThrow("client-disconnected");

    expect(await db.query.accounts.findFirst({ where: { name: "will-abort" } })).toBeUndefined();

    // cancellable: false 时忽略取消信号
    const ctrl2 = new AbortController();
    await host.withTransaction({ signal: ctrl2.signal, cancellable: false }, async () => {
      await db.insert(accounts).values({ name: "kept-despite-abort", balance: 10 });
      ctrl2.abort();
      await Bun.sleep(0);
    });
    expect(
      await db.query.accounts.findFirst({ where: { name: "kept-despite-abort" } }),
    ).toBeDefined();

    // withoutTransaction() 脱离活跃 ALS 事务帧：afterCommit 立即触发，且拒绝在单连接 bun:sqlite 上再开嵌套顶层事务
    let ranImmediate = false;
    await expect(
      host.withTransaction(async () => {
        await host.withoutTransaction(async () => {
          host.afterCommit(() => {
            ranImmediate = true;
          });
          expect(ranImmediate).toBe(true);
          expect(host.tx).toBe(host.db);
          await expect(host.withTransaction(async () => {})).rejects.toThrow(
            DrizzleTransactionError,
          );
        });
        throw new Error("rollback-outer");
      }),
    ).rejects.toThrow("rollback-outer");

    db.close();
  });

  it("guards async db.transaction() on bun:sqlite and rejects bunSqlOf()/host.sql", async () => {
    const db = drizzleInMemory({ relations, setup: initSchema });

    expect(() =>
      db.transaction((async () => {
        await Bun.sleep(0);
      }) as any),
    ).toThrow(DrizzleTransactionError);

    expect(() => db.host.sql).toThrow(NoTransactionError);
    expect(() => bunSqlOf(db)).toThrow(NoTransactionError);
    expect(() => bunSqlOf(null)).toThrow(NoTransactionError);

    db.close();
  });

  it("serializes bun:sqlite turns across two Drizzle modules sharing one Database and honors acquireTimeout", async () => {
    const shared = new Database(":memory:");
    initSchema(shared);

    @Module({
      imports: [
        DrizzleModule.forRoot({ name: "db1", client: shared, acquireTimeout: 40 }),
        DrizzleModule.forRoot({ name: "db2", client: shared, acquireTimeout: 40 }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    await app.init();

    const host1 = app.get(getDrizzleTransactionHostToken("db1"));
    const host2 = app.get(getDrizzleTransactionHostToken("db2"));

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const p1 = host1.withTransaction(async () => {
      await held;
    });
    await Bun.sleep(5);

    await expect(host2.withTransaction(async () => {})).rejects.toThrow(AcquireTimeoutError);
    release();
    await p1;

    await app.close();
    shared.close();
  });

  it("classifies PG, MySQL, SQLite, and wrapped DrizzleQueryError failures", () => {
    expect(classifySqlError({ code: "23505" })).toBe("unique");
    expect(
      classifySqlError({ code: "23503", message: 'Key (id)=(1) is not present in table "users".' }),
    ).toBe("missingReference");
    expect(classifySqlError({ code: "23503", message: "is still referenced" })).toBe("foreignKey");
    expect(classifySqlError({ code: "23502" })).toBe("notNull");
    expect(classifySqlError({ code: "23514" })).toBe("check");
    expect(classifySqlError({ code: "22P02" })).toBe("invalidValue");
    expect(classifySqlError({ code: "40001" })).toBe("conflict");

    expect(classifySqlError({ errno: 1062 })).toBe("unique");
    expect(classifySqlError({ code: "ER_ROW_IS_REFERENCED_2" })).toBe("foreignKey");
    expect(classifySqlError({ code: "ER_NO_REFERENCED_ROW_2" })).toBe("missingReference");
    expect(classifySqlError({ errno: 1048 })).toBe("notNull");
    expect(classifySqlError({ errno: 3819 })).toBe("check");
    expect(classifySqlError({ errno: 1213 })).toBe("conflict");

    expect(classifySqlError({ code: "SQLITE_CONSTRAINT_UNIQUE" })).toBe("unique");
    expect(classifySqlError({ code: "SQLITE_BUSY" })).toBe("conflict");
    expect(classifySqlError(new Error("UNIQUE constraint failed: accounts.name"))).toBe("unique");

    const wrapped = new DrizzleQueryError("INSERT ...", [], {
      code: "SQLITE_CONSTRAINT_NOTNULL",
    } as unknown as Error);
    expect(classifySqlError(wrapped)).toBe("notNull");
    expect(classifySqlError(new Error("unrelated"))).toBeUndefined();
  });
});
