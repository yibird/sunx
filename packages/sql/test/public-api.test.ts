import { expect, test } from "bun:test";
import * as sqlPkg from "../index.ts";
import * as sqlTesting from "../src/testing/contracts.ts";

const RUNTIME_EXPORTS = [
  "ACQUIRE_TIMEOUT_BRAND",
  "DEFAULT_SQL_CLOSE_TIMEOUT",
  "DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS",
  "SQL_EVENTS",
  "Sql",
  "SqlClosedError",
  "SqlConfigurationError",
  "SqlConnectionError",
  "SqlError",
  "SqlManager",
  "SqlModule",
  "SqliteTurnCoordinator",
  "TRANSACTION_FINISHED_BRAND",
  "bindSqlHandle",
  "classifySqlError",
  "detectSqlAdapter",
  "getSqliteTurnCoordinator",
  "isAcquireTimeoutError",
  "isTransactionFinishedError",
  "sanitizeSql",
  "traceSql",
  "unwrapSql",
].sort();

const TESTING_EXPORTS = ["createMemorySql", "verifySqlManagerContract"].sort();

test("@sunxjs/sql runtime public API is fixed with no default export", () => {
  expect(Object.keys(sqlPkg).sort()).toEqual(RUNTIME_EXPORTS);
  expect((sqlPkg as Record<string, unknown>).default).toBeUndefined();
  expect(Object.keys(sqlTesting).sort()).toEqual(TESTING_EXPORTS);
  expect(typeof sqlPkg.SqlManager.prototype[Symbol.asyncDispose]).toBe("function");
  expect(Object.isFrozen(sqlPkg.SQL_EVENTS)).toBe(true);
});

test("public error classes preserve names, inheritance, causes, and structured fields", () => {
  const cause = new Error("root-cause");
  const base = new sqlPkg.SqlError("base", { cause });
  const config = new sqlPkg.SqlConfigurationError("bad config", { cause });
  const conn = new sqlPkg.SqlConnectionError("primary", "connect failed", { cause });
  const closed = new sqlPkg.SqlClosedError("analytics");

  const all = [base, config, conn, closed];
  for (const err of all) {
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(sqlPkg.SqlError);
  }

  expect(all.map((e) => e.name)).toEqual([
    "SqlError",
    "SqlConfigurationError",
    "SqlConnectionError",
    "SqlClosedError",
  ]);
  expect(base.cause).toBe(cause);
  expect(conn.connectionName).toBe("primary");
  expect(conn.cause).toBe(cause);
  expect(closed.connectionName).toBe("analytics");
  expect(closed.message).toContain("analytics");
});

test("SQL_EVENTS follow <domain>.<subject>.<action> naming convention", () => {
  for (const value of Object.values(sqlPkg.SQL_EVENTS)) {
    expect(value).toMatch(/^sql\.[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/);
  }
});
