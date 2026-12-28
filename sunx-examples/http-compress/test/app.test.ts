import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("compress negotiates gzip encoding for compressible responses", async () => {
  await using app = await createApp();
  const res = await app.inject({ path: "/large", headers: { "accept-encoding": "gzip" } });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBe("gzip");
});
