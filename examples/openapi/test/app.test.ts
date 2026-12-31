import { expect, test } from "bun:test";
import { buildSdk, createOpenApiApp } from "../src/index.ts";

test("openapi serves /openapi.json and generates typed TS SDK + TanStack helpers", async () => {
  await using app = await createOpenApiApp();
  await app.bootstrap();

  const res = await app.inject("/openapi.json");
  expect(res.status).toBe(200);
  const spec = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
  expect(spec.openapi).toStartWith("3.1");
  expect("/books" in spec.paths).toBe(true);

  const { sdk } = buildSdk();
  expect(sdk).toContain("export function createApiClient(");
  expect(sdk).toContain("QueryOptions");
});
