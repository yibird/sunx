import { expect, test } from "bun:test";
import { nativeRoutes } from "../src/server/native-routes.ts";
import type { RouteInfo } from "../src/types.ts";

test("static fast paths preserve order and overlapping dynamic paths stay in JS", () => {
  const paths = [
    "/",
    "/v1/a",
    "/v1/b",
    "/v1/c",
    "/v1/./alias",
    "/v1/a//b",
    "/v1/used/:id",
    "/v1/used/:name",
    "/v1/free/:id",
    "/v1/also/:id",
    "/v1/third/:id",
    "/v1/fourth/:id",
  ];
  const routes = paths.map((path) => ({ info: { method: "GET", path } as RouteInfo }));
  const selected = nativeRoutes(routes);
  expect(selected.map((r) => r.path)).toEqual([
    "/",
    "/v1/a",
    "/v1/b",
    "/v1/c",
    "/v1/free/:id",
    "/v1/also/:id",
    "/v1/third/:id",
    "/v1/fourth/:id",
  ]);
  expect(selected[0]!.names).toEqual([]);
  expect(selected[4]!.names).toEqual(["id"]);
  expect(selected[0]!.names).not.toBe(selected[1]!.names);
});

test("a disjoint fixed column does not suppress tail checks or ignore a dynamic pivot", () => {
  const select = (paths: string[]) =>
    nativeRoutes(paths.map((path) => ({ info: { method: "GET", path } as RouteInfo }))).map(
      (entry) => entry.path,
    );
  const fixed = ["a", "b", "c", "d", "e", "f"].map((part) => "/items/" + part + "/:id");
  expect(select(fixed)).toEqual(fixed);
  expect(select([...fixed, "/items/a/*"])).toEqual(fixed.slice(1));
  expect(select([...fixed, "/items/:group/:id"])).toEqual([]);
  expect(select(["/items/a/:id", "/items/a/*"])).toEqual([]);
});

test("static: true constant GET/HEAD routes match live TCP & inject, respect drain, and reject invalid handlers", async () => {
  const { defineModule } = await import("@sunxjs/core");
  const { defineController, HttpFactory, HttpModule } = await import("../index.ts");

  const StaticCtrl = defineController({ name: "StaticCtrl", path: "/" }, (r) => {
    r.get("/healthz", { static: true }, () => ({ ok: true }));
    r.get("/text", { static: true }, () => "ready");
    r.get(
      "/banner",
      { static: true },
      () =>
        new Response("ready", {
          headers: { "x-s": "1", "content-type": "text/plain; charset=utf-8" },
        }),
    );
  });
  await using app = await HttpFactory.create(
    defineModule({
      name: "StaticMod",
      imports: [
        HttpModule.forRoot({
          timeout: 0,
          logRoutes: false,
          banner: false,
          session: false,
          server: { port: 0, hostname: "127.0.0.1" },
          shutdown: { drainDelay: 150, timeout: 2_000 },
        }),
      ],
      providers: [StaticCtrl],
    }),
    { logger: false },
  );
  const srv = await app.listen(0);
  const base = srv.url!;

  // Live TCP vs app.inject() parity (GET + HEAD)
  for (const [path, body, ct, xs] of [
    ["/healthz", '{"ok":true}', "application/json; charset=utf-8", null],
    ["/text", "ready", "text/plain; charset=utf-8", null],
    ["/banner", "ready", "text/plain; charset=utf-8", "1"],
  ] as const) {
    const liveGet = await fetch(new URL(path, base));
    const injGet = await app.inject(path);
    expect(liveGet.status).toBe(200);
    expect(injGet.status).toBe(200);
    expect(await liveGet.text()).toBe(body);
    expect(await injGet.text()).toBe(body);
    expect(liveGet.headers.get("content-type")).toBe(ct);
    expect(injGet.headers.get("content-type")).toBe(ct);
    expect(liveGet.headers.get("x-s")).toBe(xs);
    expect(injGet.headers.get("x-s")).toBe(xs);

    const liveHead = await fetch(new URL(path, base), { method: "HEAD" });
    const injHead = await app.inject({ method: "HEAD", path });
    expect(liveHead.status).toBe(200);
    expect(injHead.status).toBe(200);
    expect(await liveHead.text()).toBe("");
    expect(await injHead.text()).toBe("");
    expect(liveHead.headers.get("content-type")).toBe(ct);
    expect(injHead.headers.get("content-type")).toBe(ct);
    expect(liveHead.headers.get("x-s")).toBe(xs);
    expect(injHead.headers.get("x-s")).toBe(xs);
  }

  // Drain swaps static routes back to 503 unavailable
  const drainP = app.drain();
  while (!srv.draining) await Bun.sleep(1);
  const drained = await fetch(new URL("/healthz", base));
  expect(drained.status).toBe(503);
  await drainP;

  // Reject async static route
  const BadAsyncCtrl = defineController({ name: "BadAsyncStatic", path: "/" }, (r) => {
    r.get("/bad-async", { static: true }, async () => ({ ok: false }));
  });
  await using badAsyncApp = await HttpFactory.create(
    defineModule({
      name: "BadAsyncMod",
      imports: [
        HttpModule.forRoot({ timeout: 0, logRoutes: false, banner: false, session: false }),
      ],
      providers: [BadAsyncCtrl],
    }),
    { logger: false },
  );
  await expect(badAsyncApp.bootstrap()).rejects.toThrow(/synchronous constant/);

  // Reject non-GET/HEAD static route
  const BadPostCtrl = defineController({ name: "BadPostStatic", path: "/" }, (r) => {
    r.post("/bad-post", { static: true }, () => ({ ok: false }));
  });
  await using badPostApp = await HttpFactory.create(
    defineModule({
      name: "BadPostMod",
      imports: [
        HttpModule.forRoot({ timeout: 0, logRoutes: false, banner: false, session: false }),
      ],
      providers: [BadPostCtrl],
    }),
    { logger: false },
  );
  await expect(badPostApp.bootstrap()).rejects.toThrow(/only GET and HEAD/);
});
