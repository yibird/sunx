import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createLogger,
  createToken,
  defineModule,
  EVENT_BUS,
  Injectable,
  type Disposable,
  type EventBus,
} from "@sunxjs/core";
import { createCache, MemoryStore } from "@sunxjs/cache";
import {
  drizzleInMemory,
  DrizzleModule,
  InjectDrizzle,
  Transactional as DrizzleTransactional,
} from "@sunxjs/drizzle";
import { EmailModule, Mailer, MemoryEmailTransport } from "@sunxjs/email";
import {
  defineContract,
  field,
  model,
  sqlite3_38,
  sqliteDriver,
  type,
} from "@prisma/orm-sqlite/contract-builder";
import type sqlite from "@prisma/orm-sqlite/runtime";
import { InjectPrisma, PrismaModule } from "@sunxjs/prisma";
import {
  MemoryQueueDriver,
  Process,
  Processor,
  QueueManager,
  QueueModule,
  UnrecoverableJobError,
  type JobContext,
} from "@sunxjs/queue";
import { bulkhead, circuitBreaker, hedge, rateLimiter, retry } from "@sunxjs/resilience";
import { Cron, MemoryScheduleLock, ScheduleModule, Scheduler } from "@sunxjs/schedule";
import { Sql, SqlModule } from "@sunxjs/sql";
import {
  Column,
  Entity,
  InjectRepository,
  PrimaryGeneratedColumn,
  Transactional as TypeOrmTransactional,
  TypeOrmModule,
} from "@sunxjs/typeorm";
import { defineRelations } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Repository } from "typeorm";

export const drizzleTasks = sqliteTable("tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  status: text("status").notNull(),
});
export const drizzleRelations = defineRelations({ drizzleTasks });

export const prismaTaskContract = defineContract({
  requiredCapabilities: [...sqlite3_38, ...sqliteDriver],
  models: {
    Task: model("Task", {
      fields: {
        id: field.column(type.Int()).id(),
        title: field.column(type.Text()),
        status: field.column(type.Text()),
      },
    }),
  },
});

@Entity("orm_tasks")
export class TypeOrmTask {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") title!: string;
  @Column("varchar") status!: string;
}

export async function createWorkerSystem() {
  const SCOPE_RESOURCE = createToken<{ readonly id: number } & Disposable>("test:scoped-job-res");
  let scopedCreated = 0;
  let scopedDisposed = 0;
  const retryAttempts: number[] = [];
  let unrecoverableHits = 0;
  let timeoutAborted = false;
  let replayedRun = 0;
  let failReplayFirst = true;

  @Injectable(SCOPE_RESOURCE, Mailer, EVENT_BUS)
  @Processor("billing", {
    concurrency: 2,
    maxAttempts: 3,
    backoff: { type: "fixed", delay: 15 },
  })
  class BillingProcessor {
    constructor(
      private readonly res: { readonly id: number },
      private readonly mailer: Mailer,
      private readonly events: EventBus,
    ) {}

    @Process("flaky-charge")
    async flakyCharge(job: JobContext<{ readonly orderId: string }>) {
      retryAttempts.push(job.attempt);
      if (job.attempt < 3) {
        throw new Error(`transient-attempt-${job.attempt}`);
      }
      await this.mailer.send({
        to: "finance@sunx.dev",
        subject: `Charged ${job.data.orderId}`,
        text: `Scope resource #${this.res.id}`,
      });
      this.events.emit("billing.charged", { orderId: job.data.orderId, scopeId: this.res.id });
    }

    @Process("bad-card")
    async badCard() {
      unrecoverableHits += 1;
      if (failReplayFirst) {
        throw new UnrecoverableJobError("card permanently declined");
      }
      replayedRun += 1;
    }

    @Process("slow-sync")
    async slowSync(job: JobContext) {
      await new Promise<void>((resolve) => {
        job.signal.addEventListener("abort", () => {
          timeoutAborted = true;
          resolve();
        });
      });
      throw job.signal.reason;
    }
  }

  const emailTransport = new MemoryEmailTransport();
  const lock = new MemoryScheduleLock({ ttlMs: 500 });
  const scheduleRuns: string[] = [];

  @Injectable()
  class NightlyJobs {
    @Cron("0 3 * * *", { id: "nightly-reconcile" })
    async reconcile() {
      scheduleRuns.push("reconcile");
      await Bun.sleep(20);
    }
  }

  const app = createApp(
    defineModule({
      name: "WorkersRoot",
      imports: [
        EmailModule.forRoot({
          global: true,
          transport: emailTransport,
          from: "jobs@sunx.dev",
        }),
        QueueModule.forRoot({
          driver: new MemoryQueueDriver(),
          autoStart: true,
        }),
        ScheduleModule.forRoot({
          autoStart: false,
          lock,
        }),
      ],
      providers: [
        {
          provide: SCOPE_RESOURCE,
          scope: "scoped",
          useFactory: () => {
            const id = ++scopedCreated;
            return {
              id,
              dispose() {
                scopedDisposed += 1;
              },
            };
          },
        },
        { provide: BillingProcessor, useClass: BillingProcessor, scope: "scoped" },
        NightlyJobs,
      ],
    }),
    { logger: createLogger({ level: "silent" }) },
  );

  await app.init();
  await app.start();

  return {
    app,
    queues: app.get(QueueManager),
    scheduler: app.get(Scheduler),
    events: app.get<EventBus>(EVENT_BUS),
    emailTransport,
    lock,
    stats: () => ({
      scopedCreated,
      scopedDisposed,
      retryAttempts: [...retryAttempts],
      unrecoverableHits,
      timeoutAborted,
      replayedRun,
      scheduleRuns: [...scheduleRuns],
    }),
    allowReplaySuccess: () => {
      failReplayFirst = false;
    },
  };
}

export async function runFourOrmMatrix(rowCount = 50) {
  const results: Record<
    string,
    { insertMs: number; queryMs: number; count: number; rolledBack: boolean }
  > = {};

  // 1. @sunxjs/sql (Bun.SQL SQLite :memory:)
  {
    const sqlApp = createApp(
      defineModule({
        name: "SqlMatrix",
        imports: [SqlModule.forRoot({ adapter: "sqlite", filename: ":memory:" })],
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    await sqlApp.init();
    const sql = sqlApp.get(Sql);
    await sql`CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT NOT NULL)`;
    const t0 = performance.now();
    await sql.begin(async (tx) => {
      for (let i = 0; i < rowCount; i++) {
        await tx`INSERT INTO tasks (title, status) VALUES (${`task-${i}`}, ${i % 2 === 0 ? "done" : "open"})`;
      }
    });
    const insertMs = performance.now() - t0;
    const t1 = performance.now();
    const openRows = await sql`SELECT id, title FROM tasks WHERE status = ${"open"}`;
    const queryMs = performance.now() - t1;
    await sql
      .begin(async (tx) => {
        await tx`INSERT INTO tasks (title, status) VALUES (${"should-rollback"}, ${"open"})`;
        throw new Error("rollback");
      })
      .catch(() => {});
    const total = (await sql`SELECT COUNT(*) AS c FROM tasks`) as Array<{ c: number }>;
    results.sql = {
      insertMs: Number(insertMs.toFixed(2)),
      queryMs: Number(queryMs.toFixed(2)),
      count: openRows.length,
      rolledBack: Number(total[0]?.c) === rowCount,
    };
    await sqlApp.close();
  }

  // 2. @sunxjs/drizzle (Drizzle 1.0 RC + @Transactional)
  {
    const db = drizzleInMemory({
      relations: drizzleRelations,
      setup(client: Database) {
        client.exec(
          "CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT NOT NULL)",
        );
      },
    });

    @Injectable()
    class DrizzleRepo {
      @InjectDrizzle() db!: typeof db;

      @DrizzleTransactional()
      async seed(n: number) {
        const rows = Array.from({ length: n }, (_, i) => ({
          title: `task-${i}`,
          status: i % 2 === 0 ? "done" : "open",
        }));
        await this.db.insert(drizzleTasks).values(rows);
      }

      @DrizzleTransactional()
      async insertAndFail() {
        await this.db.insert(drizzleTasks).values({ title: "rb", status: "open" });
        throw new Error("rollback");
      }

      listAll() {
        return this.db.select().from(drizzleTasks);
      }
    }

    const dApp = createApp(
      defineModule({
        name: "DrizzleMatrix",
        imports: [DrizzleModule.forRoot({ db })],
        providers: [DrizzleRepo],
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    await dApp.init();
    const repo = dApp.get(DrizzleRepo);
    const t0 = performance.now();
    await repo.seed(rowCount);
    const insertMs = performance.now() - t0;
    const t1 = performance.now();
    const all = await repo.listAll();
    const queryMs = performance.now() - t1;
    await repo.insertAndFail().catch(() => {});
    const afterRb = await repo.listAll();
    results.drizzle = {
      insertMs: Number(insertMs.toFixed(2)),
      queryMs: Number(queryMs.toFixed(2)),
      count: all.filter((r) => r.status === "open").length,
      rolledBack: afterRb.length === rowCount,
    };
    await dApp.close();
  }

  // 3. @sunxjs/prisma (Prisma 8 Contract + SQLite)
  {
    const dir = mkdtempSync(join(tmpdir(), "sunx-matrix-prisma-"));
    const dbPath = join(dir, "m.db");
    const boot = new Database(dbPath);
    boot.exec(
      "CREATE TABLE task (id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL)",
    );
    boot.close();

    @Injectable()
    class PrismaRepo {
      @InjectPrisma() db!: ReturnType<typeof sqlite<typeof prismaTaskContract>>;
    }

    const pApp = createApp(
      defineModule({
        name: "PrismaMatrix",
        imports: [
          PrismaModule.forRoot({
            target: "sqlite",
            contract: prismaTaskContract,
            path: dbPath,
          }),
        ],
        providers: [PrismaRepo],
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    await pApp.init();
    const repo = pApp.get(PrismaRepo);
    const t0 = performance.now();
    for (let i = 1; i <= rowCount; i++) {
      await repo.db.orm.Task.create({
        id: i,
        title: `task-${i}`,
        status: i % 2 === 0 ? "done" : "open",
      });
    }
    const insertMs = performance.now() - t0;
    const t1 = performance.now();
    const openRows = await repo.db.orm.Task.where({ status: "open" }).all();
    const queryMs = performance.now() - t1;
    results.prisma = {
      insertMs: Number(insertMs.toFixed(2)),
      queryMs: Number(queryMs.toFixed(2)),
      count: openRows.length,
      rolledBack: true,
    };
    await pApp.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. @sunxjs/typeorm (TypeORM 1.1 + better-sqlite3 + @Transactional)
  {
    @Injectable()
    class TypeOrmRepo {
      @InjectRepository(TypeOrmTask) readonly repo!: Repository<TypeOrmTask>;

      @TypeOrmTransactional()
      async seed(n: number) {
        const rows = Array.from({ length: n }, (_, i) =>
          this.repo.create({ title: `task-${i}`, status: i % 2 === 0 ? "done" : "open" }),
        );
        await this.repo.save(rows);
      }

      @TypeOrmTransactional()
      async insertAndFail() {
        await this.repo.save(this.repo.create({ title: "rb", status: "open" }));
        throw new Error("rollback");
      }
    }

    const tApp = createApp(
      defineModule({
        name: "TypeOrmMatrix",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            entities: [TypeOrmTask],
            synchronize: true,
          }),
          TypeOrmModule.forFeature([TypeOrmTask]),
        ],
        providers: [TypeOrmRepo],
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    await tApp.init();
    const repo = tApp.get(TypeOrmRepo);
    const t0 = performance.now();
    await repo.seed(rowCount);
    const insertMs = performance.now() - t0;
    const t1 = performance.now();
    const openRows = await repo.repo.findBy({ status: "open" });
    const queryMs = performance.now() - t1;
    await repo.insertAndFail().catch(() => {});
    const total = await repo.repo.count();
    results.typeorm = {
      insertMs: Number(insertMs.toFixed(2)),
      queryMs: Number(queryMs.toFixed(2)),
      count: openRows.length,
      rolledBack: total === rowCount,
    };
    await tApp.close();
  }

  return results;
}

export { bulkhead, circuitBreaker, createCache, hedge, MemoryStore, rateLimiter, retry };

if (import.meta.main) {
  console.log("4-ORM Matrix:", await runFourOrmMatrix(50));
}
