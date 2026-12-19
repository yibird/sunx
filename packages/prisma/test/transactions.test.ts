import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createEventBus, Injectable, Module } from "@sunxjs/core";
import {
  defineContract,
  field,
  model,
  sqlite3_38,
  sqliteDriver,
  type,
} from "@prisma/orm-sqlite/contract-builder";
import type sqlite from "@prisma/orm-sqlite/runtime";
import {
  classifyPrismaError,
  InjectPrisma,
  InjectTransactionHost,
  PRISMA_EVENTS,
  prismaCheck,
  prismaErrors,
  PrismaModule,
  PrismaTransactionError,
  PrismaTransactionHost,
  Transactional,
  transactionAware,
  TransactionFinishedError,
} from "../index.ts";

const accountContract = defineContract({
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

function createTempDbPath(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "sunx-prisma-tx-"));
  const dbPath = join(dir, "test.db");
  const bootstrap = new Database(dbPath);
  bootstrap.exec(
    "CREATE TABLE account (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, balance INTEGER NOT NULL)",
  );
  bootstrap.close();
  return { dir, path: dbPath };
}

describe("PrismaTransactionHost & @Transactional() (Prisma 8)", () => {
  it("propagates real @prisma/orm-sqlite transactions, savepoints, rollbacks, and events across services", async () => {
    const tmp = createTempDbPath();
    const txEvents: string[] = [];
    const bus = createEventBus();
    bus.on(PRISMA_EVENTS.TransactionStarted, () => {
      txEvents.push("started");
    });
    bus.on(PRISMA_EVENTS.TransactionCommitted, () => {
      txEvents.push("committed");
    });
    bus.on(PRISMA_EVENTS.TransactionRolledBack, () => {
      txEvents.push("rolledBack");
    });

    type Db = ReturnType<typeof sqlite<typeof accountContract>>;

    @Injectable()
    class LedgerService {
      @InjectPrisma()
      db!: Db;

      async adjust(id: number, delta: number) {
        const current = await this.db.orm.Account.where({ id }).first();
        await this.db.orm.Account.where({ id }).updateFirst({
          balance: current!.balance + delta,
        });
      }
    }

    @Injectable()
    class TransferService {
      @InjectPrisma()
      db!: Db;

      @InjectTransactionHost()
      host!: PrismaTransactionHost<Db>;

      static inject = [LedgerService] as const;

      constructor(private readonly ledger: LedgerService) {}

      @Transactional()
      async transfer(fromId: number, toId: number, amount: number, fail = false) {
        await this.ledger.adjust(fromId, -amount);
        if (fail) throw new Error("boom");
        await this.ledger.adjust(toId, amount);
      }

      // @ts-expect-error @Transactional() rejects synchronous return types at compile time
      @Transactional()
      syncBad(): string {
        return "nope";
      }
    }

    @Module({
      imports: [
        PrismaModule.forRoot({
          target: "sqlite",
          contract: accountContract,
          path: tmp.path,
        }),
      ],
      providers: [LedgerService, TransferService],
    })
    class AppModule {}

    const app = await createApp(AppModule, { events: bus });
    try {
      await app.init();
      const svc = app.get(TransferService);
      await svc.db.orm.Account.create({ id: 1, name: "a", balance: 100 });
      await svc.db.orm.Account.create({ id: 2, name: "b", balance: 50 });

      await svc.transfer(1, 2, 30, false);
      expect((await svc.db.orm.Account.where({ id: 1 }).first())?.balance).toBe(70);
      expect((await svc.db.orm.Account.where({ id: 2 }).first())?.balance).toBe(80);

      await expect(svc.transfer(1, 2, 10, true)).rejects.toThrow("boom");
      expect((await svc.db.orm.Account.where({ id: 1 }).first())?.balance).toBe(70);
      expect((await svc.db.orm.Account.where({ id: 2 }).first())?.balance).toBe(80);

      // 嵌套 savepoint 回滚不影响外层
      await svc.host.withTransaction(async () => {
        await svc.db.orm.Account.create({ id: 3, name: "outer", balance: 1 });
        await expect(
          svc.host.withTransaction({ propagation: "nested" }, async () => {
            await svc.db.orm.Account.create({ id: 4, name: "inner-fail", balance: 2 });
            throw new Error("sp-fail");
          }),
        ).rejects.toThrow("sp-fail");
        // 通过 proxy 的 transaction() 嵌套调用拒绝 options
        await expect(svc.db.transaction(async () => undefined, { timeout: 1000 })).rejects.toThrow(
          PrismaTransactionError,
        );
        // 加入或嵌套时拒绝 config
        await expect(
          svc.host.withTransaction(
            { propagation: "required", config: { timeout: 1000 } },
            async () => undefined,
          ),
        ).rejects.toThrow(PrismaTransactionError);
        await expect(
          svc.host.withTransaction(
            { propagation: "nested", config: { timeout: 1000 } },
            async () => undefined,
          ),
        ).rejects.toThrow(PrismaTransactionError);
      });

      expect(await svc.db.orm.Account.where({ id: 3 }).first()).toBeDefined();
      expect(await svc.db.orm.Account.where({ id: 4 }).first()).toBeNull();

      // 真实重复键错误分类（SqlQueryError -> cause errcode 1555）
      let dupError: unknown;
      try {
        await svc.db.orm.Account.create({ id: 1, name: "dup", balance: 0 });
      } catch (err) {
        dupError = err;
      }
      expect(classifyPrismaError(dupError)).toBe("unique");
      expect(prismaErrors(dupError)?.kind).toBe("unique");
      expect(prismaErrors(dupError)?.retryable).toBe(false);

      // 健康检查
      await prismaCheck(svc.db)();

      // 同步方法拒绝
      await expect(svc.syncBad() as unknown as Promise<string>).rejects.toThrow(
        PrismaTransactionError,
      );
    } finally {
      await app.close();
      rmSync(tmp.dir, { recursive: true, force: true });
    }

    expect(txEvents).toContain("started");
    expect(txEvents).toContain("committed");
    expect(txEvents).toContain("rolledBack");
  });

  it("handles afterCommit ordering, savepoint drop, failure isolation, AbortSignal, withoutTransaction, and TransactionFinishedError", async () => {
    const log: string[] = [];
    const seenConfigs: unknown[] = [];

    const makeFakeTx = (label: string) => ({
      label,
      orm: { name: label },
      sql: { label },
      raw: { label },
      query: () => label,
      execute: () => label,
      async transaction<R>(cb: (tx: any) => PromiseLike<R>): Promise<R> {
        return cb(makeFakeTx(`${label}:sp`));
      },
    });

    const fakeClient = {
      contract: { target: "postgres" },
      orm: { name: "root" },
      enums: { role: "ROOT_ENUM" },
      connect: async () => "connected",
      close: async () => undefined,
      async transaction<R>(cb: (tx: any) => PromiseLike<R>, config?: unknown): Promise<R> {
        seenConfigs.push(config);
        return cb(makeFakeTx("tx"));
      },
    };

    const host = new PrismaTransactionHost(fakeClient, "pg");
    const wrapped = transactionAware(fakeClient, host);

    let lateError: unknown;
    let triggerLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      triggerLate = resolve;
    });
    let lateDone!: Promise<void>;

    await wrapped.transaction(
      async () => {
        expect(wrapped.orm.name).toBe("tx");
        expect(wrapped.enums.role).toBe("ROOT_ENUM");
        expect(host.isTransactionActive()).toBe(true);

        host.afterCommit(() => {
          log.push("outer-1");
        });

        await expect(
          host.withTransaction({ propagation: "nested" }, async () => {
            expect(wrapped.orm.name).toBe("tx:sp");
            host.afterCommit(() => {
              log.push("dropped-sp");
            });
            throw new Error("sp-abort");
          }),
        ).rejects.toThrow("sp-abort");

        await host.withTransaction({ propagation: "nested" }, async () => {
          host.afterCommit(() => {
            log.push("merged-throws");
            throw new Error("hook-boom");
          });
          host.afterCommit(() => {
            log.push("merged-2");
          });
        });

        // withoutTransaction 脱离当前事务
        host.withoutTransaction(() => {
          expect(wrapped.orm.name).toBe("root");
          expect(host.isTransactionActive()).toBe(false);
          host.afterCommit(() => {
            log.push("bypass-now");
          });
        });

        lateDone = lateGate.then(() => {
          try {
            host.afterCommit(() => {
              log.push("late");
            });
          } catch (err) {
            lateError = err;
          }
        });
      },
      { isolationLevel: "serializable" },
    );

    triggerLate();
    await lateDone;

    expect(seenConfigs).toEqual([{ isolationLevel: "serializable" }]);
    expect(log).toEqual(["bypass-now", "outer-1", "merged-throws", "merged-2"]);
    expect(lateError).toBeInstanceOf(TransactionFinishedError);

    // AbortSignal 取消触发回滚
    const controller = new AbortController();
    await expect(
      host.withTransaction({ signal: controller.signal }, async () => {
        controller.abort(new Error("cancelled"));
        await Bun.sleep(0);
      }),
    ).rejects.toThrow("cancelled");
  });

  it("classifies Prisma 8 structured errors, P20xx codes, PG SQLSTATE, SQLite errcode, and MySQL errno", () => {
    expect(classifyPrismaError({ code: "DRIVER.NOT_CONNECTED" })).toBe("notConnected");
    expect(classifyPrismaError({ code: "DRIVER.TIMEOUT" })).toBe("timeout");
    expect(prismaErrors({ code: "DRIVER.TIMEOUT", message: "timed out" })?.retryable).toBe(true);
    expect(classifyPrismaError({ code: "CONTRACT.SIGNATURE_MISMATCH" })).toBe("contract");

    expect(classifyPrismaError({ code: "P2002" })).toBe("unique");
    expect(classifyPrismaError({ code: "P2003" })).toBe("foreignKey");
    expect(classifyPrismaError({ code: "P2025" })).toBe("notFound");
    expect(classifyPrismaError({ code: "P2011" })).toBe("notNull");
    expect(classifyPrismaError({ code: "P2004" })).toBe("check");
    expect(classifyPrismaError({ code: "P2000" })).toBe("invalidValue");
    expect(classifyPrismaError({ code: "P2034" })).toBe("conflict");
    expect(prismaErrors({ code: "P2034", message: "deadlock" })?.retryable).toBe(true);

    expect(classifyPrismaError({ code: "23505" })).toBe("unique");
    expect(
      classifyPrismaError({
        code: "23503",
        message: 'Key (id)=(1) is not present in table "users".',
      }),
    ).toBe("missingReference");
    expect(classifyPrismaError({ code: "23503", message: "still referenced" })).toBe("foreignKey");
    expect(classifyPrismaError({ cause: { errcode: 2067, message: "constraint" } })).toBe("unique");
    expect(classifyPrismaError({ errno: 1062 })).toBe("unique");
    expect(classifyPrismaError({ message: "FOREIGN KEY constraint failed" })).toBe("foreignKey");
    expect(classifyPrismaError(new Error("unknown"))).toBeUndefined();
    expect(prismaErrors(new Error("unknown"))).toBeUndefined();
  });
});
