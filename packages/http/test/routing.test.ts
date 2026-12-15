import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  createMetadataKey,
  defineController,
  Get,
  html,
  HttpDefinitionError,
  json,
  noContent,
  redirect,
  SetMetadata,
  Sse,
  SseStream,
  text,
  type HttpContext,
} from "../index.ts";
import { closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

test("merges class and method metadata, normalizes paths and exposes request context", async () => {
  const ROLE = createMetadataKey<string>("sunx.test:role");
  const CLASS_ONLY = createMetadataKey<string>("sunx.test:class-only");

  @Controller("api/v1/")
  @SetMetadata(ROLE, "class-role")
  @SetMetadata(CLASS_ONLY, "class-only")
  class MetaController {
    @Get("users/")
    @SetMetadata(ROLE, "method-role")
    list(ctx: HttpContext) {
      return {
        role: ctx.route.metadata.get(ROLE),
        classOnly: ctx.route.metadata.get(CLASS_ONLY),
        path: ctx.route.path,
        query: ctx.query.get("q"),
        header: ctx.headers.get("x-test"),
        routeController: ctx.route.controller,
        routeHandler: ctx.route.handler,
        routeModule: ctx.route.module,
        sse: ctx.route.sse,
      };
    }

    @Get()
    root(ctx: HttpContext) {
      return ctx.route.path;
    }
  }
  localMetadata(MetaController);
  const feature = defineModule({ name: "Meta", providers: [MetaController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: MetaController, module: feature }],
  });

  const response = await fetch(`${server.url!}/api/v1/users?q=1`, { headers: { "x-test": "in" } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    role: "method-role",
    classOnly: "class-only",
    path: "/api/v1/users",
    query: "1",
    header: "in",
    routeController: "MetaController",
    routeHandler: "list",
    routeModule: "Meta",
    sse: false,
  });
  const root = await fetch(`${server.url!}/api/v1`);
  expect(root.headers.get("content-type")).toContain("text/plain");
  expect(await root.text()).toBe("/api/v1");
  expect(server.routes.map((route) => `${route.method} ${route.path}`)).toEqual([
    "GET /api/v1/users",
    "GET /api/v1",
  ]);
});

test("defineController maps explicit routes, options and status codes", async () => {
  @defineController({
    path: "/explicit",
    routes: [
      { method: "GET", path: "hello", handler: "hello" },
      {
        method: "POST",
        path: "/echo",
        handler: "echo",
        schemas: { status: 201, responseHeaders: { "x-route": "explicit" } },
      },
      { method: "GET", path: "empty", handler: "empty" },
    ],
  })
  class ExplicitController {
    hello() {
      return "plain";
    }

    echo() {
      return { ok: true };
    }

    empty() {
      return null;
    }

    unused() {
      return "not registered";
    }
  }
  localMetadata(ExplicitController);
  const feature = defineModule({ name: "Explicit", providers: [ExplicitController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: ExplicitController, module: feature }],
  });

  const hello = await fetch(`${server.url!}/explicit/hello`);
  expect(hello.headers.get("content-type")).toContain("text/plain");
  expect(await hello.text()).toBe("plain");

  const echo = await fetch(`${server.url!}/explicit/echo`, { method: "POST" });
  expect(echo.status).toBe(201);
  expect(echo.headers.get("x-route")).toBe("explicit");
  expect(await echo.json()).toEqual({ ok: true });

  const empty = await fetch(`${server.url!}/explicit/empty`);
  expect(empty.status).toBe(204);
  expect(await empty.text()).toBe("");
  expect(server.routes.map((route) => route.handler)).toEqual(["hello", "echo", "empty"]);
});

test("defineController rejects a missing handler method", () => {
  class BrokenController {}
  expect(() =>
    defineController({ path: "/", routes: [{ method: "GET", path: "/", handler: "missing" }] })(
      BrokenController,
      { kind: "class" } as ClassDecoratorContext,
    ),
  ).toThrow(HttpDefinitionError);
});

test("route decorators reject duplicate routes and symbol method names", () => {
  expect(() => {
    @Controller("/dup")
    class DuplicateController {
      @Get("/one")
      @Get("/two")
      handler() {
        return "x";
      }
    }
    void DuplicateController;
  }).toThrow(HttpDefinitionError);

  expect(() =>
    Get("/")(() => "x", { name: Symbol("method") } as unknown as ClassMethodDecoratorContext),
  ).toThrow(HttpDefinitionError);
  expect(() =>
    Sse("/")(
      (() => "x") as never,
      { name: Symbol("method") } as unknown as ClassMethodDecoratorContext,
    ),
  ).toThrow(HttpDefinitionError);
});

test("verb route options and response helpers produce deterministic responses", async () => {
  @Controller("/options")
  class OptionsController {
    @Get("/created", { status: 201, responseHeaders: { "x-verb": "yes" } })
    created() {
      return "made";
    }
  }
  localMetadata(OptionsController);
  const feature = defineModule({ name: "Options", providers: [OptionsController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: OptionsController, module: feature }],
  });
  const response = await fetch(`${server.url!}/options/created`);
  expect(response.status).toBe(201);
  expect(response.headers.get("x-verb")).toBe("yes");
  expect(response.headers.get("content-type")).toContain("text/plain");
  expect(await response.text()).toBe("made");
});

test("response helpers and every controller result shape", async () => {
  const jsonResponse = json({ ok: true }, { status: 202 });
  expect(jsonResponse.status).toBe(202);
  expect(jsonResponse.headers.get("content-type")).toContain("application/json");
  expect(await jsonResponse.json()).toEqual({ ok: true });

  const textResponse = text("hello", { headers: { "x-custom": "1" } });
  expect(textResponse.headers.get("content-type")).toContain("text/plain");
  expect(textResponse.headers.get("x-custom")).toBe("1");
  expect(await textResponse.text()).toBe("hello");
  expect(
    text("raw", { headers: { "content-type": "text/custom" } }).headers.get("content-type"),
  ).toBe("text/custom");

  const htmlResponse = html("<p>x</p>");
  expect(htmlResponse.headers.get("content-type")).toContain("text/html");
  expect(await htmlResponse.text()).toBe("<p>x</p>");

  const moved = redirect("/elsewhere", 307);
  expect(moved.status).toBe(307);
  expect(moved.headers.get("location")).toBe("/elsewhere");
  expect(redirect("/default").status).toBe(302);

  const empty = noContent();
  expect(empty.status).toBe(204);
  expect(noContent({ status: 200 }).status).toBe(200);

  @Controller("/shapes")
  class ShapesController {
    @Get("/response")
    response() {
      return new Response("teapot", { status: 418 });
    }

    @Get("/json", { status: 202, responseHeaders: { "x-norm": "json" } })
    asJson() {
      return { a: 1 };
    }

    @Get("/text", { responseHeaders: { "x-norm": "text" } })
    asText() {
      return "plain";
    }

    @Get("/custom-text")
    customText() {
      return text("raw", { headers: { "content-type": "text/custom" } });
    }

    @Get("/null")
    empty() {
      return null;
    }

    @Get("/empty-status", { status: 202 })
    emptyStatus() {
      return undefined;
    }

    @Get("/stream")
    stream() {
      const stream = new SseStream({ heartbeatMs: 0 });
      stream.send({ data: "shape" });
      stream.close();
      return stream;
    }
  }
  localMetadata(ShapesController);
  const feature = defineModule({ name: "Shapes", providers: [ShapesController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: ShapesController, module: feature }],
  });

  const passthrough = await fetch(`${server.url!}/shapes/response`);
  expect(passthrough.status).toBe(418);
  expect(await passthrough.text()).toBe("teapot");

  const asJson = await fetch(`${server.url!}/shapes/json`);
  expect(asJson.status).toBe(202);
  expect(asJson.headers.get("x-norm")).toBe("json");
  expect(asJson.headers.get("content-type")).toContain("application/json");
  expect(await asJson.json()).toEqual({ a: 1 });

  const asText = await fetch(`${server.url!}/shapes/text`);
  expect(asText.headers.get("content-type")).toContain("text/plain");
  expect(asText.headers.get("x-norm")).toBe("text");
  expect(await asText.text()).toBe("plain");

  const customText = await fetch(`${server.url!}/shapes/custom-text`);
  expect(customText.headers.get("content-type")).toBe("text/custom");
  expect(await customText.text()).toBe("raw");

  expect((await fetch(`${server.url!}/shapes/null`)).status).toBe(204);
  expect((await fetch(`${server.url!}/shapes/empty-status`)).status).toBe(202);

  const streamed = await fetch(`${server.url!}/shapes/stream`);
  expect(streamed.headers.get("content-type")).toBe("text/event-stream");
  expect(await streamed.text()).toContain("data: shape");
});
