import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { DEVTOOLS_COLLECTOR, DevToolsCollector, DevToolsModule } from "../index.ts";

const origEnv = process.env.NODE_ENV;
afterEach(() => {
  process.env.NODE_ENV = origEnv;
});

test("DevToolsModule serves dashboard HTML, overview, routes, traces, graph, and schedule trigger", async () => {
  process.env.NODE_ENV = "development";
  const triggered: string[] = [];

  const ApiCtrl = defineController({ name: "ApiCtrl", path: "/api" }, (r) => {
    r.get("/hello", () => ({ msg: "world" }));
    r.get("/fail", () => new Response("err", { status: 500 }));
  });

  await using app = await HttpFactory.create(
    defineModule({
      name: "DevToolsDemo",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        DevToolsModule.forRoot({
          scheduler: {
            list: () => [{ id: "cleanup" }],
            trigger: (id) => {
              triggered.push(id);
            },
          },
        }),
      ],
      providers: [ApiCtrl],
    }),
    { logger: false },
  );
  await app.bootstrap();

  expect((await app.inject("/api/hello")).status).toBe(200);
  expect((await app.inject("/api/fail")).status).toBe(500);

  const htmlRes = await app.inject("/__sunx");
  expect(htmlRes.status).toBe(200);
  expect(await htmlRes.text()).toContain("Sunx DevTools");

  // Self-exclusion: hitting /__sunx and /__sunx/api/* must NOT record traces
  const routesRes = (await (await app.inject("/__sunx/api/routes")).json()) as {
    routes: { path: string }[];
  };
  expect(routesRes.routes.some((r) => r.path === "/api/hello")).toBe(true);

  const tracesRes = (await (await app.inject("/__sunx/api/traces")).json()) as {
    traces: { path: string; status: number }[];
  };
  expect(tracesRes.traces.length).toBe(2);
  expect(tracesRes.traces.every((t) => !t.path.startsWith("/__sunx"))).toBe(true);
  expect(tracesRes.traces[0]?.path).toBe("/api/fail"); // newest first

  const overview = (await (await app.inject("/__sunx/api/overview")).json()) as {
    routeCount: number;
    latency: { count: number; errorCount: number; p50Ms: number; p95Ms: number };
  };
  expect(overview.routeCount).toBeGreaterThan(0);
  expect(overview.latency.count).toBe(2);
  expect(overview.latency.errorCount).toBe(1);

  const graph = (await (await app.inject("/__sunx/api/graph")).json()) as {
    modules: { name: string }[];
  };
  expect(graph.modules.some((m) => m.name === "DevToolsDemo")).toBe(true);

  const trig = await app.inject({ method: "POST", path: "/__sunx/api/schedules/cleanup/trigger" });
  expect(trig.status).toBe(200);
  expect(triggered).toEqual(["cleanup"]);

  const collector = app.get(DEVTOOLS_COLLECTOR);
  collector.recordLog("info", "hello log");
  const logsRes = (await (await app.inject("/__sunx/api/logs")).json()) as {
    logs: { message: string }[];
  };
  expect(logsRes.logs[0]?.message).toBe("hello log");

  // DevTools routes must carry cross-package OpenAPI exclusion symbol so /__sunx never pollutes openapi.json
  const devToolsRoutes = app.server.routes.filter((r) => r.path.startsWith("/__sunx"));
  expect(devToolsRoutes.length).toBeGreaterThan(0);
  for (const r of devToolsRoutes) {
    expect(
      (r.metadata as ReadonlyMap<symbol, unknown>).get(Symbol.for("sunx:openapi:exclude")),
    ).toBe(true);
  }
});

test("DevToolsCollector enforces ring-buffer bounds and isolates throwing SSE subscribers", () => {
  const c = new DevToolsCollector({ maxTraces: 10, maxLogs: 10 });
  c.subscribe(() => {
    throw new Error("bad-listener");
  });
  for (let i = 1; i <= 25; i++) {
    c.recordTrace({
      method: "GET",
      path: `/p/${i}`,
      status: i % 5 === 0 ? 500 : 200,
      durationMs: i,
    });
    c.recordLog("info", `msg-${i}`);
  }
  const traces = c.traces();
  expect(traces.length).toBe(10);
  expect(traces[0]?.path).toBe("/p/25");
  expect(traces[9]?.path).toBe("/p/16");

  const logs = c.logs();
  expect(logs.length).toBe(10);
  expect(logs[0]?.message).toBe("msg-25");
  expect(logs[9]?.message).toBe("msg-16");

  const stats = c.latencyStats();
  expect(stats.count).toBe(10);
  expect(stats.errorCount).toBe(2); // 20 and 25
  expect(stats.p95Ms).toBeGreaterThanOrEqual(stats.p50Ms);
});

test("DevToolsModule streams live trace and log events over SSE and cleans up on abort", async () => {
  process.env.NODE_ENV = "development";
  await using app = await HttpFactory.create(
    defineModule({
      name: "DevToolsSse",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        DevToolsModule.forRoot(),
      ],
    }),
    { logger: false },
  );
  await app.bootstrap();

  const ac = new AbortController();
  const res = await app.inject({ method: "GET", path: "/__sunx/api/events", signal: ac.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const collector = app.get(DEVTOOLS_COLLECTOR);
  collector.recordLog("warn", "live-warning");

  const dec = new TextDecoder();
  let combined = "";
  for (let i = 0; i < 4 && !combined.includes("event: log"); i++) {
    const next = await reader.read();
    if (next.done) break;
    combined += dec.decode(next.value, { stream: true });
  }
  expect(combined).toContain("event: log");
  expect(combined).toContain("live-warning");
  ac.abort();
  await reader.cancel();
});

test("DevToolsModule supports custom base path, missing scheduler 404, and production gate", async () => {
  process.env.NODE_ENV = "production";
  await using prodDisabled = await HttpFactory.create(
    defineModule({
      name: "ProdDisabled",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        DevToolsModule.forRoot(),
      ],
    }),
    { logger: false },
  );
  await prodDisabled.bootstrap();
  expect((await prodDisabled.inject("/__sunx")).status).toBe(404);

  await using prodAllowed = await HttpFactory.create(
    defineModule({
      name: "ProdAllowed",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        DevToolsModule.forRoot({ path: "/_debug/", allowInProduction: true }),
      ],
    }),
    { logger: false },
  );
  await prodAllowed.bootstrap();
  expect((await prodAllowed.inject("/_debug")).status).toBe(200);
  expect(
    (await prodAllowed.inject({ method: "POST", path: "/_debug/api/schedules/x/trigger" })).status,
  ).toBe(404);
  expect(await (await prodAllowed.inject("/_debug/api/schedules")).json()).toEqual({
    enabled: false,
    schedules: [],
  });
});
