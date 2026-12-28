import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("rate-limit allows requests within quota and rejects excess with 429", async () => {
  await using app = await createApp();
  expect((await app.inject("/ping")).status).toBe(200);
  expect((await app.inject("/ping")).status).toBe(200);
  expect((await app.inject("/ping")).status).toBe(429);
});
