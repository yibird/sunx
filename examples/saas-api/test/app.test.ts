import { expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";
import { createSaasAppModule } from "../src/app.module.ts";

test("saas-api reference app serves static healthz, CRUD API, security headers, OpenAPI spec, MCP, and DevTools", async () => {
  await using app = await HttpFactory.create(createSaasAppModule({ devTools: true }), {
    logger: false,
  });
  await app.bootstrap();

  const health = await app.inject("/healthz");
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ ok: true, service: "saas-api" });

  // CORS + Helmet headers applied
  expect(health.headers.get("access-control-allow-origin")).toBe("*");
  expect(health.headers.get("x-content-type-options")).toBe("nosniff");

  // Unknown user -> 404
  expect((await app.inject("/api/users/missing")).status).toBe(404);

  // Invalid email -> 400/422 validation error
  const invalid = await app.inject({
    method: "POST",
    path: "/api/users",
    json: { name: "Bad", email: "not-an-email" },
  });
  expect(invalid.status).toBeGreaterThanOrEqual(400);
  expect(invalid.status).toBeLessThan(500);

  const created = await app.inject({
    method: "POST",
    path: "/api/users",
    json: { name: "Grace", email: "grace@example.com" },
  });
  expect(created.status).toBe(201);

  const spec = await app.inject("/openapi.json");
  expect(spec.status).toBe(200);

  // MCP create_user + invalid args + list_users
  const mcpBad = await app.inject({
    method: "POST",
    path: "/mcp",
    json: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_user", arguments: { name: "X", email: "invalid" } },
    },
  });
  expect(((await mcpBad.json()) as { error: { code: number } }).error.code).toBe(-32602);

  const mcpCreate = await app.inject({
    method: "POST",
    path: "/mcp",
    json: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_user", arguments: { name: "Alan", email: "alan@example.com" } },
    },
  });
  expect(mcpCreate.status).toBe(200);

  const mcp = await app.inject({
    method: "POST",
    path: "/mcp",
    json: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_users", arguments: {} },
    },
  });
  expect(mcp.status).toBe(200);
  const body = (await mcp.json()) as { result: { structuredContent: { name: string }[] } };
  expect(body.result.structuredContent.length).toBe(3);

  // DevTools exposes routes & recorded traces
  const routes = (await (await app.inject("/__sunx/api/routes")).json()) as {
    routes: { path: string }[];
  };
  expect(routes.routes.some((r) => r.path === "/healthz")).toBe(true);
  const traces = (await (await app.inject("/__sunx/api/traces")).json()) as {
    traces: { path: string }[];
  };
  expect(traces.traces.length).toBeGreaterThan(0);
});
