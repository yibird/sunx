import { expect, test } from "bun:test";
import { bindSqlHandle, SqlConfigurationError, SqlManager, SqlModule, traceSql } from "../index.ts";
import { createMemorySql } from "../src/testing/contracts.ts";

test("SqlModule.forRoot validates URLs, option shapes, names, timeouts, and observer options eagerly", () => {
  expect(() => SqlModule.forRoot("")).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot("   ")).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot("sqlite://:memory:", { url: "sqlite://other" } as never)).toThrow(
    SqlConfigurationError,
  );
  expect(() => SqlModule.forRoot("sqlite://:memory:", { filename: ":memory:" } as never)).toThrow(
    SqlConfigurationError,
  );
  expect(() => SqlModule.forRoot("sqlite://:memory:", [] as never)).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot(null as never)).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot([] as never)).toThrow(SqlConfigurationError);
  expect(() =>
    SqlModule.forRoot({ adapter: "sqlite", filename: ":memory:" } as never, {} as never),
  ).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ url: "   " })).toThrow(SqlConfigurationError);

  expect(() => SqlModule.forRoot({ name: "" })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ name: " lead" })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ name: "trail " })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ name: 123 as never })).toThrow(SqlConfigurationError);

  expect(() => SqlModule.forRoot({ verifyConnection: "yes" as never })).toThrow(
    SqlConfigurationError,
  );
  expect(() => SqlModule.forRoot({ closeTimeout: -1 })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ closeTimeout: Number.NaN })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ closeTimeout: Number.POSITIVE_INFINITY })).toThrow(
    SqlConfigurationError,
  );
  expect(() => SqlModule.forRoot({ observer: {} as never })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ observers: "bad" as never })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ observers: [{} as never] })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ sanitize: "bad" as never })).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRoot({ maxStatementLength: 0 })).toThrow(SqlConfigurationError);
});

test("SqlModule.forRootAsync validates wrapper config and rejects conflicting factory name", async () => {
  expect(() => SqlModule.forRootAsync(null as never)).toThrow(SqlConfigurationError);
  expect(() => SqlModule.forRootAsync({} as never)).toThrow(SqlConfigurationError);
  expect(() =>
    SqlModule.forRootAsync({ inject: "bad" as never, useFactory: () => "sqlite://:memory:" }),
  ).toThrow(SqlConfigurationError);
  expect(() =>
    SqlModule.forRootAsync({ imports: "bad" as never, useFactory: () => "sqlite://:memory:" }),
  ).toThrow(SqlConfigurationError);
  expect(() =>
    SqlModule.forRootAsync({ name: " bad", useFactory: () => "sqlite://:memory:" }),
  ).toThrow(SqlConfigurationError);

  const { createApp, ProviderCreationError } = await import("@sunxjs/core");
  const mod = SqlModule.forRootAsync({
    name: "primary",
    useFactory: () => ({ name: "other", adapter: "sqlite", filename: ":memory:" }),
  });
  const app = createApp({ name: "ConflictNameApp", imports: [mod] });
  let caught: unknown;
  try {
    await app.init();
  } catch (err) {
    caught = err;
  } finally {
    await app.close();
  }
  expect(caught).toBeInstanceOf(ProviderCreationError);
  expect((caught as InstanceType<typeof ProviderCreationError>).cause).toBeInstanceOf(
    SqlConfigurationError,
  );
});

test("SqlManager, traceSql, and bindSqlHandle reject invalid inputs", async () => {
  const sql = createMemorySql();
  expect(() => new SqlManager({ name: "", sql })).toThrow(SqlConfigurationError);
  expect(() => new SqlManager({ name: "ok", sql, closeTimeout: -1 })).toThrow(
    SqlConfigurationError,
  );
  const manager = new SqlManager({ name: "ok", sql });
  await expect(manager.close({ timeout: -5 })).rejects.toThrow(SqlConfigurationError);

  expect(() => traceSql(null as never)).toThrow(SqlConfigurationError);
  expect(() => traceSql(sql, { observer: { onOperation() {} }, sanitize: 123 as never })).toThrow(
    SqlConfigurationError,
  );
  expect(() => traceSql(sql, { observer: { onOperation() {} }, maxStatementLength: -1 })).toThrow(
    SqlConfigurationError,
  );

  expect(() => bindSqlHandle(null as never, sql)).toThrow(SqlConfigurationError);
  expect(() => bindSqlHandle({}, null as never)).toThrow(SqlConfigurationError);

  await manager.close({ timeout: 0 });
});
