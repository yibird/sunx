import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule, type HttpMiddleware } from "../index.ts";
import { PoolRegistry, trimFreelist } from "../src/server/pool-registry.ts";

test("trimFreelist caps intrusive freelist length and clears tail link", () => {
  interface Node {
    id: number;
    free: Node | undefined;
  }
  const n3: Node = { id: 3, free: undefined };
  const n2: Node = { id: 2, free: n3 };
  const n1: Node = { id: 1, free: n2 };

  const two = trimFreelist(n1, 2);
  expect(two.size).toBe(2);
  expect(two.head).toBe(n1);
  expect(n2.free).toBeUndefined();

  const zero = trimFreelist(two.head, 0);
  expect(zero.size).toBe(0);
  expect(zero.head).toBeUndefined();
});

test("PoolRegistry validates HttpModule.pool options and shrinks registered pools", async () => {
  const reg = new PoolRegistry({ maxPerRoute: 10, idleLowWater: 3, idleShrinkMs: 0 });
  const observed: number[] = [];
  reg.register((keep) => observed.push(keep));
  reg.shrinkAll();
  reg.shrinkAll(1);
  reg.clearAll();
  expect(observed).toEqual([3, 1, 0]);

  await expect(
    HttpFactory.create(
      defineModule({
        name: "BadPool1",
        imports: [HttpModule.forRoot({ pool: { maxPerRoute: -1 } })],
      }),
      { logger: false },
    ),
  ).rejects.toThrow(/maxPerRoute/);

  await expect(
    HttpFactory.create(
      defineModule({
        name: "BadPool2",
        imports: [HttpModule.forRoot({ pool: { idleShrinkMs: -5 } })],
      }),
      { logger: false },
    ),
  ).rejects.toThrow(/idleShrinkMs/);
});

test("timeout > 0 fused middleware serves sync/async responses lazily and fires real 504 timeout", async () => {
  const mwAsync: HttpMiddleware = {
    async handle(_ctx, next) {
      const res = await next();
      res.headers.set("x-fused", "1");
      return res;
    },
  };
  const mwSync: HttpMiddleware<true> = {
    sync: true,
    handle(_ctx, next) {
      return next();
    },
  };

  const C = defineController({ name: "FusedTimeoutCtrl", path: "/" }, (r) => {
    r.get("/fast-sync", { middleware: [mwSync] }, () => new Response("ok-sync"));
    r.get("/fast-async", { middleware: [mwAsync] }, async () => {
      await Promise.resolve();
      return { ok: true };
    });
    r.get("/slow", { middleware: [mwAsync] }, async () => {
      await Bun.sleep(250);
      return { ok: false };
    });
  });

  await using app = await HttpFactory.create(
    defineModule({
      name: "FusedTimeoutMod",
      imports: [
        HttpModule.forRoot({
          timeout: 60,
          logRoutes: false,
          banner: false,
          session: false,
          pool: { maxPerRoute: 8, idleLowWater: 2, idleShrinkMs: 0 },
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [C],
    }),
    { logger: false },
  );
  const srv = await app.listen(0);
  const base = srv.url!;

  const syncRes = await fetch(new URL("/fast-sync", base));
  expect(syncRes.status).toBe(200);
  expect(await syncRes.text()).toBe("ok-sync");

  const asyncRes = await fetch(new URL("/fast-async", base));
  expect(asyncRes.status).toBe(200);
  expect(asyncRes.headers.get("x-fused")).toBe("1");
  expect(await asyncRes.json()).toEqual({ ok: true });

  const slowRes = await fetch(new URL("/slow", base));
  expect(slowRes.status).toBe(504);

  srv.shrinkPools();
  await Bun.sleep(300);
  expect(srv.activeRequests).toBe(0);
});
