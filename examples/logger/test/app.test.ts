import { expect, test } from "bun:test";
import { createLoggerApp } from "../src/index.ts";

test("logger propagates W3C traceparent and redacts sensitive fields", async () => {
  const { app: appP, memory } = createLoggerApp();
  await using app = await appP;
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const res = await app.inject({
    path: "/api/ping",
    headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
  });
  expect(res.status).toBe(200);
  expect((await res.json()) as { traceId: string }).toEqual({ traceId });
  const hit = memory.records.find((r) => r.entry.message === "handling ping");
  expect(hit?.entry.traceId).toBe(traceId);
  expect(hit?.formatted).not.toContain("secret-value");
});
