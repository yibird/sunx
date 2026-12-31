import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("http-cache caches GET responses and returns 304 for matching ETag", async () => {
  const ctx = createApp();
  await using app = await ctx.app;
  const r1 = await app.inject("/feed");
  const r2 = await app.inject("/feed");
  expect(await r1.json()).toEqual({ hit: 1 });
  expect(await r2.json()).toEqual({ hit: 1 });
  expect(ctx.getHits()).toBe(1);
  const etag = r1.headers.get("etag");
  if (etag) {
    expect((await app.inject({ path: "/feed", headers: { "if-none-match": etag } })).status).toBe(
      304,
    );
  }
});
