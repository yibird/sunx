import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("helmet attaches standard browser security headers", async () => {
  await using app = await createApp();
  const res = await app.inject("/hello");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("x-frame-options")).toBeTruthy();
  expect(res.headers.get("referrer-policy")).toBeTruthy();
});
