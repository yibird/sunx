import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  createStateKey,
  defineController,
  HttpError,
  HttpFactory,
  HttpModule,
  type HttpMiddlewareFn,
} from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { z } from "zod";
import { MappedRoutes, mappedCases } from "./contracts.ts";

const local = { hostname: "127.0.0.1", port: 0 };
const label = createStateKey<string>("label");

test("registration order, duplicate instance, short circuit, misplaced dependency and thrown errors", async () => {
  const trace: string[] = [];
  const layer =
    (name: string): HttpMiddlewareFn =>
    async (ctx, next) => {
      trace.push(`+${name}`);
      if (name === "G") ctx.set(label, "set");
      const res = await next();
      trace.push(`-${name}:${res.status}`);
      return res;
    };
  const repeated = layer("R");
  const consume: HttpMiddlewareFn = (ctx, next) => {
    if (!ctx.has(label)) throw new HttpError(409, "producer not registered yet");
    return next();
  };
  const Routes = defineController({ path: "/m", middleware: [layer("C")] }, (r) => {
    r.get("/trace", { middleware: [repeated, repeated, consume] }, (ctx) => {
      trace.push("handler");
      return ctx.get(label);
    });
    r.get("/short", { middleware: [(ctx) => ctx.text("early", { status: 202 })] }, () => {
      throw new Error("unreachable");
    });
    r.get("/sync", () => {
      throw new HttpError(409, "domain");
    });
    r.get("/async", async () => {
      await Promise.resolve();
      throw new HttpError(422, "domain");
    });
    r.get(
      "/outer",
      {
        middleware: [
          () => {
            throw new HttpError(418, "layer");
          },
        ],
      },
      () => "unreachable",
    );
  });
  for (const wrong of [true, false]) {
    const middleware = wrong ? [consume, layer("G")] : [layer("G")];
    await using app = await HttpFactory.create(
      { providers: [Routes], imports: [HttpModule.forRoot({ server: local, middleware })] },
      { logger: false },
    );
    const server = await app.listen();
    for (const live of [false, true]) {
      const get = (path: string) =>
        live ? fetch(new URL(`/m/${path}`, server.url!)) : app.inject(`/m/${path}`);
      trace.length = 0;
      const res = await get("trace");
      if (wrong) {
        expect(res.status).toBe(409);
        expect(trace).toEqual([]);
        continue;
      }
      expect(await res.text()).toBe("set");
      expect(trace).toEqual([
        "+G",
        "+C",
        "+R",
        "+R",
        "handler",
        "-R:200",
        "-R:200",
        "-C:200",
        "-G:200",
      ]);
      expect((await get("short")).status).toBe(202);
      for (const [path, status] of [
        ["sync", 409],
        ["async", 422],
        ["outer", 418],
      ] as const) {
        trace.length = 0;
        expect((await get(path)).status).toBe(status);
        expect(trace).toEqual(
          path === "outer" ? ["+G", "+C"] : ["+G", "+C", `-C:${status}`, `-G:${status}`],
        );
      }
      expect(await (await get("trace")).text()).toBe("set");
    }
  }
});

test("declared response versus runtime and ordinary body decoding errors", async () => {
  const response = z.object({ count: z.number() });
  const Routes = defineController("/v", (r) => {
    // @ts-expect-error Deliberately violate the declared response to exercise the runtime 500.
    r.get("/declared", { response, responseMode: "validate" }, () => ({ count: "no" }));
    r.get("/ok", { response }, () => ({ count: 1, extra: "ignored" }));
    r.post("/sum", { body: response }, (c) => c.body);
    r.get("/lookup/:id", (c) => ({ id: c.params.id }));
    r.get("/search", (c) => ({ length: c.query.get("q")?.length }));
  });
  await using app = await HttpFactory.create(
    { providers: [Routes], imports: [HttpModule.forRoot({ server: local })] },
    { logger: false },
  );
  const server = await app.listen();
  for (const live of [false, true]) {
    const request = (path: string, init?: RequestInit) => {
      const req = new Request(new URL(`/v/${path}`, server.url!).href, init);
      return live ? fetch(req) : app.inject(req);
    };
    expect((await request("declared")).status).toBe(500);
    expect(await (await request("ok")).json()).toEqual({ count: 1 });
    expect(
      (
        await request("sum", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        })
      ).status,
    ).toBe(400);
    expect(await (await request("search?q=" + "a".repeat(2048))).json()).toEqual({ length: 2048 });
    const encoded = await request("lookup/price%");
    expect(encoded.status).toBe(200);
    expect(await encoded.json()).toEqual({ id: "price%" });
    expect((await request("ok")).status).toBe(200);
  }
});

test("validated response maps select the same status and output over inject and TCP", async () => {
  await using app = await HttpFactory.create(
    { providers: [MappedRoutes], imports: [HttpModule.forRoot({ server: local })] },
    { logger: false },
  );
  const server = await app.listen();
  const cases = [
    ...mappedCases,
    ["POST", "/counts/wrong-status", 500, { statusCode: 500, message: "Internal Server Error" }],
  ] as const;
  for (const [method, path, status, expected] of cases) {
    for (const res of [
      await app.inject({ method, path }),
      await fetch(new URL(path, server.url!), { method }),
    ]) {
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(expected);
    }
  }
});

test("rateLimit is an installable per-app dependency", async () => {
  const Routes = defineController("/quota", (r) => {
    r.get("/", () => "ok");
  });
  await using app = await HttpFactory.create(
    {
      providers: [Routes],
      imports: [
        HttpModule.forRoot({
          middleware: [rateLimit({ limit: 2, window: 60000, keyGenerator: () => "local" })],
        }),
      ],
    },
    { logger: false },
  );
  const results = [];
  for (let i = 0; i < 3; i++) results.push((await app.inject("/quota")).status);
  expect(results).toEqual([200, 200, 429]);
});

test("failed module initialization, route conflict and repeated boot/stop cycles", async () => {
  const events: string[] = [];
  class Extension {
    static readonly inject = [];
    onModuleInit() {
      events.push("init");
    }
    onModuleDestroy() {
      events.push("destroy");
    }
  }
  const broken = defineModule({
    providers: [
      Extension,
      {
        provide: "failure",
        inject: [Extension],
        useFactory: () => ({
          onModuleInit() {
            throw new Error("plugin offline");
          },
        }),
      },
    ],
  });
  await expect(
    HttpFactory.create(
      { imports: [broken, HttpModule.forRoot({ server: local })] },
      { logger: false },
    ),
  ).rejects.toThrow();
  expect(events).toEqual(["init", "destroy"]);
  const route = () =>
    defineController("/live", (r) => {
      r.get("/", () => "ok");
    });
  const conflict = async () => {
    await using app = await HttpFactory.create(
      { providers: [route(), route()], imports: [HttpModule.forRoot({ server: local })] },
      { logger: false },
    );
    await app.bootstrap();
  };
  await expect(conflict()).rejects.toThrow(/Route collision: GET \/live is declared by/);
  for (let i = 0; i < 3; i++) {
    await using app = await HttpFactory.create(
      { providers: [Extension, route()], imports: [HttpModule.forRoot({ server: local })] },
      { logger: false },
    );
    await app.bootstrap();
    await app.bootstrap();
    expect(app.server.state).toBe("idle");
    const server = await app.listen();
    expect(await app.listen()).toBe(server);
    expect(await (await fetch(new URL("/live", server.url!))).text()).toBe("ok");
    await Promise.all([app.close(), app.close(), server.close()]);
    expect(server.state).toBe("stopped");
    expect(server.activeRequests).toBe(0);
  }
  expect(events).toEqual(Array(4).fill(["init", "destroy"]).flat());
});

test("overlap preserves state and disposes each scoped resource once, also after timeout", async () => {
  const disposed: string[] = [];
  let active = 0,
    peak = 0;
  const release = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  let timedOut = false;
  class Resource {
    static readonly inject = [];
    name = "";
    dispose() {
      disposed.push(this.name);
      if (this.name === "slow") cleaned.resolve();
    }
  }
  const Routes = defineController("/jobs", (r) => {
    r.get("/:id", async (ctx) => {
      const resource = await ctx.scope.resolve(Resource);
      resource.name = ctx.params.id;
      ctx.set(label, resource.name);
      peak = Math.max(peak, ++active);
      await Bun.sleep(4);
      active--;
      return { id: ctx.get(label), name: resource.name };
    });
    r.get("/slow", { timeout: 50 }, async (ctx) => {
      const resource = await ctx.scope.resolve(Resource);
      resource.name = "slow";
      ctx.onAbort(() => {
        timedOut = true;
      });
      await release.promise;
      return "done";
    });
  });
  await using app = await HttpFactory.create(
    {
      providers: [Routes, { provide: Resource, useClass: Resource, scope: "scoped" }],
      imports: [HttpModule.forRoot({ server: local })],
    },
    { logger: false },
  );
  const url = (await app.listen()).url!;
  const ids = Array.from({ length: 16 }, (_, i) => String(i));
  await Promise.all(
    ids.map(async (id) => {
      const res = await fetch(new URL(`/jobs/${id}`, url));
      expect(await res.json()).toEqual({ id, name: id });
    }),
  );
  expect(peak).toBeGreaterThan(1);
  expect(disposed.sort()).toEqual([...ids].sort());
  try {
    const res = await app.inject("/jobs/slow");
    expect(res.status).toBe(504);
    expect(timedOut).toBe(true);
    expect(disposed).not.toContain("slow");
  } finally {
    release.resolve();
  }
  await cleaned.promise;
  await app.close();
  expect(disposed.filter((x) => x === "slow")).toHaveLength(1);
  expect(app.server.activeRequests).toBe(0);
});

test("client cancellation after handler entry reaches ctx.signal", async () => {
  const entered = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const Routes = defineController("/work", (r) => {
    r.get("/", async (ctx) => {
      const done = Promise.withResolvers<void>();
      const fallback = setTimeout(() => done.resolve(), 1000);
      ctx.onAbort(() => {
        ended.resolve();
        done.resolve();
      });
      entered.resolve();
      await done.promise;
      clearTimeout(fallback);
      return "done";
    });
  });
  await using app = await HttpFactory.create(
    { providers: [Routes], imports: [HttpModule.forRoot({ server: local })] },
    { logger: false },
  );
  const controller = new AbortController();
  const url = (await app.listen()).url!;
  const client = fetch(new URL("/work", url), { signal: controller.signal });
  await entered.promise;
  controller.abort();
  await expect(client).rejects.toThrow();
  expect(
    await Promise.race([ended.promise.then(() => true), Bun.sleep(1200).then(() => false)]),
  ).toBe(true);
  await app.close();
  expect(app.server.activeRequests).toBe(0);
});
