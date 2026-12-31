import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("health serves /livez and /readyz reflecting dependency readiness", async () => {
  await using okApp = await createApp(true);
  expect((await okApp.inject("/livez")).status).toBe(200);
  expect((await okApp.inject("/readyz")).status).toBe(200);

  await using downApp = await createApp(false);
  expect((await downApp.inject("/livez")).status).toBe(200);
  expect((await downApp.inject("/readyz")).status).toBe(503);
});
