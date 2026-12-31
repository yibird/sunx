import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("cors allows configured origin and responds to OPTIONS preflight", async () => {
  await using app = await createApp();
  const pre = await app.inject({
    method: "OPTIONS",
    path: "/items",
    headers: {
      origin: "https://app.sunx.dev",
      "access-control-request-method": "GET",
    },
  });
  expect(pre.status).toBe(204);
  expect(pre.headers.get("access-control-allow-origin")).toBe("https://app.sunx.dev");
  expect(pre.headers.get("access-control-allow-credentials")).toBe("true");
});
