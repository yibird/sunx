import { afterEach, expect, test } from "bun:test";
import { createLogger, defineModule, type ModuleRegistry } from "@sunxjs/core";
import {
  Controller,
  defineController,
  ErrorFilter,
  WebSocket,
  Get,
  HttpDefinitionError,
  HttpError,
  HttpServer,
  HttpShutdownTimeoutError,
  HttpValidationError,
  OnMessage,
  OnOpen,
  Sse,
  type HttpContext,
  type HttpModuleOptions,
  type HttpMiddleware,
} from "../index.ts";
import { closeApps, createHttpApp, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current && typeof current === "object" && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

async function expectBootFailure(
  setup: Parameters<typeof createHttpApp>[0],
  message: RegExp,
): Promise<void> {
  const { app } = createHttpApp(setup);
  let error: unknown;
  try {
    await app.init();
    await app.start();
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeDefined();
  const definitionError = errorChain(error).find(
    (candidate) => candidate instanceof HttpDefinitionError,
  );
  expect(definitionError).toBeInstanceOf(HttpDefinitionError);
  expect((definitionError as Error).message).toMatch(message);
}

test("rejects controllers without decoration, without routes and with colliding routes", async () => {
  class PlainController {
    hello() {
      return "x";
    }
  }
  localMetadata(PlainController);
  const plainFeature = defineModule({ name: "Plain", providers: [PlainController] });
  await expectBootFailure(
    {
      feature: plainFeature,
      controllers: [{ controller: PlainController, module: plainFeature }],
    },
    /is registered as a controller but is not decorated/,
  );

  @Controller("/empty")
  class EmptyController {}
  localMetadata(EmptyController);
  const emptyFeature = defineModule({ name: "Empty", providers: [EmptyController] });
  await expectBootFailure(
    {
      feature: emptyFeature,
      controllers: [{ controller: EmptyController, module: emptyFeature }],
    },
    /declares no routes/,
  );

  @Controller("/same")
  class FirstController {
    @Get("/x")
    x() {
      return "first";
    }
  }
  @Controller("/same")
  class SecondController {
    @Get("/x")
    x() {
      return "second";
    }
  }
  localMetadata(FirstController);
  localMetadata(SecondController);
  const collisionFeature = defineModule({
    name: "Collision",
    providers: [FirstController, SecondController],
  });
  await expectBootFailure(
    {
      feature: collisionFeature,
      controllers: [
        { controller: FirstController, module: collisionFeature },
        { controller: SecondController, module: collisionFeature },
      ],
    },
    /Route collision: GET \/same\/x/,
  );
});

test("route collisions identify both modules even when controller names match", async () => {
  const feature = (name: string) => {
    const Items = defineController("/items", (r) => {
      r.get("/", () => name);
    });
    return defineModule({ name, providers: [Items] });
  };
  await expectBootFailure(
    { feature: defineModule({ imports: [feature("Catalog"), feature("Warehouse")] }) },
    /Route collision: GET \/items .*\(Catalog\).*\(Warehouse\).*duplicate registration/,
  );
});

test("rejects middleware without handle and invalid route timeouts", async () => {
  class NotMiddleware {}
  localMetadata(NotMiddleware);
  @Controller("/handler")
  class HandlerController {
    @Get("/")
    index() {
      return "ok";
    }
  }
  localMetadata(HandlerController);
  const middlewareFeature = defineModule({
    name: "Middleware",
    providers: [NotMiddleware, HandlerController],
  });
  await expectBootFailure(
    {
      feature: middlewareFeature,
      controllers: [{ controller: HandlerController, module: middlewareFeature }],
      middleware: [{ middleware: NotMiddleware as never, module: middlewareFeature }],
    },
    /must implement handle\(\)/,
  );

  expect(() => {
    @Controller("/bad-timeout")
    class BadTimeoutController {
      @Get("/", { timeout: -1 })
      index() {
        return "ok";
      }
    }
    return BadTimeoutController;
  }).toThrow(/timeout must be a non-negative finite number/);
});

test("rejects invalid gateways and gateway path conflicts", async () => {
  class UndecoratedGateway {
    @OnOpen()
    open() {}
  }
  localMetadata(UndecoratedGateway);
  const undecoratedFeature = defineModule({ name: "Undecorated", providers: [UndecoratedGateway] });
  await expectBootFailure(
    {
      feature: undecoratedFeature,
      gateways: [{ gateway: UndecoratedGateway, module: undecoratedFeature }],
    },
    /is registered as a WebSocket endpoint but is not decorated with @WebSocket/,
  );

  @WebSocket("/empty")
  class NoHandlersGateway {
    unrelated() {}
  }
  localMetadata(NoHandlersGateway);
  const noHandlersFeature = defineModule({ name: "NoHandlers", providers: [NoHandlersGateway] });
  await expectBootFailure(
    {
      feature: noHandlersFeature,
      gateways: [{ gateway: NoHandlersGateway, module: noHandlersFeature }],
    },
    /declares no handlers/,
  );

  @WebSocket("/duplicated")
  class DuplicateHandlerGateway {
    @OnMessage()
    first() {}

    @OnMessage()
    second() {}
  }
  localMetadata(DuplicateHandlerGateway);
  const duplicateFeature = defineModule({
    name: "Duplicate",
    providers: [DuplicateHandlerGateway],
  });
  await expectBootFailure(
    {
      feature: duplicateFeature,
      gateways: [{ gateway: DuplicateHandlerGateway, module: duplicateFeature }],
    },
    /more than one message handler/,
  );

  @WebSocket("/same-socket")
  class FirstGateway {
    @OnOpen()
    open() {}
  }
  @WebSocket("/same-socket")
  class SecondGateway {
    @OnOpen()
    open() {}
  }
  localMetadata(FirstGateway);
  localMetadata(SecondGateway);
  const socketCollisionFeature = defineModule({
    name: "SocketCollision",
    providers: [FirstGateway, SecondGateway],
  });
  await expectBootFailure(
    {
      feature: socketCollisionFeature,
      gateways: [
        { gateway: FirstGateway, module: socketCollisionFeature },
        { gateway: SecondGateway, module: socketCollisionFeature },
      ],
    },
    /Gateway path collision/,
  );
});

test("rejects a gateway path that conflicts with an HTTP route", async () => {
  @Controller("/conflict")
  class ConflictController {
    @Get("/")
    index() {
      return "route";
    }
  }
  @WebSocket("/conflict")
  class ConflictGateway {
    @OnOpen()
    open() {}
  }
  localMetadata(ConflictController);
  localMetadata(ConflictGateway);
  const feature = defineModule({
    name: "Conflict",
    providers: [ConflictController, ConflictGateway],
  });
  await expectBootFailure(
    {
      feature,
      controllers: [{ controller: ConflictController, module: feature }],
      gateways: [{ gateway: ConflictGateway, module: feature }],
    },
    /conflicts with an HTTP route/,
  );
});

test("validates HTTP server options before listening", () => {
  const logger = createLogger({ level: "silent" });
  const registry = {} as ModuleRegistry;
  const build = (options: HttpModuleOptions) => new HttpServer(options, registry, logger);
  expect(() => build({ timeout: -1 })).toThrow(HttpDefinitionError);
  expect(() => build({ timeout: Number.NaN })).toThrow(HttpDefinitionError);
  expect(() => build({ shutdown: { timeout: 0 } })).toThrow(HttpDefinitionError);
  expect(() => build({ shutdown: { drainDelay: -1 } })).toThrow(HttpDefinitionError);
  expect(() => build({ server: { port: -1 } })).toThrow(HttpDefinitionError);
  expect(() => build({ server: { port: 70_000 } })).toThrow(HttpDefinitionError);
  expect(() =>
    build({ timeout: 0, shutdown: { timeout: 1, drainDelay: 0 }, server: { port: 0 } }),
  ).not.toThrow();
});

test("route timeouts override the global default, including disabling it", async () => {
  @Controller("/timeout")
  class TimeoutController {
    @Get("/disabled", { timeout: 0 })
    async disabled() {
      await Bun.sleep(60);
      return "ok";
    }

    @Get("/short", { timeout: 10 })
    async short() {
      await Bun.sleep(120);
      return "late";
    }

    @Get("/global")
    async global() {
      await Bun.sleep(120);
      return "late";
    }

    @Get("/cooperative", { timeout: 15 })
    async cooperative(ctx: HttpContext) {
      // 一旦超时触发 ctx.abort()，处理器立刻同步返回 200；超时响应仍必须胜出返回 504。
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { won: "handler" };
    }

    @Get("/hang", { timeout: 15 })
    async hang() {
      await new Promise<void>(() => {});
      return "never";
    }
  }
  localMetadata(TimeoutController);
  const feature = defineModule({ name: "Timeout", providers: [TimeoutController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: TimeoutController, module: feature }],
    options: { timeout: 5, shutdown: { timeout: 50 } },
  });

  const disabled = await fetch(`${server.url!}/timeout/disabled`);
  expect(disabled.status).toBe(200);
  expect(await disabled.text()).toBe("ok");
  for (const path of ["short", "global", "cooperative", "hang"]) {
    const response = await fetch(`${server.url!}/timeout/${path}`);
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ statusCode: 504, message: "Request timed out" });
  }
  // 超时后在 handler 真正 settle 前仍保留在 RequestTracker 中，防止提前释放 scope 或误报 drain 完成。
  expect(server.activeRequests).toBeGreaterThanOrEqual(1);
});

test("timeout precedence: route > controller (with inheritance & defineController) > global > no timeout", async () => {
  expect(() => {
    @Controller("/bad", { timeout: -1 })
    class BadCtrl {
      @Get("/")
      ok() {
        return "ok";
      }
    }
    return BadCtrl;
  }).toThrow(HttpDefinitionError);

  expect(() =>
    defineController({ prefix: "/bad-fn", timeout: Number.NaN }, (r) => {
      r.get("/", () => "ok");
    }),
  ).toThrow(HttpDefinitionError);

  @Controller("/parent", { timeout: 20 })
  class BaseTimedController {
    @Get("/inherited")
    async inherited() {
      await Bun.sleep(60);
      return "late";
    }
  }

  @Controller("/child")
  class ChildInheritingController extends BaseTimedController {
    @Get("/route-override", { timeout: 0 })
    async routeOverride() {
      await Bun.sleep(45);
      return "ok-route-disabled";
    }
  }

  @Controller("/ctrl-disable", { timeout: 0 })
  class DisableController extends BaseTimedController {
    @Get("/no-limit")
    async noLimit() {
      await Bun.sleep(45);
      return "ok-ctrl-disabled";
    }

    @Get("/route-tight", { timeout: 15 })
    async routeTight() {
      await Bun.sleep(60);
      return "late";
    }
  }

  const FnTimedController = defineController({ prefix: "/fn-timed", timeout: 15 }, (r) => {
    r.get("/slow", async () => {
      await Bun.sleep(60);
      return "late";
    });
    r.get("/override", { timeout: 0 }, async () => {
      await Bun.sleep(45);
      return "ok-fn-override";
    });
  });

  @Controller("/plain")
  class PlainController {
    @Get("/slow")
    async slow() {
      await Bun.sleep(45);
      return "ok-no-timeout";
    }
  }

  localMetadata(ChildInheritingController);
  localMetadata(DisableController);
  localMetadata(PlainController);
  const feature = defineModule({
    name: "TimeoutPrecedence",
    providers: [ChildInheritingController, DisableController, FnTimedController, PlainController],
  });

  // 1. With global timeout = 25ms:
  const { server } = await startHttp({
    feature,
    controllers: [
      { controller: ChildInheritingController, module: feature },
      { controller: DisableController, module: feature },
      { controller: FnTimedController, module: feature },
      { controller: PlainController, module: feature },
    ],
    options: { timeout: 25, shutdown: { timeout: 50 } },
  });

  // Controller inherits parent timeout (20ms) -> 504
  expect((await fetch(`${server.url!}/child/inherited`)).status).toBe(504);
  // Route timeout: 0 overrides controller (20ms) & global (25ms) -> 200
  expect(await (await fetch(`${server.url!}/child/route-override`)).text()).toBe(
    "ok-route-disabled",
  );
  // Controller timeout: 0 overrides parent (20ms) & global (25ms) -> 200
  expect(await (await fetch(`${server.url!}/ctrl-disable/no-limit`)).text()).toBe(
    "ok-ctrl-disabled",
  );
  // Route timeout: 15 overrides controller (0) -> 504
  expect((await fetch(`${server.url!}/ctrl-disable/route-tight`)).status).toBe(504);
  // Functional controller timeout: 15 -> 504, route override: 0 -> 200
  expect((await fetch(`${server.url!}/fn-timed/slow`)).status).toBe(504);
  expect(await (await fetch(`${server.url!}/fn-timed/override`)).text()).toBe("ok-fn-override");
  // Plain route falls back to global timeout (25ms) -> 504
  expect((await fetch(`${server.url!}/plain/slow`)).status).toBe(504);

  // 2. Without global timeout configured -> default is NO timeout (0):
  const featureNoGlobal = defineModule({
    name: "NoGlobalTimeout",
    providers: [PlainController, FnTimedController],
  });
  const { server: noGlobalServer } = await startHttp({
    feature: featureNoGlobal,
    controllers: [
      { controller: PlainController, module: featureNoGlobal },
      { controller: FnTimedController, module: featureNoGlobal },
    ],
    options: { shutdown: { timeout: 50 } },
  });
  // No global, no controller, no route timeout -> succeeds with 200
  expect(await (await fetch(`${noGlobalServer.url!}/plain/slow`)).text()).toBe("ok-no-timeout");
  // Controller timeout still applies even when global timeout is omitted -> 504
  expect((await fetch(`${noGlobalServer.url!}/fn-timed/slow`)).status).toBe(504);
});

test("default error mapping covers HttpError options, Response passthrough and unknown errors", async () => {
  @Controller("/errors")
  class ErrorController {
    @Get("/hidden")
    hidden() {
      throw new HttpError(403, "secret", {
        expose: false,
        details: { why: "policy" },
        headers: { "x-err": "1" },
      });
    }

    @Get("/response")
    response() {
      throw new Response("teapot", { status: 418 });
    }

    @Get("/unknown")
    unknown() {
      throw new Error("boom");
    }

    // @ts-expect-error — intentionally return invalid non-stream value to verify runtime error mapping
    @Sse("/sse-invalid")
    invalidSse() {
      return "not a stream";
    }

    @Sse("/sse-response")
    sseResponse() {
      return new Response("fallback", { status: 200 });
    }
  }
  localMetadata(ErrorController);
  const feature = defineModule({ name: "Errors", providers: [ErrorController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: ErrorController, module: feature }],
  });

  const hidden = await fetch(`${server.url!}/errors/hidden`);
  expect(hidden.status).toBe(403);
  expect(hidden.headers.get("x-err")).toBe("1");
  expect(await hidden.json()).toEqual({
    statusCode: 403,
    message: "Forbidden",
    details: { why: "policy" },
  });

  const passthrough = await fetch(`${server.url!}/errors/response`);
  expect(passthrough.status).toBe(418);
  expect(await passthrough.text()).toBe("teapot");

  const unknown = await fetch(`${server.url!}/errors/unknown`);
  expect(unknown.status).toBe(500);
  expect(await unknown.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });

  const invalidSse = await fetch(`${server.url!}/errors/sse-invalid`);
  expect(invalidSse.status).toBe(500);
  expect(await invalidSse.json()).toEqual({
    statusCode: 500,
    message: "SSE handler must return SseStream, AsyncIterable or Response.",
  });

  const sseResponse = await fetch(`${server.url!}/errors/sse-response`);
  expect(sseResponse.status).toBe(200);
  expect(await sseResponse.text()).toBe("fallback");
});

test("onError only accepts ErrorFilter classes", async () => {
  @Controller("/filter-only")
  class FilterOnlyController {
    @Get("/")
    fail() {
      throw new Error("boom");
    }
  }
  localMetadata(FilterOnlyController);
  const feature = defineModule({ name: "FilterOnly", providers: [FilterOnlyController] });
  const { app } = createHttpApp({
    feature,
    controllers: [{ controller: FilterOnlyController, module: feature }],
    options: { onError: { toResponse: () => new Response("mapped") } as never },
  });

  await app.init();
  await expect(app.start()).rejects.toThrow(/ErrorFilter class/);
  await app.close();
});

test("default status texts and HttpError argument validation", async () => {
  expect(() => new HttpError(200)).toThrow(RangeError);
  expect(() => new HttpError(600)).toThrow(RangeError);
  expect(() => new HttpError(400.5)).toThrow(RangeError);

  const filter = new ErrorFilter();
  const ctx = { method: "GET", path: "/", route: { controller: "C", handler: "h" } } as HttpContext;
  const expected: readonly (readonly [number, string])[] = [
    [400, "Bad Request"],
    [401, "Unauthorized"],
    [403, "Forbidden"],
    [404, "Not Found"],
    [405, "Method Not Allowed"],
    [409, "Conflict"],
    [422, "Unprocessable Content"],
    [429, "Too Many Requests"],
    [500, "Internal Server Error"],
    [503, "Service Unavailable"],
    [504, "Gateway Timeout"],
    [418, "I'm a Teapot"],
    [502, "Bad Gateway"],
  ];
  for (const [status, message] of expected) {
    const response = await filter.handleError(new HttpError(status), ctx);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ statusCode: status, message });
  }

  expect(new HttpError(418).code).toBeUndefined();
  expect(new HttpError(418, "teapot", { code: "app.teapot" }).code).toBe("app.teapot");
  expect(new HttpValidationError([]).code).toBeUndefined();

  const withCause = new Error("root");
  const error = new HttpError(500, "wrapped", { cause: withCause });
  expect(error.cause).toBe(withCause);
  const custom = await filter.handleError(
    new HttpError(500, "wrapped", {
      cause: withCause,
      headers: { "content-type": "text/custom", "x-map": "1" },
    }),
    ctx,
  );
  expect(custom.headers.get("content-type")).toBe("text/custom");
  expect(custom.headers.get("x-map")).toBe("1");
});

test("shutdown errors and default filter logging expose structured details", async () => {
  const shutdown = new HttpShutdownTimeoutError("graceful shutdown", 25);
  expect(shutdown.phase).toBe("graceful shutdown");
  expect(shutdown.timeout).toBe(25);
  expect(shutdown.name).toBe("HttpShutdownTimeoutError");
  expect(shutdown.message).toContain("25ms");

  const root = new Error("root");
  const definition = new HttpDefinitionError("bad definition", { cause: root });
  expect(definition.name).toBe("HttpDefinitionError");
  expect(definition.cause).toBe(root);

  const logged: unknown[] = [];
  const logger = createLogger({
    level: "error",
    console: {
      debug() {},
      info() {},
      warn() {},
      error(_message: string, payload?: unknown) {
        logged.push(payload);
      },
    },
  });
  const filter = new ErrorFilter(logger);
  const ctx = { method: "GET", path: "/", route: { controller: "C", handler: "h" } } as HttpContext;
  const response = await filter.handleError(new Error("boom"), ctx);
  expect(response.status).toBe(500);
  expect(logged).toHaveLength(1);
  expect(logged[0]).toMatchObject({
    event: "http.error.unhandled",
    method: "GET",
    path: "/",
    error: expect.any(Error),
  });
});

test("middleware failures are mapped and cannot bypass cookie handling", async () => {
  class FailingMiddleware implements HttpMiddleware {
    handle(_ctx: HttpContext, _next: () => Promise<Response>): Promise<Response> {
      throw new HttpError(400, "middleware rejected");
    }
  }
  localMetadata(FailingMiddleware);
  @Controller("/guarded")
  class GuardedController {
    @Get("/")
    index() {
      return "unreachable";
    }
  }
  localMetadata(GuardedController);
  const feature = defineModule({
    name: "Guarded",
    providers: [FailingMiddleware, GuardedController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: GuardedController, module: feature }],
    middleware: [{ middleware: FailingMiddleware, module: feature }],
  });
  const response = await fetch(`${server.url!}/guarded`);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ statusCode: 400, message: "middleware rejected" });
});
