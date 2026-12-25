import { afterEach, expect, test } from "bun:test";
import { createToken, defineModule } from "@sunxjs/core";
import {
  Controller,
  createMetadataKey,
  createSchemaAdapter,
  defineController,
  Get,
  html,
  HttpDefinitionError,
  json,
  Middleware,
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

test("functional defineController supports zero-dep shorthand, DI inject, schemas, middleware, metadata, decorators and SSE", async () => {
  const GREETING = createToken<string>("test:greeting");
  const OPTIONAL_TAG = createToken<string>("test:optional-tag");
  const ROLE = createMetadataKey<string>("sunx.test:func-role");

  const upperBody = createSchemaAdapter<{ readonly msg: string }>((raw) => {
    const obj = raw as { msg?: unknown } | null;
    if (!obj || typeof obj.msg !== "string") {
      return { issues: [{ message: "msg must be string", path: ["msg"] }] };
    }
    return { value: { msg: obj.msg.toUpperCase() } };
  });

  // 1. 无依赖简写
  const HealthController = defineController("/health", (r) => {
    r.get(() => "plain");
    r.get("/empty", () => null);
    r.route("POST", "/ping", { status: 202 }, () => ({ pong: true }));
  });

  // 2. 完整配置 + 依赖注入（含可选依赖）、Schema 推导、中间件、元数据、装饰器复用与 SSE
  const ExplicitController = defineController(
    {
      name: "ExplicitController",
      path: "/explicit",
      inject: [GREETING, { token: OPTIONAL_TAG, optional: true }],
      metadata: [[ROLE, "controller-role"]],
      decorators: [
        Middleware(async (_ctx, next) => {
          const res = await next();
          res.headers.set("x-ctrl", "1");
          return res;
        }),
      ],
    },
    (r, greeting, optionalTag) => {
      r.get("/hello/:who", { name: "hello" }, (ctx) => ({
        message: `${greeting}, ${ctx.params.who}`,
        tag: optionalTag ?? "none",
        role: ctx.route.metadata.get(ROLE),
      }));

      r.post(
        "/echo",
        {
          name: "echo",
          body: upperBody,
          status: 201,
          responseHeaders: { "x-route": "explicit" },
          decorators: [SetMetadata(ROLE, "route-role")],
        },
        (ctx) => ({
          msg: ctx.body.msg,
          role: ctx.route.metadata.get(ROLE),
        }),
      );

      r.sse({ path: "/stream", name: "stream" }, async function* () {
        yield { data: greeting };
      });
    },
  );

  const feature = defineModule({
    name: "Explicit",
    providers: [{ provide: GREETING, useValue: "Hi" }, HealthController, ExplicitController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [
      { controller: HealthController, module: feature },
      { controller: ExplicitController, module: feature },
    ],
  });

  const plainRes = await fetch(`${server.url!}/health`);
  expect(plainRes.headers.get("content-type")).toContain("text/plain");
  expect(await plainRes.text()).toBe("plain");

  const empty = await fetch(`${server.url!}/health/empty`);
  expect(empty.status).toBe(204);

  const routeVerb = await fetch(`${server.url!}/health/ping`, { method: "POST" });
  expect(routeVerb.status).toBe(202);
  expect(await routeVerb.json()).toEqual({ pong: true });

  const hello = await fetch(`${server.url!}/explicit/hello/Ada`);
  expect(hello.headers.get("x-ctrl")).toBe("1");
  expect(await hello.json()).toEqual({
    message: "Hi, Ada",
    tag: "none",
    role: "controller-role",
  });

  const echo = await fetch(`${server.url!}/explicit/echo`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ msg: "sunx" }),
  });
  expect(echo.status).toBe(201);
  expect(echo.headers.get("x-route")).toBe("explicit");
  expect(echo.headers.get("x-ctrl")).toBe("1");
  expect(await echo.json()).toEqual({ msg: "SUNX", role: "route-role" });

  const sseRes = await fetch(`${server.url!}/explicit/stream`);
  expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
  expect(await sseRes.text()).toContain("data: Hi");

  expect(
    server.routes
      .filter((r) => r.controller === "ExplicitController")
      .map((route) => route.handler),
  ).toEqual(["hello", "echo", "stream"]);
});

test("defineController validates options, route builders, and empty controllers eagerly", () => {
  expect(() => defineController("/empty", () => {})).toThrow(HttpDefinitionError);
  expect(() => defineController({ path: "/a", prefix: "/b" } as never, () => {})).toThrow(
    HttpDefinitionError,
  );
  expect(() => defineController({ unknownKey: true } as never, () => {})).toThrow(
    HttpDefinitionError,
  );
  expect(() => defineController({ name: "" }, (r) => r.get(() => "ok"))).toThrow(
    HttpDefinitionError,
  );
  expect(() => defineController({ inject: [null as never] }, (r) => r.get(() => "ok"))).toThrow(
    HttpDefinitionError,
  );
  expect(() => (defineController as Function)({ path: "/missing-cb" })).toThrow(
    HttpDefinitionError,
  );
  expect(() => defineController("/async", (async () => {}) as unknown as () => void)).toThrow(
    HttpDefinitionError,
  );
  expect(() =>
    defineController("/dup-name", (r) => {
      r.get("/a", { name: "same" }, () => "a");
      r.get("/b", { name: "same" }, () => "b");
    }),
  ).toThrow(HttpDefinitionError);
  expect(() =>
    defineController("/bad-verb", (r) => {
      r.route("INVALID" as never, "/", () => "x");
    }),
  ).toThrow(HttpDefinitionError);
  expect(() =>
    defineController("/conflict-path", (r) => {
      // @ts-expect-error Conflicting literal paths must also fail at registration from JS.
      r.get("/a", { path: "/b" }, () => "x");
    }),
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

test.each([204, 205, 304])("response helpers omit content at status %i", (status) => {
  const init = { status, headers: { "x-marker": "kept" } };
  for (const res of [json({ ok: true }, init), text("ok", init), html("<p>ok</p>", init)]) {
    expect(res.status).toBe(status);
    expect(res.body).toBeNull();
    expect(res.headers.get("x-marker")).toBe("kept");
  }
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
      const stream = new SseStream({ heartbeat: 0 });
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

test("internal OpenAPI introspection symbol reads routes from @Controller and defineController without instantiating", () => {
  const sym = Symbol.for("sunx:http:describe-controller");
  const DEP = createToken<{ run(): string }>("test:never-constructed");

  @Controller("/class-ctrl")
  class ClassCtrl {
    constructor() {
      throw new Error("must not construct ClassCtrl");
    }

    @Get("/:id", { status: 201 })
    find() {
      return null;
    }
  }

  const FuncCtrl = defineController({ path: "/func-ctrl", inject: [DEP] }, (r, dep) => {
    r.get("/:id", { name: "find", status: 202 }, () => dep.run());
  });

  const read = (ctrl: unknown) =>
    (
      (ctrl as Record<symbol, Function>)[sym]! as (
        m?: string,
      ) => readonly { path: string; status?: number }[]
    ).call(ctrl, "TestMod");

  const classRoutes = read(ClassCtrl);
  expect(classRoutes[0]?.path).toBe("/class-ctrl/:id");
  expect(classRoutes[0]?.status).toBe(201);

  const funcRoutes = read(FuncCtrl);
  expect(funcRoutes[0]?.path).toBe("/func-ctrl/:id");
  expect(funcRoutes[0]?.status).toBe(202);
});
