import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("ip-filter enforces CIDR allowlist and higher-precedence denylist", async () => {
  await using app = await createApp();
  expect((await app.inject({ path: "/internal", remoteAddress: "10.0.0.5" })).status).toBe(200);
  expect((await app.inject({ path: "/internal", remoteAddress: "10.0.0.99" })).status).toBe(403);
  expect((await app.inject({ path: "/internal", remoteAddress: "203.0.113.1" })).status).toBe(403);
});
