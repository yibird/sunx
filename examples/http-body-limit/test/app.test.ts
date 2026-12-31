import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("body-limit admits small bodies and rejects oversized payloads with 413", async () => {
  await using app = await createApp();
  expect((await app.inject({ method: "POST", path: "/upload", body: "hello" })).status).toBe(201);
  expect((await app.inject({ method: "POST", path: "/upload", body: "x".repeat(64) })).status).toBe(
    413,
  );
});
