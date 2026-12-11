import { afterEach, expect, test } from "bun:test";
import type { BunRequest } from "bun";
import { defineModule } from "@sunx/core";
import fc from "fast-check";
import { RequestContext } from "../../src/context/context.ts";
import { bodyLimit, Controller, Post, type HttpContext } from "../../index.ts";
import { closeApps, localMetadata, startHttp } from "../support.ts";

afterEach(closeApps);

const NUM_RUNS = 20;

test("a request scope is disposed exactly once even when dispose() is called repeatedly", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), async (touchScope, deferred) => {
      let disposals = 0;
      const moduleRef = {
        createScope: () => ({
          async dispose() {
            disposals += 1;
          },
        }),
      };
      const ctx = new RequestContext(
        new Request("http://localhost/test") as unknown as BunRequest,
        { path: "/test", method: "GET" } as never,
        moduleRef as never,
      );
      if (touchScope) void ctx.scope;
      if (deferred) ctx.deferDispose();
      await ctx.dispose();
      await ctx.dispose();
      expect(disposals).toBe(touchScope ? 1 : 0);
    }),
    { numRuns: NUM_RUNS },
  );
});

test("middleware routes snapshot Content-Length before downstream header mutation", () => {
  const headers = new Headers({ "content-length": "10" });
  const request = {
    method: "POST",
    headers,
    url: "http://localhost/echo",
  } as unknown as BunRequest;
  const route = { path: "/echo", method: "POST" } as never;
  const options = {
    server: { requestIP: () => null },
    trustedProxies: { kind: "none" } as const,
    captureTransportBodyLength: true,
  };
  const captured = new RequestContext(request, route, undefined, options);
  const lazy = new RequestContext(request, route, undefined, {
    server: { requestIP: () => null },
    trustedProxies: { kind: "none" },
  });
  headers.set("content-length", "1");
  expect(captured.transportBodyLength).toBe(10);
  expect(lazy.transportBodyLength).toBe(1);
});

@Controller("/limit")
class LimitController {
  @Post("/echo")
  async echo(ctx: HttpContext) {
    return { length: (await ctx.request.text()).length };
  }
}
localMetadata(LimitController);

test("bodyLimit Content-Length fast rejection matches live and injected requests", async () => {
  const feature = defineModule({ name: "Limit", providers: [LimitController] });
  const { server } = await startHttp({
    feature,
    controllers: [LimitController],
    middleware: [bodyLimit({ maxBytes: 16 })],
  });
  const base = server.url!.replace(/\/$/, "");

  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 40 }), async (length) => {
      const body = "a".repeat(length);
      const headers = { "content-type": "text/plain" };
      const injected = await server.fetch({
        method: "POST",
        url: "/limit/echo",
        headers,
        body,
      });
      const live = await fetch(`${base}/limit/echo`, { method: "POST", headers, body });
      const [injectBody, liveBody] = await Promise.all([injected.text(), live.text()]);
      expect({ status: live.status, body: liveBody }).toEqual({
        status: injected.status,
        body: injectBody,
      });
      // POST 成功默认 201；超限在读取 body 前由 bodyLimit 拒绝。
      expect(injected.status).toBe(length > 16 ? 413 : 201);
    }),
    { numRuns: NUM_RUNS },
  );
});
