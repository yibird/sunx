import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import {
  createApp,
  createEventBus,
  createToken,
  defineModule,
  Injectable,
  Module,
  ProviderCreationError,
} from "@sunxjs/core";
import {
  isAcquireTimeoutError,
  isTransactionFinishedError,
  SqlModule,
  unwrapSql,
} from "@sunxjs/sql";
import { SQL } from "bun";
import { defineRelations, eq } from "drizzle-orm";
import { drizzle, type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  AcquireTimeoutError,
  DRIZZLE_EVENTS,
  DrizzleAcquireTimeoutError,
  DrizzleConfigurationError,
  DrizzleDatabaseNotFoundError,
  DrizzleModule,
  DrizzleTransactionFinishedError,
  drizzleCheck,
  drizzleInMemory,
  getDrizzleToken,
  getDrizzleTransactionHostToken,
  InjectDrizzle,
  InjectTransactionHost,
  TransactionFinishedError,
  type DrizzleModuleFactoryOptions,
  type DrizzleOptionsFactory,
  type DrizzleTransactionHost,
} from "../index.ts";

const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
});

const schema = { users };
const relations = defineRelations(schema);

function createUsersTable(client: Database | SQL): Promise<void> | void {
  const ddl = `
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE
    )
  `;
  if (client instanceof SQL) {
    return client.unsafe(ddl).then(() => undefined);
  }
  client.exec(ddl);
}

describe("DrizzleModule configuration & DI", () => {
  it("supports client (bun:sqlite) with Drizzle 1.0 relations and does not close borrowed client", async () => {
    const sqlite = new Database(":memory:");
    createUsersTable(sqlite);

    @Injectable()
    class UserService {
      @InjectDrizzle()
      db!: SQLiteBunDatabase<typeof relations>;

      @InjectTransactionHost()
      host!: DrizzleTransactionHost<any>;

      async create(name: string, email: string) {
        return this.db.insert(users).values({ name, email }).returning();
      }

      async findById(id: number) {
        return this.db.query.users.findFirst({ where: { id } });
      }
    }

    @Module({
      imports: [DrizzleModule.forRoot({ client: sqlite, relations })],
      providers: [UserService],
    })
    class AppModule {}

    const bus = createEventBus();
    const events: Array<{ name: string; payload: unknown }> = [];
    bus.on(DRIZZLE_EVENTS.DatabaseClosed, (p) => {
      events.push({ name: DRIZZLE_EVENTS.DatabaseClosed, payload: p });
    });

    const app = await createApp(AppModule, { events: bus });

    await app.init();
    const service = app.get(UserService);
    expect(service.host.name).toBe("default");
    const [created] = await service.create("Alice", "alice@example.com");
    expect(created).toBeDefined();
    const found = await service.findById(created!.id);
    expect(found?.email).toBe("alice@example.com");

    await app.close();
    // 借用的客户端不会被自动关闭，也不发出 closed 事件
    expect(events).toHaveLength(0);
    expect(sqlite.query("SELECT COUNT(*) as n FROM users").get()).toEqual({ n: 1 });
    sqlite.close();
  });

  it("closes borrowed client when autoCloseConnection is true and emits connected/closed events", async () => {
    const sqlite = new Database(":memory:");
    createUsersTable(sqlite);

    const events: string[] = [];
    const capturedPayloads: unknown[] = [];
    const bus = createEventBus();
    bus.on(DRIZZLE_EVENTS.DatabaseConnected, (p) => {
      events.push(DRIZZLE_EVENTS.DatabaseConnected);
      capturedPayloads.push(p);
    });
    bus.on(DRIZZLE_EVENTS.DatabaseClosed, (p) => {
      events.push(DRIZZLE_EVENTS.DatabaseClosed);
      capturedPayloads.push(p);
    });

    @Module({
      imports: [
        DrizzleModule.forRoot({
          name: "closing",
          client: sqlite,
          autoCloseConnection: true,
        }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule, { events: bus });
    await app.init();
    await app.close();

    expect(events).toEqual([DRIZZLE_EVENTS.DatabaseConnected, DRIZZLE_EVENTS.DatabaseClosed]);
    expect(Object.isFrozen(capturedPayloads[0])).toBe(true);
    expect(() => sqlite.query("SELECT 1").get()).toThrow();
  });

  it("supports connection URL (Bun.SQL SQLite), auto-enables safeIntegers, verifies connection, and closes on shutdown", async () => {
    @Module({
      imports: [
        DrizzleModule.forRoot({
          connection: { url: "sqlite://:memory:" },
          relations,
        }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    await app.init();

    const db = app.get(getDrizzleToken<any>());
    const underlying = unwrapSql(db);
    expect(underlying).toBeInstanceOf(SQL);

    await createUsersTable(underlying!);
    await db.insert(users).values({ name: "Bob", email: "bob@example.com" });
    const rows = await db.select().from(users).where(eq(users.email, "bob@example.com"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe("Bob");

    await drizzleCheck(db)();
    await app.close();
  });

  it("shares @sunxjs/sql pool via sql: 'default' even without class providers in AppModule", async () => {
    const appModule = defineModule({
      imports: [
        SqlModule.forRoot({ adapter: "sqlite", filename: ":memory:", safeIntegers: true }),
        DrizzleModule.forRoot({ sql: "default", relations }),
      ],
    });

    const app = await createApp(appModule);
    await app.init();

    const sharedSql = app.get(SqlModule.token("default"));
    const db = app.get(getDrizzleToken<any>());
    expect(unwrapSql(db)).toBe(unwrapSql(sharedSql));

    await createUsersTable(sharedSql);
    await db.insert(users).values({ name: "Carol", email: "carol@example.com" });
    const found = await sharedSql`SELECT name FROM users WHERE email = ${"carol@example.com"}`;
    expect(found[0]?.name).toBe("Carol");

    await app.close();
  });

  it("supports pre-built db (including withReplicas-like $primary/$replicas) and health check", async () => {
    const primaryClient = new Database(":memory:");
    const replicaClient = new Database(":memory:");
    createUsersTable(primaryClient);
    createUsersTable(replicaClient);

    const primaryDb = drizzle({ client: primaryClient, relations });
    const replicaDb = drizzle({ client: replicaClient, relations });
    const fakeReplicated = Object.assign(Object.create(primaryDb), {
      $primary: primaryDb,
      $replicas: [replicaDb],
    });

    @Module({
      imports: [
        DrizzleModule.forRoot({
          name: "replicated",
          db: fakeReplicated,
          autoCloseConnection: true,
        }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    await app.init();
    const db = app.get(getDrizzleToken("replicated"));
    await drizzleCheck(db)();

    await app.close();
    // 主库与副本都应被关闭
    expect(() => primaryClient.query("SELECT 1").get()).toThrow();
    expect(() => replicaClient.query("SELECT 1").get()).toThrow();
  });

  it("supports forRootAsync with useFactory, useClass, and useExisting", async () => {
    const cfgToken = createToken<{ db: Database }>("test:cfg");

    const sqlite1 = new Database(":memory:");
    const sqlite2 = new Database(":memory:");
    const sqlite3 = new Database(":memory:");
    createUsersTable(sqlite1);
    createUsersTable(sqlite2);
    createUsersTable(sqlite3);

    const cfgMod = defineModule({
      providers: [{ provide: cfgToken, useValue: { db: sqlite1 } }],
      exports: [cfgToken],
    });

    @Injectable()
    class OptionsFactory implements DrizzleOptionsFactory {
      createDrizzleOptions(name: string): DrizzleModuleFactoryOptions {
        return { client: name === "via-class" ? sqlite2 : sqlite3, relations };
      }
    }

    const factoryMod = defineModule({
      providers: [OptionsFactory],
      exports: [OptionsFactory],
    });

    @Module({
      imports: [
        DrizzleModule.forRootAsync({
          name: "via-factory",
          imports: [cfgMod],
          inject: [cfgToken] as const,
          useFactory: (cfg) => ({ client: cfg.db, relations }),
        }),
        DrizzleModule.forRootAsync({
          name: "via-class",
          useClass: OptionsFactory,
        }),
        DrizzleModule.forRootAsync({
          name: "via-existing",
          imports: [factoryMod],
          useExisting: OptionsFactory,
        }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    await app.init();

    expect(app.get(getDrizzleTransactionHostToken("via-factory")).name).toBe("via-factory");
    expect(app.get(getDrizzleTransactionHostToken("via-class")).name).toBe("via-class");
    expect(app.get(getDrizzleTransactionHostToken("via-existing")).name).toBe("via-existing");

    await app.close();
    sqlite1.close();
    sqlite2.close();
    sqlite3.close();
  });

  it("rejects unknown options, invalid source combinations, and missing database injection", async () => {
    expect(() =>
      DrizzleModule.forRoot({ client: new Database(":memory:"), bogus: true } as any),
    ).toThrow(DrizzleConfigurationError);

    const inMemDb = drizzleInMemory({ relations });
    try {
      expect(() => DrizzleModule.forRoot({ client: inMemDb as any })).toThrow(
        /Pass it via "db" instead of "client"/,
      );
    } finally {
      inMemDb.close();
    }
    expect(() => DrizzleModule.forRoot({ client: { fake: true } as any })).toThrow(
      /Bun\.SQL or bun:sqlite Database/,
    );

    expect(() => DrizzleModule.forRoot({} as any)).toThrow(DrizzleConfigurationError);
    expect(() =>
      DrizzleModule.forRoot({
        sql: "default",
        connection: "sqlite://:memory:",
      }),
    ).toThrow(DrizzleConfigurationError);

    expect(() =>
      DrizzleModule.forRoot({
        sql: "default",
        autoCloseConnection: true,
      }),
    ).toThrow(DrizzleConfigurationError);

    expect(() =>
      DrizzleModule.forRootAsync({
        useFactory: () => ({ client: new Database(":memory:") }),
        useClass: class {} as any,
      }),
    ).toThrow(DrizzleConfigurationError);

    @Injectable()
    class MissingService {
      @InjectDrizzle("missing")
      db!: unknown;
    }

    @Module({ providers: [MissingService] })
    class MissingApp {}

    const app = await createApp(MissingApp);
    try {
      await app.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(DrizzleDatabaseNotFoundError);
    }
  });

  it("fails fast on verifyConnection failure for owned connection", async () => {
    // 尝试连接无效目录中的 sqlite 文件路径触发失败
    const app = await createApp(
      defineModule({
        imports: [
          DrizzleModule.forRoot({
            connection: "sqlite:///nonexistent-dir-sunx-12345/db.sqlite",
            verifyConnection: true,
          }),
        ],
      }),
    );
    try {
      await app.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(DrizzleConfigurationError);
    }
  });

  it("provides drizzleInMemory() helper with Symbol.dispose cleanup", async () => {
    const db = drizzleInMemory({
      relations,
      setup: (client) => createUsersTable(client),
    });

    await db.insert(users).values({ name: "InMem", email: "inmem@example.com" });
    const row = await db.query.users.findFirst({ where: { email: "inmem@example.com" } });
    expect(row?.name).toBe("InMem");
    await drizzleCheck(db)();

    db[Symbol.dispose]();
    expect(() => db.$client.query("SELECT 1").get()).toThrow();
  });

  it("defaults global to true across sibling modules, restricts visibility when global: false without decorator bypass, and validates global type", async () => {
    const sqlite = new Database(":memory:");
    createUsersTable(sqlite);

    expect(() =>
      DrizzleModule.forRoot({ client: sqlite, global: "yes" as unknown as boolean }),
    ).toThrow(DrizzleConfigurationError);
    expect(() =>
      DrizzleModule.forRootAsync({
        global: 1 as unknown as boolean,
        useFactory: () => ({ client: sqlite }),
      }),
    ).toThrow(DrizzleConfigurationError);

    @Injectable()
    class SiblingService {
      @InjectDrizzle()
      db!: SQLiteBunDatabase<typeof relations>;
    }

    @Module({ providers: [SiblingService], exports: [SiblingService] })
    class SiblingModule {}

    // Default global: true exposes DB to sibling modules without re-importing DrizzleModule
    const globalApp = await createApp(
      defineModule({
        imports: [DrizzleModule.forRoot({ client: sqlite, relations }), SiblingModule],
      }),
    );
    await globalApp.init();
    expect(globalApp.get(SiblingService).db).toBeDefined();
    await globalApp.close();

    // global: false restricts visibility; legacy field decorator must NOT bypass module boundaries
    const privateApp = await createApp(
      defineModule({
        imports: [
          DrizzleModule.forRoot({ client: sqlite, relations, global: false }),
          SiblingModule,
        ],
      }),
    );
    try {
      await privateApp.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(DrizzleDatabaseNotFoundError);
    }

    // global: false on forRootAsync also restricts visibility
    const privateAsyncApp = await createApp(
      defineModule({
        imports: [
          DrizzleModule.forRootAsync({
            global: false,
            useFactory: () => ({ client: sqlite, relations }),
          }),
          SiblingModule,
        ],
      }),
    );
    try {
      await privateAsyncApp.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(DrizzleDatabaseNotFoundError);
    }

    sqlite.close();
  });

  it("brands transaction errors for @sunxjs/sql checks and exports matching prefixed aliases", () => {
    expect(DrizzleTransactionFinishedError).toBe(TransactionFinishedError);
    expect(DrizzleAcquireTimeoutError).toBe(AcquireTimeoutError);

    const finished = new TransactionFinishedError();
    const timeout = new AcquireTimeoutError("default", 25);
    expect(isTransactionFinishedError(finished)).toBe(true);
    expect(isAcquireTimeoutError(timeout)).toBe(true);
    expect(isTransactionFinishedError(timeout)).toBe(false);
    expect(isAcquireTimeoutError(finished)).toBe(false);
  });
});
