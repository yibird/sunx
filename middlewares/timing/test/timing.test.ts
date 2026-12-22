import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { endTime, setMetric, startTime, timing, wrapTime } from "../index.ts";

describe("@sunxjs/http-timing", () => {
  test("preserves zero-Promise synchronous execution on sync handlers", () => {
    const mw = timing({ crossOrigin: true });
    expect(mw.sync).toBe(true);
    let stateMapAllocated = false;
    const fakeCtx = {
      get: () => undefined,
      set: () => {
        stateMapAllocated = true;
      },
    } as unknown as HttpContext;

    const raw = mw.handle(fakeCtx, (() => new Response("ok")) as never);
    expect(raw instanceof Response).toBe(true);
    expect(raw instanceof Promise).toBe(false);
    expect(stateMapAllocated).toBe(false);
    const res = raw as Response;
    expect(res.headers.get("timing-allow-origin")).toBe("*");
    expect(res.headers.get("server-timing")).toMatch(/^total;desc="Total";dur=\d+(\.\d+)?$/);
  });

  test("records startTime/endTime, autoEnd, setMetric, and wrapTime (sync & async) in DevTools format", async () => {
    @Controller("/timing")
    class TimingController {
      @Get("/sync")
      syncRoute(ctx: HttpContext) {
        setMetric(ctx, "cache", "HIT");
        setMetric(ctx, "queue", 1.25, "Queue Wait");
        startTime(ctx, "db", 'Primary "SQL"');
        endTime(ctx, "db");
        startTime(ctx, "unclosed", "Auto Closed");
        const items = wrapTime(ctx, "compute", () => [1, 2, 3], "Sync Compute");
        return { count: items.length };
      }

      @Get("/async")
      async asyncRoute(ctx: HttpContext) {
        const val = await wrapTime(
          ctx,
          "rpc",
          async () => {
            await Bun.sleep(2);
            return "ok";
          },
          "Remote Call",
        );
        return { val };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [TimingController],
          middleware: [
            timing({
              precision: 4,
              crossOrigin: "https://devtools.sunx.dev",
              enabled: (ctx) => ctx.query.get("off") !== "1",
            }),
          ],
        }),
      ],
      providers: [TimingController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    const syncRes = await app.inject({ method: "GET", path: "/timing/sync" });
    expect(syncRes.status).toBe(200);
    expect(syncRes.headers.get("timing-allow-origin")).toBe("https://devtools.sunx.dev");
    const st = syncRes.headers.get("server-timing") ?? "";
    expect(st).toContain('cache;desc="HIT"');
    expect(st).toContain('queue;desc="Queue Wait";dur=1.25');
    expect(st).toContain('db;desc="Primary \\"SQL\\"";dur=');
    expect(st).toContain('compute;desc="Sync Compute";dur=');
    expect(st).toContain('unclosed;desc="Auto Closed";dur=');
    expect(st).toContain('total;desc="Total";dur=');

    const asyncRes = await app.inject({ method: "GET", path: "/timing/async" });
    const asyncSt = asyncRes.headers.get("server-timing") ?? "";
    expect(asyncSt).toContain('rpc;desc="Remote Call";dur=');
    expect(asyncSt).toContain('total;desc="Total";dur=');

    const disabledRes = await app.inject({ method: "GET", path: "/timing/sync?off=1" });
    expect(disabledRes.headers.get("server-timing")).toBeNull();

    await app.close();
  });

  test("validates options and RFC 9110 metric tokens", () => {
    expect(() => timing({ unknown: true } as never)).toThrow(HttpDefinitionError);
    expect(() => timing({ precision: 9 })).toThrow(HttpDefinitionError);
    expect(() => timing({ totalName: "bad name" })).toThrow(HttpDefinitionError);
    expect(() => timing({ crossOrigin: "   " })).toThrow(HttpDefinitionError);
  });
});
