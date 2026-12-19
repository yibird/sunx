import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
  bindSqlHandle,
  detectSqlAdapter,
  sanitizeSql,
  traceSql,
  unwrapSql,
  type SqlObservation,
} from "../index.ts";
import { createMemorySql } from "../src/testing/contracts.ts";

test("traceSql returns original client when no observer is provided", async () => {
  const raw = createMemorySql();
  expect(traceSql(raw)).toBe(raw);
  expect(traceSql(raw, {})).toBe(raw);
  expect(traceSql(raw, { observers: [] })).toBe(raw);
  expect(detectSqlAdapter(raw)).toBe("sqlite");
  await raw.close({ timeout: 0 });
});

test("traceSql preserves instanceof SQL, hides bound parameters, and keeps queries lazy", async () => {
  const observations: SqlObservation[] = [];
  const raw = createMemorySql();
  const traced = traceSql(raw, {
    name: "primary",
    observer: {
      onOperation(obs) {
        observations.push(obs);
      },
    },
  });

  expect(traced).not.toBe(raw);
  expect(traced).toBeInstanceOf(SQL);
  expect(typeof traced).toBe("function");
  expect(unwrapSql(traced)).toBe(raw);

  await traced`CREATE TABLE secrets (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL)`;

  // 辅助参数与标识符引用不应触发独立观测
  const insertHelper = traced({ token: "s3cr3t-value-xyz" });
  const tableIdent = traced("secrets");
  const beforeInsertCount = observations.length;

  // 懒查询在 await / execute() 前不应触发观测
  const pendingInsert = traced`INSERT INTO ${tableIdent} ${insertHelper} RETURNING id`;
  expect(observations.length).toBe(beforeInsertCount);

  const inserted = await pendingInsert;
  expect(inserted[0]?.id).toBe(1);
  expect(observations.length).toBe(beforeInsertCount + 1);
  const insertObs = observations.at(-1)!;
  expect(insertObs.operation).toBe("query");
  expect(insertObs.adapter).toBe("sqlite");
  expect(insertObs.connection).toBe("primary");
  expect(insertObs.outcome).toBe("ok");
  expect(insertObs.command).toBe("INSERT");
  expect(insertObs.rowCount).toBe(1);
  expect(insertObs.statement).not.toContain("s3cr3t-value-xyz");

  // 模板参数值绝不进入 statement
  const secretToken = "super-secret-password-99999";
  const rows = await traced`SELECT id FROM secrets WHERE token = ${secretToken}`.values();
  expect(rows.length).toBe(0);
  const selectObs = observations.at(-1)!;
  expect(selectObs.command).toBe("SELECT");
  expect(selectObs.statement).toBe("SELECT id FROM secrets WHERE token = ?");
  expect(selectObs.statement).not.toContain(secretToken);

  // 调用方在 .then() 内抛错不应把 SQL 观测误记为 error
  await expect(
    traced`SELECT 1 AS ok`.then(() => {
      throw new Error("caller-error");
    }),
  ).rejects.toThrow("caller-error");
  expect(observations.at(-1)?.outcome).toBe("ok");

  await traced.close({ timeout: 0 });
  expect(observations.at(-1)?.operation).toBe("close");
  expect(observations.at(-1)?.outcome).toBe("ok");
});

test("traceSql traces unsafe(), file(), cancel(), transactions, savepoints, and isolates observer errors", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sunx-sql-file-"));
  try {
    const sqlFile = join(tempDir, "query.sql");
    writeFileSync(sqlFile, "SELECT ? AS val", "utf8");

    const observations: SqlObservation[] = [];
    const traced = traceSql(createMemorySql(), {
      observer: {
        onOperation() {
          throw new Error("sync observer crash");
        },
      },
      observers: [
        {
          async onOperation() {
            throw new Error("async observer crash");
          },
        },
        {
          onOperation(obs) {
            observations.push(obs);
          },
        },
      ],
    });

    await traced`CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)`;

    // unsafe 脱敏字面量且不读取 values
    await traced.unsafe("SELECT * FROM logs WHERE body = 'top-secret' AND id = 12345");
    const unsafeObs = observations.at(-1)!;
    expect(unsafeObs.operation).toBe("unsafe");
    expect(unsafeObs.statement).toBe("SELECT * FROM logs WHERE body = '?' AND id = ?");
    expect(unsafeObs.statement).not.toContain("top-secret");
    expect(unsafeObs.statement).not.toContain("12345");

    // file() 记录文件名而非参数
    const fileRes = await traced.file<{ val: number }[]>(sqlFile, [777]);
    expect(fileRes[0]?.val).toBe(777);
    const fileObs = observations.at(-1)!;
    expect(fileObs.operation).toBe("file");
    expect(fileObs.statement).toBe(sqlFile);
    expect(fileObs.statement).not.toContain("777");

    // cancel() 记录 cancelled
    const cancelledQuery = traced`SELECT 1`;
    cancelledQuery.cancel();
    await expect(cancelledQuery).rejects.toThrow();
    expect(observations.at(-1)?.outcome).toBe("cancelled");

    // transaction + savepoint 透传追踪且支持 unwrapSql(tx)
    let rawTxFromInside: SQL | undefined;
    await traced.begin(async (tx) => {
      expect(tx).toBeInstanceOf(SQL);
      rawTxFromInside = unwrapSql(tx);
      expect(rawTxFromInside).toBeInstanceOf(SQL);
      expect(rawTxFromInside).not.toBe(tx);
      await tx`INSERT INTO logs (body) VALUES (${"in-tx"})`;
      await tx.savepoint("sp_a", async (sp) => {
        await sp`INSERT INTO logs (body) VALUES (${"in-sp"})`;
      });
    });
    expect(observations.some((o) => o.operation === "savepoint" && o.outcome === "ok")).toBe(true);
    expect(observations.some((o) => o.operation === "transaction" && o.outcome === "ok")).toBe(
      true,
    );

    // 事务回滚记录 error
    await expect(
      traced.transaction(async (tx) => {
        await tx`INSERT INTO logs (body) VALUES (${"abort"})`;
        throw new Error("tx-fail");
      }),
    ).rejects.toThrow("tx-fail");
    expect(observations.at(-1)?.operation).toBe("transaction");
    expect(observations.at(-1)?.outcome).toBe("error");

    await traced.connect();
    expect(observations.at(-1)?.operation).toBe("connect");
    expect(observations.at(-1)?.outcome).toBe("ok");

    await traced.close({ timeout: 0 });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("sanitizeSql removes comments, redacts literals and numbers, preserves identifiers, and truncates", () => {
  expect(
    sanitizeSql(`
      -- secret note
      SELECT "user_1", \`order_2\`, user_123
      FROM users /* inline comment */
      WHERE email = 'a''b@example.com'
        AND pwd = 'x\\'y'
        AND bio = $tag$private text$tag$
        AND raw = $$more private$$
        AND age >= 18 AND score > 3.14e-2 AND mask = 0xff
    `),
  ).toBe(
    `SELECT "user_1", \`order_2\`, user_123 FROM users WHERE email = '?' AND pwd = '?' AND bio = '?' AND raw = '?' AND age >= ? AND score > ? AND mask = ?`,
  );

  expect(sanitizeSql("SELECT * FROM users WHERE name = 'abcdef'", 16)).toBe("SELECT * FROM...");
  expect(() => sanitizeSql("SELECT 1", 0)).toThrow();
});

test("bindSqlHandle and unwrapSql resolve nested wrapper chains to the root Bun.SQL handle", async () => {
  const raw = createMemorySql();
  const wrapperA = { kind: "a" };
  const wrapperB = { kind: "b" };
  bindSqlHandle(wrapperA, raw);
  bindSqlHandle(wrapperB, wrapperA as unknown as SQL);

  expect(unwrapSql(raw)).toBe(raw);
  expect(unwrapSql(wrapperA)).toBe(raw);
  expect(unwrapSql(wrapperB)).toBe(raw);
  expect(unwrapSql(null)).toBeUndefined();
  expect(unwrapSql("not-sql")).toBeUndefined();
  expect(unwrapSql({})).toBeUndefined();

  await raw.close({ timeout: 0 });
});
