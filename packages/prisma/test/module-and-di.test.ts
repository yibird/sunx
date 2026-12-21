import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  defineContract,
  field,
  model,
  sqlite3_38,
  sqliteDriver,
  type,
} from "@prisma/orm-sqlite/contract-builder";
import sqlite from "@prisma/orm-sqlite/runtime";
import { isTransactionFinishedError } from "@sunxjs/sql";
import {
  getPrismaToken,
  getPrismaTransactionHostToken,
  InjectPrisma,
  InjectTransactionHost,
  PRISMA_EVENTS,
  prismaCheck,
  PrismaClientNotFoundError,
  PrismaConfigurationError,
  PrismaModule,
  PrismaTransactionFinishedError,
  TransactionFinishedError,
  type PrismaModuleFactoryOptions,
  type PrismaOptionsFactory,
  type PrismaTransactionHost,
} from "../index.ts";

const userContract = defineContract({
  requiredCapabilities: [...sqlite3_38, ...sqliteDriver],
  models: {
    User: model("User", {
      fields: {
        id: field.column(type.Int()).id(),
        name: field.column(type.Text()),
      },
    }),
  },
});

function createTempDbPath(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "sunx-prisma-"));
  const dbPath = join(dir, "test.db");
  const bootstrap = new Database(dbPath);
  bootstrap.exec("CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  bootstrap.close();
  return { dir, path: dbPath };
}

describe("PrismaModule configuration & DI (Prisma 8)", () => {
  it("supports target: 'sqlite' with real @prisma/orm-sqlite runtime, health check, and events", async () => {
    const tmp = createTempDbPath();
    const events: string[] = [];
    const payloads: unknown[] = [];
    const bus = createEventBus();
    bus.on(PRISMA_EVENTS.ClientConnected, (p) => {
      events.push(PRISMA_EVENTS.ClientConnected);
      payloads.push(p);
    });
    bus.on(PRISMA_EVENTS.ClientClosed, (p) => {
      events.push(PRISMA_EVENTS.ClientClosed);
      payloads.push(p);
    });

    @Injectable()
    class UserRepository {
      @InjectPrisma()
      db!: ReturnType<typeof sqlite<typeof userContract>>;

      @InjectTransactionHost()
      host!: PrismaTransactionHost<any>;

      async create(id: number, name: string) {
        return this.db.orm.User.create({ id, name });
      }

      async findById(id: number) {
        return this.db.orm.User.where({ id }).first();
      }
    }

    @Module({
      imports: [
        PrismaModule.forRoot({
          target: "sqlite",
          contract: userContract,
          path: tmp.path,
          verifyConnection: true,
        }),
      ],
      providers: [UserRepository],
    })
    class AppModule {}

    const app = await createApp(AppModule, { events: bus });
    try {
      await app.init();
      const repo = app.get(UserRepository);
      expect(repo.host.name).toBe("default");
      await repo.create(1, "Alice");
      const found = await repo.findById(1);
      expect(found).toEqual({ id: 1, name: "Alice" });
      await prismaCheck(repo.db)();
    } finally {
      await app.close();
      rmSync(tmp.dir, { recursive: true, force: true });
    }

    expect(events).toEqual([PRISMA_EVENTS.ClientConnected, PRISMA_EVENTS.ClientClosed]);
    expect(Object.isFrozen(payloads[0])).toBe(true);
  });

  it("supports borrowed client (does not close by default) and factory source (closes by default)", async () => {
    let borrowedClosed = false;
    let factoryClosed = false;
    const borrowed = {
      contract: { target: "postgres" },
      connect: async () => undefined,
      close: async () => {
        borrowedClosed = true;
      },
      transaction: async <R>(fn: (tx: any) => PromiseLike<R>) => fn({}),
    };
    const fromFactory = {
      contract: { target: "sqlite" },
      connect: async () => undefined,
      close: async () => {
        factoryClosed = true;
      },
      transaction: async <R>(fn: (tx: any) => PromiseLike<R>) => fn({}),
    };

    @Module({
      imports: [
        PrismaModule.forRoot({ name: "borrowed", client: borrowed }),
        PrismaModule.forRoot({ name: "owned", factory: async () => fromFactory }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    await app.init();
    expect(app.get(getPrismaTransactionHostToken("borrowed")).client).toBe(borrowed);
    expect(app.get(getPrismaTransactionHostToken("owned")).client).toBe(fromFactory);
    await app.close();

    expect(borrowedClosed).toBe(false);
    expect(factoryClosed).toBe(true);
  });

  it("supports forRootAsync with useFactory, useClass, and useExisting", async () => {
    const tmp1 = createTempDbPath();
    const tmp2 = createTempDbPath();
    const tmp3 = createTempDbPath();
    const cfgToken = createToken<{ path: string }>("test:prisma:cfg");

    const cfgMod = defineModule({
      providers: [{ provide: cfgToken, useValue: { path: tmp1.path } }],
      exports: [cfgToken],
    });

    @Injectable()
    class OptionsFactory implements PrismaOptionsFactory {
      createPrismaOptions(name: string): PrismaModuleFactoryOptions {
        return {
          target: "sqlite",
          contract: userContract,
          path: name === "via-class" ? tmp2.path : tmp3.path,
        };
      }
    }

    const factoryMod = defineModule({
      providers: [OptionsFactory],
      exports: [OptionsFactory],
    });

    @Module({
      imports: [
        PrismaModule.forRootAsync({
          name: "via-factory",
          imports: [cfgMod],
          inject: [cfgToken] as const,
          useFactory: (cfg) => ({
            target: "sqlite",
            contract: userContract,
            path: cfg.path,
          }),
        }),
        PrismaModule.forRootAsync({
          name: "via-class",
          useClass: OptionsFactory,
        }),
        PrismaModule.forRootAsync({
          name: "via-existing",
          imports: [factoryMod],
          useExisting: OptionsFactory,
        }),
      ],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    try {
      await app.init();
      expect(app.get(getPrismaToken("via-factory"))).toBeDefined();
      expect(app.get(getPrismaToken("via-class"))).toBeDefined();
      expect(app.get(getPrismaToken("via-existing"))).toBeDefined();
    } finally {
      await app.close();
      rmSync(tmp1.dir, { recursive: true, force: true });
      rmSync(tmp2.dir, { recursive: true, force: true });
      rmSync(tmp3.dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown options, invalid source combinations, and missing client injection", async () => {
    expect(() =>
      PrismaModule.forRoot({
        target: "sqlite",
        contract: userContract,
        bogus: true,
      } as any),
    ).toThrow(PrismaConfigurationError);

    expect(() => PrismaModule.forRoot({} as any)).toThrow(PrismaConfigurationError);

    expect(() =>
      PrismaModule.forRoot({
        target: "postgres",
        contract: userContract,
        url: "postgres://a",
        pg: {},
      }),
    ).toThrow(PrismaConfigurationError);

    expect(() =>
      PrismaModule.forRoot({
        target: "sqlite",
        contract: userContract,
        url: "postgres://wrong",
      } as any),
    ).toThrow(PrismaConfigurationError);

    expect(() =>
      PrismaModule.forRoot({
        target: "postgres",
        contract: userContract,
        path: "./wrong.db",
      } as any),
    ).toThrow(PrismaConfigurationError);

    @Injectable()
    class MissingService {
      @InjectPrisma("missing")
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
      expect((error as Error).cause).toBeInstanceOf(PrismaClientNotFoundError);
    }
  });

  it("closes client and fails init when verifyConnection or connect fails", async () => {
    let closed = false;
    const failing = {
      contract: { target: "sqlite" },
      connect: async () => {
        throw new Error("conn-refused");
      },
      close: async () => {
        closed = true;
      },
      transaction: async <R>(fn: (tx: any) => PromiseLike<R>) => fn({}),
    };

    const app = await createApp(
      defineModule({
        imports: [PrismaModule.forRoot({ factory: () => failing })],
      }),
    );
    try {
      await app.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(PrismaConfigurationError);
    }
    expect(closed).toBe(true);
  });

  it("defaults global to true across sibling modules, restricts visibility when global: false without decorator bypass, and validates global type", async () => {
    const fakeClient = {
      contract: { target: "sqlite" },
      connect: async () => undefined,
      close: async () => undefined,
      transaction: async <R>(fn: (tx: any) => PromiseLike<R>) => fn({}),
    };

    expect(() =>
      PrismaModule.forRoot({ client: fakeClient, global: "yes" as unknown as boolean }),
    ).toThrow(PrismaConfigurationError);
    expect(() =>
      PrismaModule.forRootAsync({
        global: 1 as unknown as boolean,
        useFactory: () => ({ client: fakeClient }),
      }),
    ).toThrow(PrismaConfigurationError);

    @Injectable()
    class SiblingService {
      @InjectPrisma()
      db!: unknown;
    }

    @Module({ providers: [SiblingService], exports: [SiblingService] })
    class SiblingModule {}

    const globalApp = await createApp(
      defineModule({
        imports: [PrismaModule.forRoot({ client: fakeClient }), SiblingModule],
      }),
    );
    await globalApp.init();
    expect(globalApp.get(SiblingService).db).toBeDefined();
    await globalApp.close();

    const privateApp = await createApp(
      defineModule({
        imports: [PrismaModule.forRoot({ client: fakeClient, global: false }), SiblingModule],
      }),
    );
    try {
      await privateApp.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(PrismaClientNotFoundError);
    }

    const privateAsyncApp = await createApp(
      defineModule({
        imports: [
          PrismaModule.forRootAsync({
            global: false,
            useFactory: () => ({ client: fakeClient }),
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
      expect((error as Error).cause).toBeInstanceOf(PrismaClientNotFoundError);
    }
  });

  it("brands TransactionFinishedError for @sunxjs/sql checks and exports matching prefixed alias", () => {
    expect(PrismaTransactionFinishedError).toBe(TransactionFinishedError);
    const finished = new TransactionFinishedError();
    expect(isTransactionFinishedError(finished)).toBe(true);
    expect(isTransactionFinishedError(new Error("other"))).toBe(false);
  });
});
