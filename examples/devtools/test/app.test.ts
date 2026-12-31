import { expect, test } from "bun:test";
import { createDevToolsApp } from "../src/index.ts";

test("devtools dashboard exposes routes, traces, and real DI graph in development", async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    await using app = await createDevToolsApp();
    await app.bootstrap();

    expect((await app.inject("/api/hello")).status).toBe(200);
    expect((await app.inject("/__sunx")).status).toBe(200);

    const graph = (await (await app.inject("/__sunx/api/graph")).json()) as {
      modules: { name: string }[];
    };
    expect(graph.modules.some((m) => m.name === "DevToolsDemo")).toBe(true);

    const traces = (await (await app.inject("/__sunx/api/traces")).json()) as {
      traces: { path: string }[];
    };
    expect(traces.traces.some((t) => t.path === "/api/hello")).toBe(true);
  } finally {
    process.env.NODE_ENV = prev;
  }
});
