import { expect, test } from "bun:test";
import { createPaymentPipeline } from "../src/index.ts";

test("resilience pipeline retries transient errors and falls back when exhausted", async () => {
  const pipe = createPaymentPipeline();
  let attempts = 0;
  const recovered = await pipe.execute(async () => {
    if (++attempts < 2) throw new Error("flaky");
    return { status: "ok" as const };
  });
  expect(recovered).toEqual({ status: "ok" });
  expect(attempts).toBe(2);

  const degraded = await pipe.execute(async () => {
    throw new Error("always-down");
  });
  expect(degraded).toEqual({ status: "degraded" });
});
