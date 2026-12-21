import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createApp,
  createToken,
  defineModule,
  EVENT_BUS,
  inject,
  Injectable,
  LifecycleError,
  type Logger,
} from "@sunxjs/core";
import { SQL } from "bun";
import {
  SQL_EVENTS,
  Sql,
  SqlClosedError,
  SqlConnectionError,
  SqlManager,
  SqlModule,
  unwrapSql,
} from "../index.ts";
import { createMemorySql, verifySqlManagerContract } from "../src/testing/contracts.ts";

test("SqlModule.forRoot(url) registers native Bun.SQL, injects via Sql, and verifies health", async () => {
  const dbModule = SqlModule.forRoot("sqlite://:memory:");
  const events: string[] = [];

  @Injectable(Sql)
  class PingService {
    constructor(private readonly sql: SQL) {}

    async ping(): Promise<number> {
      const [row] = await this.sql<{ ok: number }[]>`SELECT 1 AS ok`;
      return row?.ok ?? 0;
    }

    usesInject(): boolean {
      return inject(Sql) === this.sql;
    }
  }

  const listenerToken = createToken<true>("test:event-listener");
  const feature = defineModule({
    name: "PingFeature",
    imports: [dbModule],
    providers: [
      PingService,
      {
        provide: listenerToken,
        inject: [EVENT_BUS],
        useFactory: (bus) => {
          for (const name of Object.values(SQL_EVENTS)) {
            bus.on(name, () => {
              events.push(name);
            });
          }
          return true as const;
        },
      },
    ],
    exports: [PingService],
  });

  const app = createApp({ name: "SqlUrlApp", imports: [feature, dbModule] });
  await app.init();
  await app.start();

  const sql = app.get(Sql);
  const manager = app.get(SqlModule.manager());
  expect(sql).toBeInstanceOf(SQL);
  expect(unwrapSql(sql)).toBeInstanceOf(SQL); // 支持运行时动态挂载观测器，底层句柄仍可解包为原生 Bun.SQL
  expect(manager).toBeInstanceOf(SqlManager);
  expect(manager.name).toBe("default");
  expect(manager.adapter).toBe("sqlite");
  expect(SqlModule.token()).toBe(Sql);
  expect(SqlModule.token("default")).toBe(Sql);
  expect(SqlModule.manager()).toBe(SqlModule.manager("default"));

  expect(await app.get(PingService).ping()).toBe(1);

  const health = await manager.check();
  expect(health.name).toBe("default");
  expect(health.status).toBe("up");
  expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  expect(health.error).toBeUndefined();

  await app.close();
  expect(manager.closed).toBe(true);

  const afterClose = await manager.check();
  expect(afterClose.status).toBe("down");
  expect(afterClose.error).toBeInstanceOf(SqlClosedError);
  await expect(manager.verify()).rejects.toBeInstanceOf(SqlClosedError);

  expect(events).toContain(SQL_EVENTS.connectionVerified);
  expect(events).toContain(SQL_EVENTS.connectionHealthChecked);
  expect(events).toContain(SQL_EVENTS.connectionClosed);
});

test("SqlModule.forRoot(URL) supports file URL instance", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sunx-sql-url-"));
  try {
    const dbFile = join(tempDir, "test.db");
    const dbModule = SqlModule.forRoot(pathToFileURL(dbFile));
    const app = createApp({ name: "SqlUrlObj", imports: [dbModule] });
    await app.init();
    const [row] = await app.get(Sql)<{ v: number }[]>`SELECT 42 AS v`;
    expect(row?.v).toBe(42);
    await app.close();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SqlModule supports multiple named connections, sql(obj) helper, identifier quoting, and transactions", async () => {
  const primary = SqlModule.forRoot({
    adapter: "sqlite",
    filename: ":memory:",
  });
  const analytics = SqlModule.forRoot({
    name: "analytics",
    adapter: "sqlite",
    filename: ":memory:",
    closeTimeout: 2_000,
  });

  const app = createApp({ name: "MultiDbApp", imports: [primary, analytics] });
  await app.init();
  await app.start();

  const db = app.get(Sql);
  const analyticsDb = app.get(SqlModule.token("analytics"));
  const analyticsMgr = app.get(SqlModule.manager("analytics"));

  expect(db).not.toBe(analyticsDb);
  expect(analyticsMgr.name).toBe("analytics");
  expect(analyticsMgr.closeTimeout).toBe(2_000);

  await db`CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`;
  await analyticsDb`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL)`;

  // 对象展开插入 + 标识符引用 + 防注入参数化
  const evilName = "x'); DROP TABLE items; --";
  const [inserted] = await db<{ id: number; name: string }[]>`
    INSERT INTO ${db("items")} ${db({ name: evilName })}
    RETURNING id, name
  `;
  expect(inserted?.name).toBe(evilName);

  // 事务提交与回滚
  await db.begin(async (tx) => {
    await tx`INSERT INTO items (name) VALUES (${"committed"})`;
  });

  await expect(
    db.begin(async (tx) => {
      await tx`INSERT INTO items (name) VALUES (${"rolled-back"})`;
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");

  // Savepoint 局部回滚
  await db.begin(async (tx) => {
    await tx`INSERT INTO items (name) VALUES (${"outer"})`;
    try {
      await tx.savepoint("inner_sp", async (sp) => {
        await sp`INSERT INTO items (name) VALUES (${"inner-aborted"})`;
        throw new Error("abort savepoint");
      });
    } catch {
      // swallow to preserve outer tx
    }
  });

  const rows = await db<{ name: string }[]>`SELECT name FROM items ORDER BY id`;
  expect(rows.map((r) => r.name)).toEqual([evilName, "committed", "outer"]);

  await analyticsDb`INSERT INTO events ${analyticsDb({ kind: "signup" })}`;
  const evs = await analyticsDb<{ kind: string }[]>`SELECT kind FROM events`;
  expect(evs.map((e) => e.kind)).toEqual(["signup"]);

  await app.close();
});

test("SqlModule.forRootAsync injects dependencies and isolates throwing logger/event listeners", async () => {
  const URL_TOKEN = createToken<string>("test:db-url");
  const configMod = defineModule({
    name: "TestConfig",
    providers: [{ provide: URL_TOKEN, useValue: "sqlite://:memory:" }],
    exports: [URL_TOKEN],
  });

  const throwingLogger: Logger = {
    level: "debug",
    debug() {
      throw new Error("logger debug failed");
    },
    info() {
      throw new Error("logger info failed");
    },
    warn() {
      throw new Error("logger warn failed");
    },
    error() {
      throw new Error("logger error failed");
    },
    child() {
      throw new Error("logger child failed");
    },
  };

  const dbMod = SqlModule.forRootAsync({
    name: "reporting",
    imports: [configMod],
    inject: [URL_TOKEN],
    useFactory: async (url) => ({
      url,
      adapter: "sqlite" as const,
      logger: throwingLogger,
    }),
  });

  const listenerToken = createToken<true>("test:throwing-listener");
  const listenerMod = defineModule({
    name: "ThrowingListenerMod",
    providers: [
      {
        provide: listenerToken,
        inject: [EVENT_BUS],
        useFactory: (bus) => {
          bus.on(SQL_EVENTS.connectionVerified, () => {
            throw new Error("listener boom");
          });
          return true as const;
        },
      },
    ],
  });

  const app = createApp({ name: "AsyncSqlApp", imports: [listenerMod, dbMod] });
  await app.init();
  await app.start();

  const [row] = await app.get(SqlModule.token("reporting"))<{ ok: number }[]>`SELECT 1 AS ok`;
  expect(row?.ok).toBe(1);
  expect((await app.get(SqlModule.manager("reporting")).check()).status).toBe("up");

  await app.close();
});

test("duplicate SqlModule registrations with the same connection name fail fast", async () => {
  const dbA = SqlModule.forRoot("sqlite://:memory:");
  const dbB = SqlModule.forRoot("sqlite://:memory:");
  const app = createApp({ name: "DupSqlApp", imports: [dbA, dbB] });
  await expect(app.init()).rejects.toThrow();
  await app.close();
});

test("verifyConnection fails startup with SqlConnectionError on unreachable sqlite file, and skips when false", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sunx-sql-missing-"));
  try {
    const missingDb = join(tempDir, "does-not-exist.db");
    const url = `sqlite://${missingDb.replaceAll("\\", "/")}?mode=ro`;

    const failMod = SqlModule.forRoot({
      name: "broken",
      url,
      adapter: "sqlite",
      verifyConnection: true,
    });
    const failApp = createApp({ name: "FailVerifyApp", imports: [failMod] });
    let caught: unknown;
    try {
      await failApp.init();
    } catch (err) {
      caught = err;
    } finally {
      await failApp.close();
    }
    expect(caught).toBeInstanceOf(LifecycleError);
    const sqlErr = (caught as LifecycleError).cause;
    expect(sqlErr).toBeInstanceOf(SqlConnectionError);
    expect((sqlErr as SqlConnectionError).connectionName).toBe("broken");
    expect((sqlErr as SqlConnectionError).cause).toBeDefined();

    const skipMod = SqlModule.forRoot({
      name: "skipped",
      url,
      adapter: "sqlite",
      verifyConnection: false,
    });
    const skipApp = createApp({ name: "SkipVerifyApp", imports: [skipMod] });
    await skipApp.init();
    const health = await skipApp.get(SqlModule.manager("skipped")).check();
    expect(health.status).toBe("down");
    expect(health.error).toBeDefined();
    await skipApp.close();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("verifySqlManagerContract passes for SqlManager backed by createMemorySql", async () => {
  await verifySqlManagerContract(
    () =>
      new SqlManager({
        name: "contract",
        sql: createMemorySql(),
      }),
  );
});

test("SqlManager supports await using via Symbol.asyncDispose", async () => {
  let ref: SqlManager;
  {
    await using manager = new SqlManager({
      name: "disposable",
      sql: createMemorySql(),
    });
    ref = manager;
    expect((await manager.check()).status).toBe("up");
  }
  expect(ref.closed).toBe(true);
});
