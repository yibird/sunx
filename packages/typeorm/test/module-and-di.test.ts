import { describe, expect, test } from "bun:test";
import {
  Config,
  createApp,
  createToken,
  defineModule,
  inject,
  Injectable,
  Module,
  ProviderCreationError,
} from "@sunxjs/core";
import { DataSource, EntityManager, type Repository } from "typeorm";
import {
  AcquireTimeoutError,
  Column,
  defaultPingQueryFor,
  Entity,
  getDataSourceToken,
  getEntityManagerToken,
  getRepositoryToken,
  getTransactionHostToken,
  InjectDataSource,
  InjectEntityManager,
  InjectRepository,
  InjectTransactionHost,
  PrimaryGeneratedColumn,
  TransactionFinishedError,
  TYPEORM_EVENTS,
  TypeOrmAcquireTimeoutError,
  TypeOrmConfigurationError,
  TypeOrmDataSourceNotFoundError,
  TypeOrmInitializationError,
  TypeOrmModule,
  TypeOrmTransactionFinishedError,
  TypeOrmTransactionHost,
  typeormCheck,
  type TypeOrmEventPayloadMap,
  type TypeOrmOptionsFactory,
} from "../index.ts";

@Entity("mod_cats")
class Cat {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") name!: string;
}

@Entity("mod_dogs")
class Dog {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") breed!: string;
}

describe("TypeOrmModule & DI", () => {
  test("autoLoadEntities isolates apps, supports reversed import order, field decorators, and constructor DI", async () => {
    @Injectable()
    class CatsService {
      @InjectRepository(Cat) readonly cats!: Repository<Cat>;
      @InjectDataSource() readonly ds!: DataSource;
      @InjectEntityManager() readonly manager!: EntityManager;
      @InjectTransactionHost() readonly host!: TypeOrmTransactionHost;
    }

    @Injectable(getRepositoryToken(Cat))
    class CtorCatsService {
      constructor(readonly cats: Repository<Cat>) {}
    }

    @Module({
      imports: [TypeOrmModule.forFeature([Cat])],
      providers: [CatsService, CtorCatsService],
      exports: [CatsService, CtorCatsService],
    })
    class CatsModule {}

    @Injectable()
    class DogsService {
      readonly dogs = inject(getRepositoryToken(Dog));
    }

    @Module({
      imports: [TypeOrmModule.forFeature([Dog])],
      providers: [DogsService],
      exports: [DogsService],
    })
    class DogsModule {}

    // App 1: reversed order (feature module before forRoot)
    const app1 = createApp<Config, TypeOrmEventPayloadMap>(
      defineModule({
        name: "App1",
        imports: [
          CatsModule,
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            autoLoadEntities: true,
            synchronize: true,
          }),
        ],
      }),
    );

    // App 2: only imports DogsModule
    const app2 = createApp(
      defineModule({
        name: "App2",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            autoLoadEntities: true,
            synchronize: true,
          }),
          DogsModule,
        ],
      }),
    );

    const emitted: string[] = [];
    app1.events.on(TYPEORM_EVENTS.DataSourceInitialized, () => {
      emitted.push("init");
    });
    app1.events.on(TYPEORM_EVENTS.DataSourceDestroyed, () => {
      emitted.push("destroy");
    });

    await app1.init();
    await app2.init();
    try {
      const ds1 = app1.get(DataSource);
      const ds2 = app2.get(DataSource);
      expect(ds1.hasMetadata(Cat)).toBe(true);
      expect(ds1.hasMetadata(Dog)).toBe(false);
      expect(ds2.hasMetadata(Dog)).toBe(true);
      expect(ds2.hasMetadata(Cat)).toBe(false);

      const svc = app1.get(CatsService);
      expect(svc.ds).toBe(ds1);
      expect(svc.manager).toBe(ds1.manager);
      expect(svc.host).toBe(app1.get(TypeOrmTransactionHost));
      expect(app1.get(EntityManager)).toBe(ds1.manager);

      const saved = await svc.cats.save(svc.cats.create({ name: "Luna" }));
      expect((await app1.get(CtorCatsService).cats.findOneByOrFail({ id: saved.id })).name).toBe(
        "Luna",
      );

      const dogSvc = app2.get(DogsService);
      await dogSvc.dogs.save(dogSvc.dogs.create({ breed: "Corgi" }));
      expect(await dogSvc.dogs.count()).toBe(1);

      // Health check passes while open
      await typeormCheck(ds1)();
      expect(defaultPingQueryFor(ds1)).toBe("SELECT 1");
    } finally {
      await app1.close();
      await app2.close();
    }

    expect(emitted).toEqual(["init", "destroy"]);
    expect(app1.get).toThrow();
    expect(app1).toBeDefined();
  });

  test("supports multiple named data sources and rejects duplicate names before connecting", async () => {
    @Injectable()
    class MultiService {
      @InjectRepository(Cat) readonly mainCats!: Repository<Cat>;
      @InjectRepository(Cat, "cache") readonly cacheCats!: Repository<Cat>;
      @InjectDataSource("cache") readonly cacheDs!: DataSource;
    }

    const app = createApp(
      defineModule({
        name: "MultiDbApp",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            autoLoadEntities: true,
            synchronize: true,
          }),
          TypeOrmModule.forRoot({
            name: "cache",
            type: "better-sqlite3",
            database: ":memory:",
            autoLoadEntities: true,
            synchronize: true,
          }),
          TypeOrmModule.forFeature([Cat]),
          TypeOrmModule.forFeature([Cat], "cache"),
        ],
        providers: [MultiService],
      }),
    );

    await app.init();
    try {
      const svc = app.get(MultiService);
      await svc.mainCats.save({ name: "MainOnly" });
      await svc.cacheCats.save({ name: "CacheOnly" });

      expect(await svc.mainCats.count()).toBe(1);
      expect(await svc.cacheCats.count()).toBe(1);
      expect((await svc.mainCats.find())[0]!.name).toBe("MainOnly");
      expect((await svc.cacheCats.find())[0]!.name).toBe("CacheOnly");
      expect(svc.cacheDs).toBe(app.get(getDataSourceToken("cache")));
      expect(app.get(getEntityManagerToken("cache"))).toBe(svc.cacheDs.manager);
      expect(app.get(getTransactionHostToken("cache"))).toBeInstanceOf(TypeOrmTransactionHost);
    } finally {
      await app.close();
    }

    // Duplicate registration with same name fails boot
    const dup = createApp(
      defineModule({
        name: "DupApp",
        imports: [
          TypeOrmModule.forRoot({ type: "better-sqlite3", database: ":memory:" }),
          TypeOrmModule.forRoot({ type: "better-sqlite3", database: ":memory:" }),
        ],
      }),
    );
    await expect(dup.init()).rejects.toThrow(/Duplicate forRoot/);
  });

  test("forRootAsync supports useFactory, useClass, useExisting, and dataSourceFactory", async () => {
    const DB_URL = createToken<string>("test:db-url");
    const cfgMod = defineModule({
      name: "Cfg",
      providers: [{ provide: DB_URL, useValue: ":memory:" }],
      exports: [DB_URL],
    });

    // useFactory + dataSourceFactory
    let factoryCalled = false;
    const app1 = createApp<Config, TypeOrmEventPayloadMap>(
      defineModule({
        name: "AsyncFactory",
        imports: [
          TypeOrmModule.forRootAsync({
            imports: [cfgMod],
            inject: [DB_URL],
            useFactory: (db) => ({
              type: "better-sqlite3" as const,
              database: db,
              entities: [Cat],
              synchronize: true,
            }),
            dataSourceFactory: (opts) => {
              factoryCalled = true;
              return new DataSource(opts);
            },
          }),
        ],
      }),
    );
    await app1.init();
    expect(factoryCalled).toBe(true);
    expect(app1.get(DataSource).isInitialized).toBe(true);
    await app1.close();

    // useClass
    const seenNames: string[] = [];
    @Injectable()
    class OptionsMaker implements TypeOrmOptionsFactory {
      createTypeOrmOptions(name: string) {
        seenNames.push(name);
        return {
          type: "better-sqlite3" as const,
          database: ":memory:",
          entities: [Cat],
          synchronize: true,
        };
      }
    }
    const app2 = createApp(
      defineModule({
        name: "AsyncClass",
        imports: [
          TypeOrmModule.forRootAsync({
            name: "analytics",
            useClass: OptionsMaker,
          }),
        ],
      }),
    );
    await app2.init();
    expect(seenNames).toEqual(["analytics"]);
    expect(app2.get(getDataSourceToken("analytics")).isInitialized).toBe(true);
    await app2.close();

    // useExisting
    const EXISTING = createToken<TypeOrmOptionsFactory>("existing:factory");
    const existingMod = defineModule({
      name: "ExistingMod",
      providers: [{ provide: EXISTING, useValue: new OptionsMaker() }],
      exports: [EXISTING],
    });
    const app3 = createApp(
      defineModule({
        name: "AsyncExisting",
        imports: [
          TypeOrmModule.forRootAsync({
            imports: [existingMod],
            useExisting: EXISTING,
          }),
        ],
      }),
    );
    await app3.init();
    expect(app3.get(DataSource).isInitialized).toBe(true);
    await app3.close();
  });

  test("retries initialize(), cleans up initialized data sources on boot failure, and supports manualInitialization", async () => {
    let attempts = 0;
    const retries: number[] = [];
    const appRetry = createApp<Config, TypeOrmEventPayloadMap>(
      defineModule({
        name: "RetryApp",
        imports: [
          TypeOrmModule.forRootAsync({
            retryAttempts: 2,
            retryDelay: 5,
            useFactory: () => ({ type: "better-sqlite3" as const, database: ":memory:" }),
            dataSourceFactory: (opts) => {
              const ds = new DataSource(opts);
              const realInit = ds.initialize.bind(ds);
              ds.initialize = async () => {
                attempts += 1;
                if (attempts < 3) throw new Error(`boom-${attempts}`);
                return realInit();
              };
              return ds;
            },
          }),
        ],
      }),
    );
    appRetry.events.on(TYPEORM_EVENTS.DataSourceRetryFailed, (e) => {
      retries.push(e.attempt);
    });
    await appRetry.init();
    expect(attempts).toBe(3);
    expect(retries).toEqual([1, 2]);
    await appRetry.close();

    // When second DS fails init, first DS is destroyed during rollback
    let firstDs: DataSource | undefined;
    const appFail = createApp(
      defineModule({
        name: "RollbackBootApp",
        imports: [
          TypeOrmModule.forRootAsync({
            name: "first",
            useFactory: () => ({ type: "better-sqlite3" as const, database: ":memory:" }),
            dataSourceFactory: (opts) => {
              firstDs = new DataSource(opts);
              return firstDs;
            },
          }),
          TypeOrmModule.forRootAsync({
            name: "second",
            retryAttempts: 0,
            useFactory: () => ({ type: "better-sqlite3" as const, database: ":memory:" }),
            dataSourceFactory: (opts) => {
              const ds = new DataSource(opts);
              ds.initialize = async () => {
                throw new Error("second failed");
              };
              return ds;
            },
          }),
        ],
      }),
    );
    await expect(appFail.init()).rejects.toThrow();
    expect(firstDs).toBeDefined();
    expect(firstDs!.isInitialized).toBe(false);

    // manualInitialization skips initialize()
    const appManual = createApp(
      defineModule({
        name: "ManualApp",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            manualInitialization: true,
          }),
        ],
      }),
    );
    await appManual.init();
    const manualDs = appManual.get(DataSource);
    expect(manualDs.isInitialized).toBe(false);
    await expect(typeormCheck(manualDs)()).rejects.toThrow(/not initialized/);
    await manualDs.initialize();
    await typeormCheck(manualDs)();
    await appManual.close();
    expect(manualDs.isInitialized).toBe(false);
  });

  test("validates configuration errors and rejects SQLCipher key and missing data source", async () => {
    expect(() =>
      TypeOrmModule.forRoot({ type: "better-sqlite3", database: ":memory:", retryAttempts: -1 }),
    ).toThrow(TypeOrmConfigurationError);
    expect(() =>
      TypeOrmModule.forRoot({ type: "better-sqlite3", database: ":memory:", acquireTimeout: 0 }),
    ).toThrow(TypeOrmConfigurationError);
    expect(() => TypeOrmModule.forRootAsync({} as never)).toThrow(TypeOrmConfigurationError);
    expect(() => TypeOrmModule.forFeature(null as never)).toThrow(TypeOrmConfigurationError);

    const keyApp = createApp(
      defineModule({
        name: "KeyApp",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            key: "not-supported",
          }),
        ],
      }),
    );
    await expect(keyApp.init()).rejects.toThrow();

    const missingApp = createApp(
      defineModule({
        name: "MissingDsApp",
        imports: [TypeOrmModule.forFeature([Cat], "missing")],
      }),
    );
    try {
      await missingApp.init();
      throw new Error("Expected missing data source error");
    } catch (err) {
      expect(String(err)).toContain("missing");
      expect(err instanceof Error && err.cause instanceof TypeOrmDataSourceNotFoundError).toBe(
        true,
      );
    }

    // Initialization error wraps attempts cleanly
    const initErr = new TypeOrmInitializationError("x", 3);
    expect(initErr.dataSource).toBe("x");
    expect(initErr.attempts).toBe(3);
  });

  test("defaults global to true across sibling modules, restricts visibility when global: false without decorator bypass, and validates global type", async () => {
    expect(() =>
      TypeOrmModule.forRoot({
        type: "better-sqlite3",
        database: ":memory:",
        global: "yes" as unknown as boolean,
      }),
    ).toThrow(TypeOrmConfigurationError);
    expect(() =>
      TypeOrmModule.forRootAsync({
        global: 1 as unknown as boolean,
        useFactory: () => ({ type: "better-sqlite3" as const, database: ":memory:" }),
      }),
    ).toThrow(TypeOrmConfigurationError);

    @Injectable()
    class SiblingService {
      @InjectDataSource()
      readonly ds!: DataSource;
    }

    @Module({ providers: [SiblingService], exports: [SiblingService] })
    class SiblingModule {}

    const globalApp = createApp(
      defineModule({
        name: "GlobalTypeOrmApp",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
          }),
          SiblingModule,
        ],
      }),
    );
    await globalApp.init();
    expect(globalApp.get(SiblingService).ds).toBe(globalApp.get(DataSource));
    await globalApp.close();

    const privateApp = createApp(
      defineModule({
        name: "PrivateTypeOrmApp",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            global: false,
          }),
          SiblingModule,
        ],
      }),
    );
    try {
      await privateApp.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect((error as Error).cause).toBeInstanceOf(TypeOrmDataSourceNotFoundError);
    }

    const privateAsyncApp = createApp(
      defineModule({
        name: "PrivateAsyncTypeOrmApp",
        imports: [
          TypeOrmModule.forRootAsync({
            global: false,
            useFactory: () => ({ type: "better-sqlite3" as const, database: ":memory:" }),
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
      expect((error as Error).cause).toBeInstanceOf(TypeOrmDataSourceNotFoundError);
    }
  });

  test("brands transaction errors for shared sunx symbols and exports matching prefixed aliases", () => {
    expect(TypeOrmTransactionFinishedError).toBe(TransactionFinishedError);
    expect(TypeOrmAcquireTimeoutError).toBe(AcquireTimeoutError);

    const finished = new TransactionFinishedError() as unknown as Record<PropertyKey, unknown>;
    const timeout = new AcquireTimeoutError("default", 25) as unknown as Record<
      PropertyKey,
      unknown
    >;
    expect(finished[Symbol.for("sunx:tx:finished")]).toBe(true);
    expect(timeout[Symbol.for("sunx:tx:acquire-timeout")]).toBe(true);
    expect(finished[Symbol.for("sunx:tx:acquire-timeout")]).toBeUndefined();
    expect(timeout[Symbol.for("sunx:tx:finished")]).toBeUndefined();
  });
});
