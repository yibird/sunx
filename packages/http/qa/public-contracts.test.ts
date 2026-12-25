import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import * as fc from "fast-check";
import { z } from "zod";
import {
  Controller,
  createMetadataKey,
  createSchemaAdapter,
  createStateKey,
  defineController,
  ErrorFilter,
  Get,
  HttpError,
  HttpFactory,
  HttpModule,
  Middleware,
  SetMetadata,
  type HttpApp,
  type HttpContext,
  type HttpMiddleware,
  type HttpModuleOptions,
  type RouteContext,
} from "../index.ts";

const local = { hostname: "127.0.0.1", port: 0 };

async function open(controller: new (...args: never[]) => object, options: HttpModuleOptions = {}) {
  const http = HttpModule.forRoot({ server: local, timeout: 2000, ...options });
  return HttpFactory.create(defineModule({ providers: [controller], imports: [http] }), {
    logger: false,
  });
}

async function pair(app: HttpApp, path: string, init: RequestInit = {}) {
  const url = new URL(path, app.server.url);
  const injected = await app.inject(new Request(url.href, init));
  const live = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(3000) });
  return [injected, live];
}

test("registration order does not decide literal, parameter or tail selection", async () => {
  for (const reverse of [false, true]) {
    const Items = defineController("/items", (r) => {
      const definitions = [
        () => r.get("/featured", () => "catalog"),
        () => r.get("/:id", (ctx) => `item:${ctx.params.id}`),
        () => r.get("/*", (ctx) => `path:${ctx.params["*"]}`),
      ];
      for (const add of reverse ? definitions.reverse() : definitions) add();
      r.post("/featured", () => "created");
      r.options("/featured", (ctx) =>
        ctx.noContent({ headers: { allow: "GET, HEAD, POST, OPTIONS" } }),
      );
      r.get("/empty", () => null);
      r.get("/manual", () => "manual");
      r.head("/manual", () => new Response(null, { status: 202 }));
    });
    await using app = await open(Items, { prefix: "/api" });
    await app.listen(0);
    for (const [method, path, status, text] of [
      ["GET", "featured", 200, "catalog"],
      ["GET", "book", 200, "item:book"],
      ["GET", "book/chapter", 200, "path:book/chapter"],
      ["HEAD", "featured", 200, ""],
      ["HEAD", "manual", 202, ""],
      ["OPTIONS", "featured", 204, ""],
      ["GET", "empty", 204, ""],
      ["POST", "featured", 201, "created"],
    ] as const) {
      for (const res of await pair(app, `/api/items/${path}`, { method })) {
        expect([res.status, await res.text()]).toEqual([status, text]);
        if (text) expect(res.headers.get("content-type")).toContain("text/plain");
        if (method === "OPTIONS") expect(res.headers.get("allow")).toBe("GET, HEAD, POST, OPTIONS");
      }
    }
  }
});

test("query values round-trip through URLSearchParams, inject and TCP", async () => {
  const Books = defineController("/books", (r) => {
    r.get("/:isbn", (ctx) => ({
      isbn: ctx.params.isbn,
      tags: ctx.query.getAll("tag"),
      edition: ctx.requestHeaders.get("x-edition"),
      same: ctx.query === ctx.searchParams && ctx.req === ctx.request,
    }));
  });
  await using app = await open(Books);
  await app.listen(0);
  const tag = fc.constantFrom("Bun", "文档", "a b", "C++", "café", "", "a&b", "1=2");
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 9999 }),
      fc.array(tag, { minLength: 1, maxLength: 4 }),
      async (id, tags) => {
        const query = new URLSearchParams();
        for (const value of tags) query.append("tag", value);
        const path = `/books/${id}?${query}`;
        const expected = { isbn: String(id), tags, edition: "first", same: true };
        for (const res of await pair(app, path, { headers: { "X-Edition": "first" } })) {
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual(expected);
        }
      },
    ),
    {
      seed: 240412,
      numRuns: 32,
      plugins: [fc.interruptAfterTimeLimit(4000, { failOnInterrupt: true })],
    },
  );
});

test("global, app, entry, class and method layers unwind around mapped responses", async () => {
  const key = createStateKey<string[]>("trace");
  const label = createMetadataKey<string>("label");
  function layer(name: string): HttpMiddleware {
    return {
      async handle(ctx, next) {
        const trace = ctx.get(key) ?? [];
        ctx.set(key, trace);
        trace.push(`+${name}`);
        const response = await next();
        trace.push(`-${name}:${response.status}`);
        response.headers.set("x-trace", trace.join(","));
        return response;
      },
    };
  }
  @Controller("/store")
  @SetMetadata(label, "collection")
  @Middleware(layer("class"))
  class Store {
    static readonly inject = [];
    @Get("/:id")
    @SetMetadata(label, "item")
    @Middleware(layer("method"))
    read(ctx: RouteContext<"/:id">) {
      ctx.get(key)!.push(ctx.route.metadata.get(label)!);
      if (ctx.params.id === "sold") throw new HttpError(409, "sold");
      return { id: ctx.params.id };
    }
  }
  await using app = await open(Store, {
    controllers: [{ controller: Store, middleware: [layer("entry")] }],
    middleware: [layer("global")],
  });
  app.use(layer("app"));
  await app.listen(0);
  for (const [id, status] of [
    ["42", 200],
    ["sold", 409],
    ["43", 200],
  ] as const) {
    for (const res of await pair(app, `/store/${id}`)) {
      expect(res.status).toBe(status);
      expect(res.headers.get("x-trace")).toBe(
        `+global,+app,+entry,+class,+method,item,-method:${status},-class:${status},-entry:${status},-app:${status},-global:${status}`,
      );
      expect(await res.json()).toEqual(
        status === 200 ? { id } : { statusCode: 409, message: "sold" },
      );
    }
  }
});

test("a cache hit skips downstream, later misses run the same middleware normally", async () => {
  let calls = 0;
  const Stock = defineController("/stock", (r) => {
    r.get("/count", () => ({ count: ++calls }));
  });
  const cache: HttpMiddleware<true> = {
    sync: true,
    handle(ctx, next) {
      if (ctx.query.has("cached")) return ctx.json({ count: 0 });
      return next();
    },
  };
  await using app = await open(Stock, { middleware: [cache] });
  await app.listen(0);
  for (const res of await pair(app, "/stock/count?cached=1"))
    expect(await res.json()).toEqual({ count: 0 });
  expect(calls).toBe(0);
  const results = await pair(app, "/stock/count");
  expect(await Promise.all(results.map((res) => res.json()))).toEqual([{ count: 1 }, { count: 2 }]);
  expect(calls).toBe(2);
});

test("schema transforms retain raw inputs and validation issues do not call the handler", async () => {
  const seen: string[] = [];
  let calls = 0;
  const params = createSchemaAdapter<{ id: number }>(async (raw, meta) => {
    seen.push(meta.source);
    return { value: { id: Number((raw as { id: string }).id) } };
  });
  const body = z.object({ quantity: z.number().int().positive() });
  const Orders = defineController("/orders", (r) => {
    r.post("/:id", { params, body, preserveRawBody: true }, async (ctx) => {
      calls++;
      const id: number = ctx.params.id;
      return {
        id,
        raw: ctx.rawParams.id,
        quantity: ctx.valid.body.quantity,
        original: await ctx.req.json(),
      };
    });
  });
  await using app = await open(Orders, {
    middleware: [
      async (ctx, next) => {
        seen.push(`raw:${typeof ctx.params.id}`);
        const response = await next();
        seen.push(`status:${response.status}`);
        return response;
      },
    ],
  });
  await app.listen(0);
  for (const quantity of [1, 0, 2]) {
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quantity }),
    };
    for (const res of await pair(app, "/orders/42", init)) {
      expect(res.status).toBe(quantity ? 201 : 400);
      if (quantity)
        expect(await res.json()).toEqual({ id: 42, raw: "42", quantity, original: { quantity } });
      else
        expect(await res.json()).toMatchObject({
          statusCode: 400,
          details: { issues: [{ source: "body", path: ["quantity"] }] },
        });
    }
  }
  expect(calls).toBe(4);
  expect(seen).toEqual(
    [201, 201, 400, 400, 201, 201].flatMap((status) => [
      "raw:string",
      "params",
      `status:${status}`,
    ]),
  );
});

test("async domain filter maps synchronous and asynchronous failures and delegates other statuses", async () => {
  class SoldOut extends Error {}
  class CatalogFilter extends ErrorFilter {
    static readonly inject = [];
    override async handleError(err: unknown, ctx: HttpContext) {
      if (err instanceof SoldOut) return ctx.json({ reason: "sold" }, { status: 409 });
      return super.handleError(err, ctx);
    }
  }
  const Catalog = defineController("/catalog", (r) => {
    r.get("/sync", () => {
      throw new SoldOut();
    });
    r.get("/async", async () => {
      await Promise.resolve();
      throw new SoldOut();
    });
    r.get("/gone", () => {
      throw new HttpError(410, "gone");
    });
    r.get("/ok", () => ({ available: true }));
  });
  const http = HttpModule.forRoot({ onError: CatalogFilter, server: local, timeout: 2000 });
  await using app = await HttpFactory.create(
    { imports: [http], providers: [Catalog, CatalogFilter] },
    { logger: false },
  );
  await app.listen(0);
  for (const [name, code, body] of [
    ["sync", 409, { reason: "sold" }],
    ["async", 409, { reason: "sold" }],
    ["gone", 410, { statusCode: 410, message: "gone" }],
    ["ok", 200, { available: true }],
  ] as const) {
    for (const res of await pair(app, `/catalog/${name}`)) {
      expect(res.status).toBe(code);
      expect(await res.json()).toEqual(body);
    }
  }
});

for (const timeout of [0, 2000]) {
  test(`concurrent requests keep state and scoped DI through async middleware (timeout=${timeout})`, async () => {
    const key = createStateKey<string>("request-label");
    const disposed: string[] = [];
    let active = 0;
    let peak = 0;
    class Resource {
      static readonly inject = [];
      label = "";
      async dispose() {
        await Promise.resolve();
        disposed.push(this.label);
      }
    }
    const shared: HttpMiddleware = {
      async handle(ctx, next) {
        active++;
        peak = Math.max(peak, active);
        try {
          ctx.set(key, ctx.headers.get("x-label")!);
          const response = await next();
          response.headers.set("x-echo", ctx.get(key)!);
          return response;
        } finally {
          active--;
        }
      },
    };
    const Work = defineController("/work", (r) => {
      r.get("/:id", async (ctx) => {
        const obj = await ctx.scope.resolve(Resource);
        obj.label = ctx.params.id;
        await Bun.sleep(2);
        const again = await ctx.scope.resolve(Resource);
        return { id: obj.label, state: ctx.get(key), same: obj === again };
      });
    });
    const http = HttpModule.forRoot({ middleware: [shared], timeout, server: local });
    const feature = defineModule({
      providers: [Work, { provide: Resource, useClass: Resource, scope: "scoped" }],
    });
    await using app = await HttpFactory.create({ imports: [feature, http] }, { logger: false });
    const server = await app.listen(0);
    for (const via of ["inject", "tcp"]) {
      peak = 0;
      const expected: string[] = [];
      disposed.length = 0;
      for (let batch = 0; batch < 4; batch++) {
        const ids = Array.from({ length: 6 }, (_, i) => `${via}-${batch}-${i}`);
        expected.push(...ids);
        await Promise.all(
          ids.map(async (id) => {
            const req = new Request(new URL(`/work/${id}`, server.url).href, {
              headers: { "x-label": id },
              signal: AbortSignal.timeout(3000),
            });
            const res = via === "inject" ? await app.inject(req) : await fetch(req);
            expect(res.status).toBe(200);
            expect(res.headers.get("x-echo")).toBe(id);
            expect(await res.json()).toEqual({ id, state: id, same: true });
          }),
        );
      }
      expect(peak).toBeGreaterThan(1);
      expect(active).toBe(0);
      expect(server.activeRequests).toBe(0);
      expect(disposed.sort()).toEqual(expected.sort());
    }
  });
}

test("ordinary bodyless response controls agree for local and network delivery", async () => {
  const Controls = defineController("/controls", (r) => {
    r.get("/empty", { status: 204 }, () => "ok");
    r.get("/reset", { status: 205 }, () => null);
    r.get("/unchanged", { status: 304 }, () => ({ revision: 1 }));
  });
  await using app = await open(Controls);
  await app.listen(0);
  for (const [name, status] of [
    ["empty", 204],
    ["reset", 205],
    ["unchanged", 304],
  ] as const) {
    for (const res of await pair(app, `/controls/${name}`)) {
      expect([res.status, await res.text()]).toEqual([status, ""]);
    }
  }
});

test("mapped failures before and after next preserve handler call counts and later requests", async () => {
  const calls: string[] = [];
  const Save = defineController("/save", (r) => {
    r.get("/:id", (ctx) => {
      calls.push(ctx.params.id);
      return "done";
    });
  });
  const layer: HttpMiddleware = {
    async handle(ctx, next) {
      if (ctx.params.id === "before") throw new HttpError(409, "before");
      const response = await next();
      if (ctx.params.id === "after") throw new HttpError(422, "after");
      return response;
    },
  };
  await using app = await open(Save, { middleware: [layer], timeout: 0 });
  await app.listen(0);
  for (const [name, status] of [
    ["before", 409],
    ["after", 422],
    ["ok", 200],
  ] as const) {
    for (const res of await pair(app, `/save/${name}`)) {
      expect(res.status).toBe(status);
      if (status === 200) expect(await res.text()).toBe("done");
      else expect(await res.json()).toEqual({ statusCode: status, message: name });
    }
  }
  expect(calls).toEqual(["after", "after", "ok", "ok"]);
  expect(app.server.activeRequests).toBe(0);
});

test("bootstrap is port-free, repeated listen and close preserve resource ownership", async () => {
  let closed = 0;
  const Ping = defineController("/ping", (r) => {
    r.get("/", () => "pong");
  });
  await using app = await open(Ping);
  app.enableShutdownHooks({
    signals: [],
    onAfterClose: () => {
      closed++;
    },
  });
  await app.bootstrap();
  await app.bootstrap();
  expect(app.server.port).toBeUndefined();
  expect(await (await app.inject("/ping")).text()).toBe("pong");
  expect(app.server.state).toBe("idle");
  const server = await app.listen(0);
  expect(await app.listen(server.port)).toBe(server);
  expect(
    await (await fetch(new URL("/ping", server.url), { signal: AbortSignal.timeout(3000) })).text(),
  ).toBe("pong");
  await Promise.all([server.close(), app.close()]);
  expect([server.state, server.port, server.url, server.activeRequests, closed]).toEqual([
    "stopped",
    undefined,
    undefined,
    0,
    1,
  ]);
});
