import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("timing emits W3C Server-Timing header with custom and total metrics", async () => {
  await using app = await createApp();
  const res = await app.inject("/work");
  const header = res.headers.get("server-timing") ?? "";
  expect(header).toContain("db;");
  expect(header).toContain("total;");
});
