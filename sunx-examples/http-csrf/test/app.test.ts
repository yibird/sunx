import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("csrf blocks cross-site origin and allows trusted origin", async () => {
  await using app = await createApp();
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/submit",
        headers: { origin: "https://evil.test" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/submit",
        headers: { origin: "https://app.sunx.dev" },
      })
    ).status,
  ).toBe(201);
});
