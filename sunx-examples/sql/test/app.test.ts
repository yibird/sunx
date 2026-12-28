import { expect, test } from "bun:test";
import { Sql } from "@sunxjs/sql";
import { createSqlApp, sanitizeSql } from "../src/index.ts";

test("sql connects to native Bun.SQL sqlite :memory:, traces queries, and sanitizes literals", async () => {
  const { app, seen } = createSqlApp();
  await app.init();
  try {
    const sql = app.get(Sql);
    await sql`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
    await sql`INSERT INTO items (name) VALUES (${"widget"})`;
    const rows = (await sql`SELECT name FROM items`) as { name: string }[];
    expect(rows).toEqual([{ name: "widget" }]);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(sanitizeSql("SELECT * FROM users WHERE email = 'a@b.com'")).not.toContain("a@b.com");
  } finally {
    await app.close();
  }
});
