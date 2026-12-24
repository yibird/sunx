import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import * as fc from "fast-check";
import { Controller, Get, Head, HttpServer, Post, type HttpContext } from "../../index.ts";
import { nativeRoutes } from "../../src/server/index.ts";
import { HttpDispatcher } from "../../src/server/dispatch.ts";
import { HttpFactory, HttpModule, defineController, type HttpMiddleware } from "../../index.ts";
import { z } from "zod";
import { closeApps, localMetadata, startHttp } from "../support.ts";

afterEach(closeApps);

const tag = (route: string, body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", "x-route": route },
  });

/**
 * Mixes routes Bun can serve natively (canonical static and non-overlapping `:param` paths) with
 * routes that must stay on the JS matcher (overlapping params, wildcards, non-ASCII statics), so the
 * native fast path can never change precedence, decoding, or HEAD semantics.
 */
@Controller("/n")
class NativeMixController {
  @Get("/a/b")
  ab() {
    return tag("static-ab", { r: "ab" });
  }
  @Get("/a/:id")
  aParam(ctx: HttpContext<{ id: string }>) {
    return tag("a-param", { id: ctx.params.id });
  }
  @Get("/:x/b")
  xb(ctx: HttpContext<{ x: string }>) {
    return tag("x-b", { x: ctx.params.x });
  }
  @Get("/a/b/*")
  abTail(ctx: HttpContext) {
    return tag("ab-tail", { rest: (ctx.params as Record<string, string>)["*"] });
  }
  @Get("/users/:id")
  user(ctx: HttpContext<{ id: string }>) {
    return tag("user", { id: ctx.params.id, keys: Object.keys(ctx.params) });
  }
  @Post("/users/:id")
  postUser(ctx: HttpContext<{ id: string }>) {
    return tag("post-user", { id: ctx.params.id });
  }
  @Get("/users/:id/posts/:pid")
  post(ctx: HttpContext<{ id: string; pid: string }>) {
    return tag("user-post", { id: ctx.params.id, pid: ctx.params.pid });
  }
  @Get("/你好")
  unicode() {
    return tag("unicode", { r: "hello" });
  }
  @Get("/:word")
  word(ctx: HttpContext<{ word: string }>) {
    return tag("word", { word: ctx.params.word });
  }
  @Get("/h")
  getH() {
    return tag("get-h", { r: "get" });
  }
  @Head("/h")
  headH() {
    return tag("head-h", { r: "head" });
  }
  @Get("/only-get")
  onlyGet(ctx: HttpContext) {
    return tag("only-get", { method: ctx.method });
  }
}
localMetadata(NativeMixController);

const SEG = fc.constantFrom(
  "a",
  "b",
  "users",
  "posts",
  "h",
  "only-get",
  "1",
  "x",
  "%E4%BD%A0%E5%A5%BD",
  "%2F",
  "a%2Fb",
  "%ZZ",
  "%31",
  "",
);
const PATH = fc
  .array(SEG, { minLength: 0, maxLength: 4 })
  .chain((segs) =>
    fc
      .constantFrom("", "/", "?q=1")
      .map((suffix) => `/n${segs.length ? "/" + segs.join("/") : ""}${suffix}`),
  );
const METHOD = fc.constantFrom("GET", "HEAD", "POST", "OPTIONS");

test("native Bun route table and the JS matcher agree on precedence, decoding, HEAD and fallbacks", async () => {
  const feature = defineModule({ name: "NativeMix", providers: [NativeMixController] });
  const { server } = await startHttp({ feature, controllers: [NativeMixController] });
  const base = server.url!.replace(/\/$/, "");

  // The native table must contain exactly the unambiguous routes; everything else stays on JS.
  const native = nativeRoutes(server.routes.map((info) => ({ info })))
    .map((r) => `${r.method} ${r.path}`)
    .sort();
  expect(native).toEqual(
    [
      "GET /n/a/b",
      "GET /n/h",
      "GET /n/only-get",
      "GET /n/users/:id/posts/:pid",
      "HEAD /n/h",
      "POST /n/users/:id",
    ].sort(),
  );
  expect(server).toBeInstanceOf(HttpServer);

  const observe = async (res: Response) => ({
    status: res.status,
    route: res.headers.get("x-route"),
    contentType: res.headers.get("content-type"),
    body: await res.text(),
  });

  // Fixed cases covering each native/JS boundary explicitly.
  const fixed: Array<[string, string, string | null]> = [
    ["GET", "/n/a/b", "static-ab"],
    ["GET", "/n/a/1", "a-param"],
    ["GET", "/n/x/b", "x-b"],
    ["GET", "/n/a/b/c/d", "ab-tail"],
    ["GET", "/n/users/1", "user"],
    ["POST", "/n/users/1", "post-user"],
    ["GET", "/n/users/1/posts/2", "user-post"],
    ["GET", "/n/%E4%BD%A0%E5%A5%BD", "unicode"],
    ["GET", "/n/other", "word"],
    ["HEAD", "/n/h", "head-h"],
    ["HEAD", "/n/only-get", "only-get"],
    ["GET", "/n/users/a%2Fb", "user"],
  ];
  for (const [method, path, route] of fixed) {
    const live = await observe(await fetch(base + path, { method }));
    const injected = await observe(await server.fetch({ method, url: path }));
    expect({ method, path, ...live }).toEqual({ method, path, ...injected });
    expect(live.route).toBe(route);
  }

  await fc.assert(
    fc.asyncProperty(PATH, METHOD, async (path, method) => {
      const live = await observe(await fetch(base + path, { method }));
      const injected = await observe(await server.fetch({ method, url: path }));
      expect({ method, path, ...live }).toEqual({ method, path, ...injected });
    }),
    { numRuns: 120 },
  );
});

test("native, fallback and inject preserve middleware, validation and settlement semantics", async () => {
  const trace: string[] = [];
  const mw: HttpMiddleware = {
    async handle(ctx, next) {
      trace.push("before");
      await ctx.scope.resolve("lease");
      ctx.cookies.set("first", "1");
      ctx.cookies.set("second", "2");
      try {
        if (ctx.query.has("skip")) return new Response("early", { status: 202 });
        return await next();
      } finally {
        trace.push("after");
      }
    },
  };
  const ctrl = defineController((r) => {
    for (const prefix of ["/native", "/fallback"]) {
      const suffix = prefix === "/native" ? "/:id" : "/*";
      r.get(prefix + "/chain" + suffix, { middleware: [mw] }, (ctx) => {
        trace.push("handler");
        const params: Readonly<Record<string, string>> = ctx.params;
        return params.id ?? params["*"];
      });
      r.get(
        prefix + "/validate" + suffix,
        { middleware: [mw], query: z.object({ q: z.string() }) },
        () => {
          trace.push("handler");
          return "unexpected";
        },
      );
      r.get(prefix + "/timeout" + suffix, { middleware: [mw], timeout: 25 }, async (ctx) => {
        trace.push("handler");
        await new Promise<void>((resolve) => ctx.onAbort(() => resolve()));
        return "late";
      });
    }
  });
  await using app = await HttpFactory.create({
    providers: [
      ctrl,
      {
        provide: "lease",
        scope: "scoped",
        useFactory: () => ({
          dispose() {
            trace.push("dispose");
          },
        }),
      },
    ],
    imports: [HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 } })],
  });
  // Count invocations, not compiled candidates. Restore both methods even on failed assertions.
  const proto = HttpDispatcher.prototype;
  const build = proto.buildNativeHandler,
    handle = proto.handleRoute;
  try {
    proto.buildNativeHandler = function (route, method) {
      const run = build.call(this, route, method);
      return (req, srv) => {
        trace.push("native");
        return run(req, srv);
      };
    };
    proto.handleRoute = function (...args) {
      trace.push(args[5] ? "fallback" : "inject");
      return handle.apply(this, args);
    };
    const server = await app.listen();
    for (const entry of ["native", "fallback", "inject"]) {
      for (const [path, status, body, called] of [
        ["chain/a%252Fb", 200, "a%2Fb", true],
        ["chain/1?skip=1", 202, "early", false],
        ["validate/1", 400, "Request validation failed", false],
        ["timeout/1", 504, "Request timed out", true],
      ] as const) {
        trace.length = 0;
        const url = `/${entry === "inject" ? "native" : entry}/${path}`;
        const res =
          entry === "inject" ? await app.inject(url) : await fetch(new URL(url, server.url));
        expect(res.status, url).toBe(status);
        const text = await res.text();
        expect(status >= 400 ? JSON.parse(text).message : text, url).toBe(body);
        expect(
          res.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .sort(),
        ).toEqual(["first=1", "second=2"]);
        await Bun.sleep(0);
        expect(trace, url).toEqual([
          entry,
          "before",
          ...(called ? ["handler"] : []),
          "after",
          "dispose",
        ]);
        expect(server.activeRequests).toBe(0);
      }
    }
  } finally {
    proto.buildNativeHandler = build;
    proto.handleRoute = handle;
  }
});

@Controller("/d")
class NativeDrainController {
  @Get("/work/:id")
  work(ctx: HttpContext<{ id: string }>) {
    return { id: ctx.params.id };
  }
  @Get("/static")
  stat() {
    return { ok: true };
  }
}
localMetadata(NativeDrainController);

test("native routes still honour the drain admission gate over TCP", async () => {
  const feature = defineModule({ name: "NativeDrain", providers: [NativeDrainController] });
  const { server } = await startHttp({
    feature,
    controllers: [NativeDrainController],
    options: { shutdown: { drainDelay: 200 } },
  });
  const base = server.url!.replace(/\/$/, "");
  expect((await fetch(base + "/d/work/7")).status).toBe(200);
  const draining = server.drain();
  for (const path of ["/d/work/7", "/d/static"]) {
    const res = await fetch(base + path, { headers: { connection: "close" } });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
  }
  await draining;
});

@Controller("/trk")
class LazyTrackerController {
  abortedBeforeAwait = false;
  lateSignalAborted = false;
  scopeDisposed = 0;

  @Post("/abort-early")
  async abortEarly(ctx: HttpContext) {
    ctx.onAbort(() => {
      this.abortedBeforeAwait = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    return { ok: true };
  }

  @Post("/late-signal")
  async lateSignal(ctx: HttpContext) {
    await new Promise((r) => setTimeout(r, 120));
    this.lateSignalAborted = ctx.signal.aborted;
    return { aborted: this.lateSignalAborted };
  }
}
localMetadata(LazyTrackerController);

test("lazy 3-state RequestTracker aborts in-flight native POST handlers and never double-decrements activeRequests", async () => {
  const feature = defineModule({
    name: "LazyTrk",
    providers: [LazyTrackerController],
    exports: [LazyTrackerController],
  });
  const { app, server } = await startHttp({
    feature,
    controllers: [LazyTrackerController],
    options: { shutdown: { timeout: 50 } },
  });
  const ctrl = app.get(LazyTrackerController);
  const base = server.url!.replace(/\/$/, "");

  const p1 = fetch(`${base}/trk/abort-early`, { method: "POST", body: "{}" }).catch(() => null);
  const p2 = fetch(`${base}/trk/late-signal`, { method: "POST", body: "{}" }).catch(() => null);
  await Bun.sleep(15);
  expect(server.activeRequests).toBe(2);

  await expect(server.drain()).rejects.toThrow();
  expect(ctrl.abortedBeforeAwait).toBe(true);
  await Promise.all([p1, p2]);
  await Bun.sleep(150);
  expect(ctrl.lateSignalAborted).toBe(true);
  expect(server.activeRequests).toBe(0);
});
