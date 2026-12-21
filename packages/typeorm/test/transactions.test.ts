import { describe, expect, test } from "bun:test";
import { Config, createApp, defineModule, Injectable } from "@sunxjs/core";
import { DataSource, EntityManager, type Repository } from "typeorm";
import {
  AcquireTimeoutError,
  Column,
  Entity,
  InjectEntityManager,
  InjectRepository,
  InjectTransactionHost,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  TYPEORM_EVENTS,
  TransactionFinishedError,
  Transactional,
  TypeOrmModule,
  TypeOrmTransactionError,
  type TypeOrmEventPayloadMap,
  TypeOrmTransactionHost,
} from "../index.ts";

@Entity("tx_owners")
class Owner {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") name!: string;
  @Column("int", { default: 0 }) catCount!: number;
  @OneToMany(() => Cat, (cat) => cat.owner) cats!: Cat[];
}

@Entity("tx_cats")
class Cat {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") name!: string;
  @ManyToOne(() => Owner, (owner) => owner.cats, { nullable: true }) owner!: Owner | null;
}

function createTxApp(acquireTimeout = 30_000) {
  @Injectable()
  class CatsService {
    @InjectRepository(Cat) readonly cats!: Repository<Cat>;
    @InjectRepository(Owner) readonly owners!: Repository<Owner>;
    @InjectTransactionHost() readonly host!: TypeOrmTransactionHost;
    @InjectEntityManager() readonly baseManager!: EntityManager;

    readonly customCats = () =>
      this.cats.extend({
        findByName(name: string) {
          return this.findOneBy({ name });
        },
      });

    @Transactional()
    async adopt(catId: number, ownerId: number, shouldFail = false): Promise<void> {
      await this.cats.update(catId, { owner: { id: ownerId } });
      await this.host.tx.increment(Owner, { id: ownerId }, "catCount", 1);
      if (shouldFail) throw new Error("adopt failed");
    }

    @Transactional({ propagation: "nested" })
    async renameNested(catId: number, name: string, shouldFail = false): Promise<void> {
      await this.cats.update(catId, { name });
      this.host.afterCommit(() => {});
      if (shouldFail) throw new Error("nested failed");
    }

    @Transactional({ propagation: "requiresNew" })
    async requiresNew(): Promise<void> {
      await this.cats.count();
    }

    @Transactional({ isolationLevel: "SERIALIZABLE" })
    async serializableCreate(name: string): Promise<Cat> {
      return this.cats.save(this.cats.create({ name }));
    }

    @Transactional()
    notAsync(): Promise<number> {
      return 42 as unknown as Promise<number>;
    }
  }

  return {
    CatsService,
    app: createApp<Config, TypeOrmEventPayloadMap>(
      defineModule({
        name: "TxApp",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            autoLoadEntities: true,
            synchronize: true,
            acquireTimeout,
          }),
          TypeOrmModule.forFeature([Cat, Owner]),
        ],
        providers: [CatsService],
      }),
    ),
  };
}

describe("TypeOrmTransactionHost & @Transactional", () => {
  test("commits and rolls back atomically across injected repositories, custom extend(), and host.tx", async () => {
    const { app, CatsService } = createTxApp();
    await app.init();
    try {
      const svc = app.get(CatsService);
      const owner = await svc.owners.save(svc.owners.create({ name: "Alice", catCount: 0 }));
      const cat = await svc.cats.save(svc.cats.create({ name: "Milo" }));

      // Rollback case
      await expect(svc.adopt(cat.id, owner.id, true)).rejects.toThrow("adopt failed");
      expect((await svc.owners.findOneByOrFail({ id: owner.id })).catCount).toBe(0);
      expect(
        await svc.cats.findOne({ where: { id: cat.id }, relations: { owner: true } }),
      ).toMatchObject({ owner: null });

      // Commit case
      await svc.adopt(cat.id, owner.id, false);
      expect((await svc.owners.findOneByOrFail({ id: owner.id })).catCount).toBe(1);
      expect(
        (await svc.cats.findOneOrFail({ where: { id: cat.id }, relations: { owner: true } })).owner
          ?.id,
      ).toBe(owner.id);

      // Custom repository created with extend() follows active transaction
      const custom = svc.customCats();
      await expect(
        svc.host.withTransaction(async () => {
          await custom.save(custom.create({ name: "Ghost" }));
          expect(await custom.findByName("Ghost")).not.toBeNull();
          // baseManager is outside the tx view
          expect(svc.baseManager).toBe(app.get(DataSource).manager);
          throw new Error("rollback custom");
        }),
      ).rejects.toThrow("rollback custom");
      expect(await custom.findByName("Ghost")).toBeNull();

      // Serializable isolation accepted when starting a transaction
      const created = await svc.serializableCreate("Sora");
      expect(created.name).toBe("Sora");

      // Non-promise method rejected at runtime
      await expect(svc.notAsync()).rejects.toThrow(TypeOrmTransactionError);
      // Calling @Transactional() on manually constructed instance rejected
      class ManualService {
        @Transactional()
        async run() {
          return 1;
        }
      }
      await expect(new ManualService().run()).rejects.toThrow(TypeOrmTransactionError);
    } finally {
      await app.close();
    }
  });

  test("supports nested savepoints, isolationLevel validation, afterCommit ordering/isolation, and TransactionFinishedError", async () => {
    const { app, CatsService } = createTxApp();
    const afterCommitFailed: string[] = [];
    app.events.on(TYPEORM_EVENTS.TransactionAfterCommitFailed, (e) => {
      afterCommitFailed.push(e.message);
    });
    await app.init();
    try {
      const svc = app.get(CatsService);
      const cat = await svc.cats.save(svc.cats.create({ name: "Orig" }));
      const order: string[] = [];

      let leakedManager: EntityManager | undefined;

      await svc.host.withTransaction(async (txManager) => {
        leakedManager = txManager;
        expect(svc.host.isTransactionActive()).toBe(true);
        svc.host.afterCommit(() => {
          order.push("outer-1");
          throw new Error("callback boom");
        });
        svc.host.afterCommit(() => {
          order.push("outer-2");
        });

        // isolationLevel refused when joining or nesting
        await expect(
          svc.host.withTransaction({ isolationLevel: "SERIALIZABLE" }, async () => {}),
        ).rejects.toThrow(TypeOrmTransactionError);
        await expect(
          svc.host.withTransaction(
            { propagation: "nested", isolationLevel: "SERIALIZABLE" },
            async () => {},
          ),
        ).rejects.toThrow(TypeOrmTransactionError);

        // Nested savepoint failure rolls back ONLY inner change and discards inner afterCommit
        await expect(
          svc.host.withTransaction({ propagation: "nested" }, async () => {
            await svc.cats.update(cat.id, { name: "BadInner" });
            svc.host.afterCommit(() => {
              order.push("rolled-back-inner");
            });
            throw new Error("inner fail");
          }),
        ).rejects.toThrow("inner fail");

        // Nested savepoint success keeps change and promotes afterCommit to outer
        await svc.host.withTransaction({ propagation: "nested" }, async () => {
          await svc.cats.update(cat.id, { name: "GoodInner" });
          svc.host.afterCommit(() => {
            order.push("promoted-inner");
          });
        });

        // afterCommit must NOT have fired yet
        expect(order).toEqual([]);

        // SQLite refuses requiresNew inside active tx
        await expect(svc.requiresNew()).rejects.toThrow(TypeOrmTransactionError);

        // withoutTransaction reverts host.tx to dataSource.manager and refuses starting a nested tx on SQLite
        svc.host.withoutTransaction(() => {
          expect(svc.host.isTransactionActive()).toBe(false);
          expect(svc.host.tx).toBe(app.get(DataSource).manager);
        });
        await expect(
          svc.host.withoutTransaction(() => svc.host.withTransaction(async () => {})),
        ).rejects.toThrow(TypeOrmTransactionError);
      });

      expect(order).toEqual(["outer-1", "outer-2", "promoted-inner"]);
      expect(afterCommitFailed).toEqual(["callback boom"]);
      expect((await svc.cats.findOneByOrFail({ id: cat.id })).name).toBe("GoodInner");

      // Escaped transaction EntityManager throws TransactionFinishedError
      expect(() => leakedManager!.query("SELECT 1")).toThrow(TransactionFinishedError);
    } finally {
      await app.close();
    }
  });

  test("cancellable AbortSignal rolls back while cancellable: false ignores abort", async () => {
    const { app, CatsService } = createTxApp();
    await app.init();
    try {
      const svc = app.get(CatsService);
      const ac = new AbortController();

      await expect(
        svc.host.runWithSignal(ac.signal, () =>
          svc.host.withTransaction(async () => {
            await svc.cats.save(svc.cats.create({ name: "Aborted" }));
            ac.abort(new Error("client gone"));
            await Bun.sleep(20);
          }),
        ),
      ).rejects.toThrow("client gone");
      expect(await svc.cats.count()).toBe(0);

      // cancellable: false ignores aborted signal
      await svc.host.withTransaction({ signal: ac.signal, cancellable: false }, async () => {
        await svc.cats.save(svc.cats.create({ name: "Kept" }));
      });
      expect(await svc.cats.count()).toBe(1);
    } finally {
      await app.close();
    }
  });

  test("SQLite turns serialize concurrent transactions and outside writes, and enforce acquireTimeout", async () => {
    const { app, CatsService } = createTxApp(80);
    await app.init();
    try {
      const svc = app.get(CatsService);
      const ds = app.get(DataSource);

      // Tx1 rolls back after 40ms; outside write via ds.manager.save() must wait and STILL commit!
      const tx1 = svc.host
        .withTransaction(async () => {
          await svc.cats.save(svc.cats.create({ name: "Tx1RolledBack" }));
          await Bun.sleep(40);
          throw new Error("tx1 abort");
        })
        .catch(() => "rolled-back");

      const outsideWrite = ds.manager.save(Cat, { name: "OutsideCommitted" });
      const tx2 = svc.host.withTransaction(async () => {
        await svc.cats.save(svc.cats.create({ name: "Tx2Committed" }));
      });

      const [r1] = await Promise.all([tx1, outsideWrite, tx2]);
      expect(r1).toBe("rolled-back");
      const names = (await svc.cats.find({ order: { name: "ASC" } })).map((c) => c.name);
      expect(names).toEqual(["OutsideCommitted", "Tx2Committed"]);

      // acquireTimeout triggers AcquireTimeoutError when turn is held past timeout
      const blocker = svc.host.withTransaction(async () => {
        await Bun.sleep(150);
      });
      await expect(svc.host.withTransaction(async () => {})).rejects.toThrow(AcquireTimeoutError);
      await blocker;

      // Manual queryRunner.startTransaction() holds turn without deadlocking its own qr.query()
      const qr = ds.createQueryRunner();
      await qr.startTransaction();
      await qr.query("SELECT 1");
      await expect(svc.host.withTransaction(async () => {})).rejects.toThrow(AcquireTimeoutError);
      await qr.rollbackTransaction();

      // Turns survive destroy() + initialize()
      await ds.destroy();
      await ds.initialize();
      await svc.host.withTransaction(async () => {
        await svc.cats.count();
      });
    } finally {
      await app.close();
    }
  });
});
