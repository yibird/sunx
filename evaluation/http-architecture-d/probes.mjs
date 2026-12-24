// Run in a separate Bun process from the repository root. Only loopback listeners.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  HttpFactory,
  HttpModule,
  defineController,
  createStateKey,
  SseStream,
  InternalServerError,
  ErrorFilter,
} from "../../packages/http/index.ts";
const { defineModule } = await import(
  Bun.resolveSync("@sunxjs/core", resolve(import.meta.dir, "../../packages/http"))
);
const out = (id, value) => console.log(id, JSON.stringify(value));
const options = { logger: false, banner: false };
const http = (o) => HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 }, ...o });
const make = (providers = [], o = {}, opts = {}) =>
  HttpFactory.create(defineModule({ providers, imports: [http(o)] }), { ...options, ...opts });
const result = (p) =>
  p.then(
    () => "ok",
    (e) => `${e.name}: ${e.message.split("\n")[0]}`,
  );
const gate = () => Promise.withResolvers();
const bound = async (p) => {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((_, fail) => {
        timer = setTimeout(() => fail(Error("probe deadline")), 4000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const base = defineController((r) => {
  r.get("/", () => "ok");
});
out("env", [Bun.version, Bun.revision, process.platform]);
{
  const log = [];
  const A = defineModule({
    providers: [
      {
        provide: "a",
        useFactory: () => ({
          onModuleInit() {
            log.push("init");
          },
          dispose() {
            log.push("dispose");
          },
        }),
      },
    ],
    exports: ["a"],
  });
  const B = defineModule({
    imports: [A],
    providers: [
      {
        provide: "b",
        inject: ["a"],
        useFactory: () => ({
          onModuleInit() {
            log.push("fail");
            throw Error("setup");
          },
          dispose() {
            log.push("dispose-b");
          },
        }),
      },
    ],
  });
  out("01", [
    await result(HttpFactory.create(defineModule({ imports: [B, http()] }), options)),
    log,
  ]);
}
{
  const log = [];
  const mw = (n) => async (ctx, next) => {
    log.push(n + ">");
    try {
      const res = await next();
      log.push(n + res.status);
      return res;
    } finally {
      log.push("<" + n);
    }
  };
  const shared = mw("G");
  const C = defineController({ middleware: [shared] }, (r) => {
    r.get("/", { middleware: [mw("R")] }, () => {
      log.push("H");
      return "ok";
    });
    r.get("/fail", () => {
      throw Error("handler");
    });
    r.get("/async", async () => {
      await Promise.resolve();
      throw Error("async");
    });
    r.get("/hidden", () => {
      throw new InternalServerError("internal", { details: { note: "example" } });
    });
  });
  await using app = await make([C], { middleware: [shared, shared] });
  app.use(async (ctx, next) => {
    if (ctx.path === "/mw") throw Error("middleware");
    if (ctx.path === "/short") return new Response("short", { status: 202 });
    if (ctx.path === "/twice") {
      await next();
      return next();
    }
    return next();
  });
  const s = await app.listen();
  for (const path of ["/", "/mw", "/fail", "/async", "/short", "/twice", "/hidden"]) {
    for (const mode of ["inject", "tcp"]) {
      log.length = 0;
      const res = await (mode === "inject" ? app.inject(path) : fetch(new URL(path, s.url)));
      out("02/03", [mode, path, res.status, await res.text(), log]);
    }
  }
}
{
  const key = createStateKey("id");
  let calls = 0,
    active = 0,
    peak = 0;
  const shared = async (ctx, next) => {
    calls++;
    peak = Math.max(peak, ++active);
    try {
      ctx.set(key, ctx.params.id);
      await Bun.sleep(2);
      return await next();
    } finally {
      active--;
    }
  };
  const build = (name) =>
    make(
      [
        defineController((r) => {
          r.get("/x/:id", async (ctx) => {
            await Promise.resolve();
            return `${name}:${ctx.get(key)}:${ctx.params.id}`;
          });
        }),
      ],
      { middleware: [shared] },
    );
  await using a = await build("a");
  await using b = await build("b");
  await Promise.all([a.listen(), b.listen()]);
  assert.notEqual(a.server.port, b.server.port);
  for (let batch = 0; batch < 8; batch++)
    await Promise.all(
      Array.from({ length: 128 }, async (_, i) => {
        const id = String(batch * 128 + i),
          app = i % 2 ? a : b,
          path = "/x/" + id;
        const res = await (i % 4 < 2 ? app.inject(path) : fetch(new URL(path, app.server.url)));
        assert.equal(await res.text(), `${i % 2 ? "a" : "b"}:${id}:${id}`);
      }),
    );
  assert.equal(calls, 1024);
  out("04/14", {
    calls,
    peak,
    active,
    trackers: [a.server.activeRequests, b.server.activeRequests],
  });
}
{
  await using owner = await make([base]);
  const s = await owner.listen();
  const other = await make([base]);
  try {
    out("05", [
      await result(other.listen(s.port)),
      other.state,
      other.server.state,
      await result(other.listen(0)),
    ]);
  } finally {
    await other.close();
  }
  const early = s.url;
  const p = owner.close();
  out("11", [
    await result(p),
    p === owner.close(),
    owner.state,
    owner.server.state,
    await result(owner.listen()),
    !!early,
  ]);
}
{
  const start = gate(),
    go = gate();
  const C = defineController((r) => {
    r.get("/", async () => {
      start.resolve();
      await go.promise;
      return "done";
    });
  });
  await using app = await make([C], { shutdown: { drainDelay: 100, timeout: 1500 } });
  const [s, t] = await Promise.all([app.listen(0), app.listen(0)]);
  const pending = fetch(s.url).then((r) => r.text());
  await bound(start.promise);
  const close = app.drain();
  try {
    const refused = await fetch(s.url);
    out("06a", [s === t, s.state, s.activeRequests, refused.status]);
    await refused.text();
  } finally {
    go.resolve();
  }
  out("06b", [
    await pending,
    await result(close),
    s.state,
    s.activeRequests,
    await result(app.listen()),
  ]);
}
{
  const closed = gate(),
    aborted = gate(),
    entered = gate(),
    ended = gate();
  let count = 0;
  const C = defineController((r) => {
    r.sse("/s", (ctx) => {
      const stream = new SseStream();
      ctx.onAbort(() => aborted.resolve());
      stream.onClose(() => {
        count++;
        closed.resolve();
      });
      stream.send({ data: "first" });
      return stream;
    });
    r.get("/c", async (ctx) => {
      ctx.onAbort(() => ended.resolve());
      entered.resolve();
      await bound(ended.promise);
      return "cancelled";
    });
  });
  await using app = await make([C]);
  const s = await app.listen();
  const ac = new AbortController();
  const res = await fetch(new URL("/s", s.url), { signal: ac.signal });
  const reader = res.body.getReader();
  const first = await bound(reader.read());
  ac.abort();
  await reader.cancel().catch(() => {});
  out("07", [
    res.status,
    first.value?.length,
    await result(bound(Promise.all([closed.promise, aborted.promise]))),
    count,
  ]);
  const cc = new AbortController();
  const p = result(fetch(new URL("/c", s.url), { signal: cc.signal }));
  await bound(entered.promise);
  cc.abort();
  out("13", [await p, await result(bound(ended.promise)), s.activeRequests]);
}
{
  const log = [];
  const hooks = (name) => ({
    async onModuleInit() {
      await Promise.resolve();
      log.push("i" + name);
    },
    onApplicationBootstrap() {
      log.push("b" + name);
    },
    onApplicationReady() {
      log.push("r" + name);
    },
    onApplicationShutdown() {
      log.push("s" + name);
    },
    dispose() {
      log.push("d" + name);
    },
  });
  const A = defineModule({
    providers: [{ provide: "a", useFactory: () => hooks("A") }],
    exports: ["a"],
  });
  const B = defineModule({
    imports: [A],
    providers: [
      {
        provide: "b",
        inject: ["a"],
        useFactory: (a) => {
          assert.ok(a);
          return hooks("B");
        },
      },
    ],
  });
  await using app = await HttpFactory.create(defineModule({ imports: [B, A, http()] }), options);
  await app.listen();
  await app.close();
  out("08/09", log);
  out(
    "12",
    await result(
      make([
        { provide: "x", inject: ["y"], useFactory: () => ({}) },
        { provide: "y", inject: ["x"], useFactory: () => ({}) },
      ]).then((a) => a.close()),
    ),
  );
  const D = defineController((r) => {
    r.get("/u/:id", () => 1);
    r.get("/u/:name", () => 2);
  });
  await using bad = await make([D]);
  out("10", [
    await result(bad.bootstrap()),
    bad.server.routes.length,
    await result(bad.bootstrap()),
  ]);
}
{
  const baseline = process.listenerCount("SIGTERM");
  const samples = [];
  const t = performance.now();
  const n = Number(process.env.ROUNDS ?? 30);
  for (let i = 1; i <= n; i++) {
    await using app = await make([base], {}, { shutdownHooks: ["SIGTERM"] });
    const s = await app.listen();
    await Promise.all(
      Array.from({ length: 100 }, async () =>
        assert.equal(await (await app.inject("/")).text(), "ok"),
      ),
    );
    assert.equal(await (await fetch(s.url)).text(), "ok");
    await app.close();
    assert.equal(s.activeRequests, 0);
    assert.equal(process.listenerCount("SIGTERM"), baseline);
    if (i % 10 === 0) {
      Bun.gc(true);
      samples.push([i, process.memoryUsage().heapUsed, process.memoryUsage().rss]);
    }
  }
  out("15", { n, baseline, samples, ms: Math.round(performance.now() - t) });
}
for (const mode of ["normal", "reject", "throw", "timeout"]) {
  let disposed = 0;
  const store = {
    get() {},
    set() {},
    delete() {},
    dispose() {
      disposed++;
      if (mode === "reject") return Promise.reject(Error("store close"));
      if (mode === "throw") throw Error("store close");
    },
  };
  const entered = gate(),
    release = gate();
  const C = defineController((r) => {
    r.get("/", async (ctx) => {
      ctx.onAbort(() => release.resolve());
      entered.resolve();
      await release.promise;
      return "done";
    });
  });
  const app = await make([C], { session: { store }, shutdown: { timeout: 60 } });
  const s = await app.listen();
  let work;
  if (mode === "timeout") {
    work = result(fetch(s.url));
    await bound(entered.promise);
  }
  try {
    out("16", [mode, await result(app.close()), disposed, s.state, app.state]);
  } finally {
    release.resolve();
    await work;
  }
}
{
  const gate1 = gate();
  const C = defineController((r) => {
    r.get("/", async (ctx) => {
      void ctx.scope;
      await gate1.promise;
      return "late";
    });
  });
  await using app = await make([C], { timeout: 25 });
  const s = await app.listen();
  const res = await fetch(s.url);
  const before = s.activeRequests;
  gate1.resolve();
  await Bun.sleep(10);
  out("17", [res.status, before, s.activeRequests]);
}
{
  const before = process.listenerCount("SIGTERM");
  const app = await make([base]);
  await app.close();
  app.enableShutdownHooks(["SIGTERM"]);
  await app.close();
  out("18", process.listenerCount("SIGTERM") - before);
}
{
  class Broken extends ErrorFilter {
    static inject = [];
    async handleError() {
      throw Error("filter");
    }
  }
  const C = defineController((r) => {
    r.get("/", () => {
      throw Error("handler");
    });
  });
  await using app = await make([C, Broken], { onError: Broken });
  const res = await app.inject("/");
  out("19", [res.status, await res.text()]);
}
{
  const entered = gate(),
    release = gate();
  let active = false;
  const C = defineController((r) => {
    r.get("/", () => String(active));
  });
  const later = defineModule({
    providers: [
      {
        provide: "later",
        useFactory: () => ({
          async onApplicationReady() {
            entered.resolve();
            await release.promise;
            active = true;
          },
        }),
      },
    ],
  });
  await using app = await HttpFactory.create(
    defineModule({ imports: [http(), later], providers: [C] }),
    options,
  );
  const started = app.listen();
  try {
    await bound(entered.promise);
    const s = app.server;
    out("20", [app.state, s.state, s.url ? await (await fetch(s.url)).text() : "not-bound"]);
  } finally {
    release.resolve();
    await started;
  }
}
{
  const entered = gate(),
    release = gate();
  let disposed = false;
  const C = defineController((r) => {
    r.get("/", async (ctx) => {
      await ctx.scope.resolve("owned");
      entered.resolve();
      await release.promise;
      return String(disposed);
    });
  });
  const app = await make([
    C,
    {
      provide: "owned",
      scope: "scoped",
      useFactory: () => ({
        dispose() {
          disposed = true;
        },
      }),
    },
  ]);
  const work = app.inject("/");
  try {
    await bound(entered.promise);
    const close = app.close();
    const early = await Promise.race([close.then(() => true), Bun.sleep(100).then(() => false)]);
    out("21", [early, disposed, app.state, app.server.activeRequests]);
  } finally {
    release.resolve();
    out("21b", await (await work).text());
    await app.close();
  }
}
{
  const pending = gate(),
    finish = gate();
  let disposed = false;
  const C = defineController((r) => {
    r.sse("/events", async (ctx) => {
      await ctx.scope.resolve("resource");
      const stream = new SseStream();
      stream.send({ data: "connected" });
      return stream;
    });
  });
  const app = await make([
    C,
    {
      provide: "resource",
      scope: "scoped",
      useFactory: () => ({
        async dispose() {
          pending.resolve();
          await finish.promise;
          disposed = true;
        },
      }),
    },
  ]);
  const s = await app.listen();
  const res = await fetch(new URL("/events", s.url));
  const reader = res.body.getReader();
  await bound(reader.read());
  const close = app.close();
  try {
    await bound(pending.promise);
    out("22", [
      await Promise.race([close.then(() => true), Bun.sleep(100).then(() => false)]),
      disposed,
    ]);
  } finally {
    finish.resolve();
    await close;
    await reader.cancel().catch(() => {});
  }
}
{
  const C = defineController({ inject: ["feature"] }, (r, feature) => {
    if (feature.enabled) r.get("/one", () => "one");
    else r.get("/two", () => "two");
  });
  const check = async () => {
    await using app = await make([C, { provide: "feature", useValue: { enabled: false } }]);
    const a = await app.inject("/one"),
      b = await app.inject("/two");
    return [app.server.routes.map((r) => r.path), a.status, await a.text(), b.status];
  };
  out(
    "23",
    await check().catch((err) => {
      assert.match(err.message, /route.*deterministic/i);
      return err.message;
    }),
  );
}
{
  const s = Number(process.env.SOAK_SECONDS ?? 0);
  if (s > 0) {
    const C = defineController((r) => {
      r.get("/work/:id", async (ctx) => {
        void ctx.scope;
        void ctx.signal;
        await Bun.sleep(1);
        return ctx.params.id;
      });
    });
    await using app = await make([C], {
      middleware: [async (ctx, next) => await next()],
      timeout: 1500,
    });
    const server = await app.listen();
    const t = performance.now();
    let requests = 0,
      peakActive = 0;
    const samples = [];
    while (performance.now() - t < s * 1000) {
      await Promise.all(
        Array.from({ length: 16 }, async () => {
          const id = String(++requests);
          const response = await fetch(new URL("/work/" + id, server.url));
          assert.equal(await response.text(), id);
        }),
      );
      peakActive = Math.max(peakActive, server.activeRequests);
      if (performance.now() - t >= samples.length * 15000) {
        Bun.gc(true);
        samples.push([requests, process.memoryUsage().heapUsed, process.memoryUsage().rss]);
      }
      await Bun.sleep(50);
    }
    await app.close();
    out("15b", {
      requests,
      peakAfterBatch: peakActive,
      samples,
      ms: Math.round(performance.now() - t),
      end: server.activeRequests,
    });
  }
}
