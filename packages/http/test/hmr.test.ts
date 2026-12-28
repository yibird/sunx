import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  defineController,
  HttpFactory,
  HttpModule,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "../index.ts";
import { hotServe, stopHotServe } from "../src/hmr.ts";

test("hotServe swaps route handlers in-place, keeps v1 alive on failed reload, and supports independent slots", async () => {
  const slotA = `hmr-test-a-${crypto.randomUUID()}`;
  const slotB = `hmr-test-b-${crypto.randomUUID()}`;
  const CtrlV1 = defineController({ name: "CtrlV1", path: "/" }, (r) => {
    r.get("/version", () => ({ version: 1 }));
  });
  const CtrlV2 = defineController({ name: "CtrlV2", path: "/" }, (r) => {
    r.get("/version", () => ({ version: 2 }));
    r.get("/added", () => ({ ok: true }));
  });
  const CtrlBroken = defineController({ name: "CtrlBroken", path: "/" }, (r) => {
    r.get("/bad", { static: true }, async () => ({ ok: false }));
  });
  const CtrlB = defineController({ name: "CtrlB", path: "/" }, (r) => {
    r.get("/who", () => "slot-b");
  });

  const makeMod = (ctrl: typeof CtrlV1) =>
    defineModule({
      name: "HmrMod",
      imports: [HttpModule.forRoot({ logRoutes: false, banner: false, session: false })],
      providers: [ctrl],
    });

  try {
    const h1 = await hotServe(makeMod(CtrlV1), {
      id: slotA,
      port: 0,
      hostname: "127.0.0.1",
      logger: false,
    });
    const hB = await hotServe(makeMod(CtrlB), {
      id: slotB,
      port: 0,
      hostname: "127.0.0.1",
      logger: false,
    });
    expect(h1.reloaded).toBe(false);
    expect(hB.port).not.toBe(h1.port);
    expect(await (await fetch(`${h1.url}version`)).json()).toEqual({ version: 1 });
    expect(await (await fetch(`${hB.url}who`)).text()).toBe("slot-b");

    // Failed reload rejects while v1 remains live on the exact same port!
    await expect(
      hotServe(makeMod(CtrlBroken), { id: slotA, port: 0, hostname: "127.0.0.1", logger: false }),
    ).rejects.toThrow(/synchronous constant/);
    expect(await (await fetch(`${h1.url}version`)).json()).toEqual({ version: 1 });

    // Valid reload swaps cleanly
    const h2 = await hotServe(makeMod(CtrlV2), {
      id: slotA,
      port: 0,
      hostname: "127.0.0.1",
      logger: false,
    });
    expect(h2.reloaded).toBe(true);
    expect(h2.port).toBe(h1.port);
    expect(await (await fetch(`${h2.url}version`)).json()).toEqual({ version: 2 });
    expect(await (await fetch(`${h2.url}added`)).json()).toEqual({ ok: true });
  } finally {
    await stopHotServe(slotA);
    await stopHotServe(slotA); // idempotent
    await stopHotServe(slotB);
  }
});

test("HttpServer.inspectRoutes reports static, tier1, tier2, and tier3 dispatch tiers", async () => {
  const mw: HttpMiddleware<true> = {
    sync: true,
    handle(_ctx: HttpContext, next: HttpSyncNext) {
      return next();
    },
  };
  const Ctrl = defineController({ name: "InspectCtrl", path: "/" }, (r) => {
    r.get("/static", { static: true }, () => ({ ok: true }));
    r.get("/t1", () => "hi");
    r.get("/t2", (ctx) => ({ p: ctx.path }));
    r.get("/t3", { middleware: [mw] }, () => "wrapped");
  });

  await using app = await HttpFactory.create(
    defineModule({
      name: "InspectMod",
      imports: [HttpModule.forRoot({ logRoutes: false, banner: false, session: false })],
      providers: [Ctrl],
    }),
    { logger: false },
  );
  await app.bootstrap();
  const rows = app.server.inspectRoutes();
  const byPath = new Map(rows.map((row) => [row.path, row]));
  expect(byPath.get("/static")?.tier).toBe("static");
  expect(byPath.get("/t1")?.tier).toBe("tier1");
  expect(byPath.get("/t2")?.tier).toBe("tier2");
  expect(byPath.get("/t3")?.tier).toBe("tier3");
  expect(byPath.get("/t3")?.middlewareCount).toBe(1);
});
