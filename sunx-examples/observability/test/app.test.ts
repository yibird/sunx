import { expect, test } from "bun:test";
import { createObservabilityApp } from "../src/index.ts";

test("observability auto-instruments HTTP and renders Prometheus metrics", async () => {
  const { app: appP } = createObservabilityApp();
  await using app = await appP;
  await app.bootstrap();

  expect((await app.inject("/api/work")).status).toBe(200);
  const metrics = await (await app.inject("/metrics")).text();
  expect(metrics).toContain("sunx_demo_");
  expect(metrics).toContain("/api/work");
});
