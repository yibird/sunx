import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("etag emits weak ETag and serves 304 on If-None-Match", async () => {
  await using app = await createApp();
  const r1 = await app.inject("/doc");
  const tag = r1.headers.get("etag");
  expect(tag).toStartWith('W/"');
  const r2 = await app.inject({ path: "/doc", headers: { "if-none-match": tag! } });
  expect(r2.status).toBe(304);
});
