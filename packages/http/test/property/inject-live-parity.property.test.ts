import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import * as fc from "fast-check";
import { Controller, Get, Post, type HttpContext } from "../../index.ts";
import { closeApps, localMetadata, startHttp } from "../support.ts";

afterEach(closeApps);

const NUM_RUNS = 30;

@Controller("/p")
class ParityController {
  @Get("/static")
  staticValue() {
    return { kind: "static" };
  }

  @Get("/users/:id")
  user(ctx: HttpContext<{ id: string }>) {
    return { id: ctx.params.id };
  }

  @Get("/files/*")
  files(ctx: HttpContext) {
    return { rest: (ctx.params as Readonly<Record<string, string>>)["*"] ?? "" };
  }

  @Post("/echo")
  async echo(ctx: HttpContext) {
    if (!(ctx.request.headers.get("content-type") ?? "").includes("application/json")) {
      return { echoed: null };
    }
    return { echoed: (await ctx.request.json()) as unknown };
  }
}
localMetadata(ParityController);

const PATH = fc.oneof(
  fc.constant("/p/static"),
  fc.constant("/p/static/"),
  fc.constant("/p/missing"),
  fc.constant("/p/echo"),
  fc
    .stringMatching(/^[A-Za-z0-9 _.-]{0,12}$/)
    .map((value) => `/p/users/${encodeURIComponent(value)}`),
  fc
    .stringMatching(/^[A-Za-z0-9 _.-]{0,12}$/)
    .map((value) => `/p/files/${encodeURIComponent(value)}/tail`),
  fc.constant("/p/users/%31%32%33"),
  fc.constant("/p/users/a%2Fb"),
  fc.stringMatching(/^[A-Za-z0-9_]{0,8}$/).map((value) => `/p/users/${value}?q=${value}`),
);
const METHOD = fc.constantFrom("GET", "HEAD", "POST");

test("inject and TCP execute zero-arg, context, async, scope, cookie and HEAD paths", async () => {
  const calls: string[] = [];
  @Controller("/branch")
  class BranchController {
    @Get("/zero")
    zero() {
      calls.push("zero");
      return { branch: "zero" };
    }

    @Get("/context/:id")
    context(ctx: HttpContext<{ id: string }>) {
      calls.push(`context:${ctx.params.id}`);
      ctx.cookies.set("branch", ctx.params.id);
      void ctx.scope;
      return ctx.json({ id: ctx.params.id });
    }

    @Get("/async")
    async async() {
      calls.push("async");
      await Promise.resolve();
      return { branch: "async" };
    }

    @Get("/head")
    head() {
      calls.push("head");
      return "body";
    }
  }
  localMetadata(BranchController);
  const feature = defineModule({ name: "BranchEvidence", providers: [BranchController] });
  const { server } = await startHttp({ feature, controllers: [BranchController] });
  const base = server.url!.replace(/\/$/, "");
  const cases = [
    ["GET", "/branch/zero", "zero", '{"branch":"zero"}'],
    ["GET", "/branch/context/7", "context:7", '{"id":"7"}'],
    ["GET", "/branch/async", "async", '{"branch":"async"}'],
    ["HEAD", "/branch/head", "head", ""],
  ] as const;

  for (const [method, path, call, body] of cases) {
    for (const entry of ["inject", "tcp"] as const) {
      const response =
        entry === "inject"
          ? await server.fetch({ method, url: path })
          : await fetch(base + path, { method });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(body);
      if (path === "/branch/context/7")
        expect(response.headers.get("set-cookie")).toContain("branch=7");
      expect(calls).toEqual([call]);
      calls.length = 0;
    }
  }
});

test("app.inject() and a real TCP listener agree across generated paths and methods", async () => {
  const feature = defineModule({ name: "Parity", providers: [ParityController] });
  const { server } = await startHttp({ feature, controllers: [ParityController] });
  const base = server.url!.replace(/\/$/, "");

  await fc.assert(
    fc.asyncProperty(PATH, METHOD, async (path, method) => {
      const body = method === "POST" && path === "/p/echo" ? '{"n":1}' : undefined;
      const headers = body === undefined ? undefined : { "content-type": "application/json" };
      const injected = await server.fetch({ method, url: path, headers, body });
      let live: Response;
      try {
        live = await fetch(base + path, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        });
      } catch (error) {
        throw new Error(`live fetch failed for ${method} ${path}: ${String(error)}`, {
          cause: error,
        });
      }
      const [injectBody, liveBody] = await Promise.all([injected.text(), live.text()]);
      expect({
        status: live.status,
        body: liveBody,
        contentType: live.headers.get("content-type"),
      }).toEqual({
        status: injected.status,
        body: injectBody,
        contentType: injected.headers.get("content-type"),
      });
    }),
    { numRuns: NUM_RUNS },
  );
});
