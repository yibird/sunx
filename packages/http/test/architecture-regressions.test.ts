import { expect, test } from "bun:test";
import { ApplicationStateError, createToken } from "@sunxjs/core";
import {
  defineController,
  ErrorFilter,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  HttpShutdownTimeoutError,
  InternalServerError,
  type HttpModuleOptions,
  type SessionStore,
} from "../index.ts";

const loopback = { hostname: "127.0.0.1", port: 0 };
const ping = defineController((r) => {
  r.get("/", () => "pong");
});
const create = (options: HttpModuleOptions = {}) =>
  HttpFactory.create({
    providers: [ping],
    imports: [HttpModule.forRoot({ server: loopback, ...options })],
  });

for (const change of ["path", "verb", "sse", "name", "order"]) {
  test(`injected controller rejects equal-count ${change} drift before dispatch`, async () => {
    const token = createToken<{ enabled: boolean }>("feature");
    const ctrl = defineController({ inject: [token] }, (r, feature) => {
      if (feature.enabled) r.get("/a", { name: "first" }, () => "a");
      else if (change === "verb") r.post("/a", { name: "first" }, () => "a");
      else if (change === "sse") r.sse("/a", { name: "first" }, () => new Response());
      else if (change === "name") r.get("/a", { name: "second" }, () => "a");
      else r.get("/b", { name: "first" }, () => "b");
      if (change === "order") r.get(feature.enabled ? "/b" : "/a", () => "last");
    });
    const start = async () => {
      await using app = await HttpFactory.create(
        {
          providers: [ctrl, { provide: token, useValue: { enabled: false } }],
          imports: [HttpModule.forRoot()],
        },
        { autoBootstrap: true },
      );
      return app.server.routes.length;
    };
    await expect(start()).rejects.toThrow(/route.*deterministic/i);
  });
}

test("equivalent normalized declarations keep the real injected handler", async () => {
  const token = createToken<{ enabled: boolean }>("feature");
  const ctrl = defineController({ inject: [token] }, (r, feature) => {
    r.get(feature.enabled ? "/items/" : "items", () => String(feature.enabled));
  });
  await using app = await HttpFactory.create({
    providers: [ctrl, { provide: token, useValue: { enabled: false } }],
    imports: [HttpModule.forRoot()],
  });
  expect(await (await app.inject("/items")).text()).toBe("false");
});

test("hidden errors omit private fields even with includeCode enabled", async () => {
  const filter = new ErrorFilter({ includeCode: true });
  const ctrl = defineController((r) => {
    r.get("/", (ctx) =>
      filter.handleError(
        new InternalServerError("internal", {
          code: "PRIVATE",
          details: { note: "internal" },
          headers: { "retry-after": "2" },
        }),
        ctx,
      ),
    );
  });
  await using app = await HttpFactory.create({
    providers: [ctrl],
    imports: [HttpModule.forRoot()],
  });
  const res = await app.inject("/");
  expect(res.status).toBe(500);
  expect(res.headers.get("retry-after")).toBe("2");
  expect(await res.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });
});

test("draining and stopped transports cannot reuse a successful listen promise", async () => {
  await using app = await create({ shutdown: { drainDelay: 30 } });
  const [a, b] = await Promise.all([app.listen(0), app.listen(0)]);
  expect(a).toBe(b);
  const draining = app.drain();
  await expect(app.listen(0)).rejects.toBeInstanceOf(ApplicationStateError);
  await draining;
  expect(a.state).toBe("stopped");
  expect(a.url).toBeUndefined();
  await expect(app.listen()).rejects.toBeInstanceOf(ApplicationStateError);
  await expect(app.start()).rejects.toBeInstanceOf(ApplicationStateError);
  await app.close();
  const before = process.listenerCount("SIGTERM");
  app.enableShutdownHooks(["SIGTERM"]);
  expect(process.listenerCount("SIGTERM")).toBe(before);
});

test("closing a never-listened app fences a concurrent first compilation", async () => {
  let calls = 0;
  const ctrl = defineController((r) => {
    r.get("/", () => {
      calls++;
      return "late";
    });
  });
  const app = await HttpFactory.create({ providers: [ctrl], imports: [HttpModule.forRoot()] });
  const work = app.inject("/").catch((err: unknown) => err);
  await app.close();
  expect(await work).toBeInstanceOf(HttpDefinitionError);
  expect(calls).toBe(0);
  await expect(app.server.fetch(new Request("http://localhost/"))).rejects.toBeInstanceOf(
    HttpDefinitionError,
  );
});

test("a never-listened server accepts no new work once its shutdown hook runs", async () => {
  const app = await create();
  try {
    await app.server.onApplicationShutdown();
    expect(app.server.state).toBe("stopped");
    await expect(app.inject("/")).rejects.toBeInstanceOf(HttpDefinitionError);
    await expect(app.listen()).rejects.toBeInstanceOf(ApplicationStateError);
    await expect(app.start()).rejects.toBeInstanceOf(ApplicationStateError);
  } finally {
    await app.close();
  }
});

function store(dispose: () => void | Promise<void>): SessionStore<object> {
  return { get: () => undefined, set() {}, delete() {}, dispose };
}
for (const failure of ["throw", "reject"]) {
  test(`session cleanup ${failure} is reported once and leaves a terminal server`, async () => {
    let calls = 0;
    const app = await create({
      session: {
        store: store(() => {
          calls++;
          const cause = new Error("store shutdown");
          if (failure === "throw") throw cause;
          return Promise.reject(cause);
        }),
      },
    });
    const closing = app.close();
    expect(app.close()).toBe(closing);
    await expect(closing).rejects.toBeInstanceOf(AggregateError);
    expect(app.server.state).toBe("stopped");
    expect(calls).toBe(1);
  });
}

test("concurrent explicit dispose and subsequent app close release one store", async () => {
  let calls = 0;
  const app = await create({
    session: {
      store: store(async () => {
        calls++;
        await Promise.resolve();
      }),
    },
  });
  await Promise.all([app.server.dispose(), app.server.dispose()]);
  await app.close();
  expect(calls).toBe(1);
});

for (const transport of ["inject", "tcp"]) {
  test(`${transport} close honors the active request scope and rejects new work`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const ctrl = defineController((r) => {
      r.get("/", async (ctx) => {
        await ctx.scope.resolve("resource");
        entered.resolve();
        await release.promise;
        events.push("handler");
        return "done";
      });
      r.get("/ping", () => "pong");
    });
    const app = await HttpFactory.create({
      providers: [
        ctrl,
        {
          provide: "resource",
          scope: "scoped",
          useFactory: () => ({
            dispose() {
              events.push("dispose");
            },
          }),
        },
      ],
      imports: [HttpModule.forRoot({ server: loopback, shutdown: { timeout: 1000 } })],
    });
    const work = transport === "tcp" ? fetch((await app.listen()).url!) : app.inject("/");
    await entered.promise;
    const close = app.close();
    try {
      await Bun.sleep(5);
      expect(events).toEqual([]);
      expect(app.server.state).toBe("draining");
      expect((await app.inject("/ping")).status).toBe(503);
    } finally {
      release.resolve();
      await close;
    }
    expect(await (await work).text()).toBe("done");
    expect(events).toEqual(["handler", "dispose"]);
    await expect(app.inject("/ping")).rejects.toBeInstanceOf(HttpDefinitionError);
  });
  test(`${transport} timeout aborts active work and releases the store once`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reason: unknown,
      calls = 0;
    const ctrl = defineController((r) => {
      r.get("/", async (ctx) => {
        ctx.onAbort((err) => {
          reason = err;
          release.resolve();
        });
        entered.resolve();
        await release.promise;
        return "late";
      });
    });
    const app = await HttpFactory.create({
      providers: [ctrl],
      imports: [
        HttpModule.forRoot({
          server: loopback,
          session: {
            store: store(() => {
              calls++;
            }),
          },
          shutdown: { timeout: 40 },
        }),
      ],
    });
    const work = (transport === "tcp" ? fetch((await app.listen()).url!) : app.inject("/")).catch(
      () => undefined,
    );
    await entered.promise;
    try {
      await expect(app.close()).rejects.toBeInstanceOf(AggregateError);
      expect(reason).toBeInstanceOf(HttpShutdownTimeoutError);
      expect(calls).toBe(1);
      expect(app.server.activeRequests).toBe(0);
      expect(app.server.state).toBe("stopped");
    } finally {
      release.resolve();
      await work;
    }
  });
}
