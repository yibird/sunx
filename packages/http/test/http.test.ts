import { afterEach, describe, expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  DEPENDENCIES_METADATA,
  type Application,
  type ModuleDefinition,
  type ProviderLike,
} from "@sunxjs/core";
import {
  Controller,
  createMetadataKey,
  createStateKey,
  Get,
  HttpError,
  HttpModule,
  HttpServer,
  type HttpContext,
  type HttpMiddleware,
  type RouteContext,
  type HttpModuleOptions,
} from "../index.ts";

const apps: Application[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

const KEY = createMetadataKey<string>("test:key");

function localMetadata(type: Function, dependencies: readonly unknown[] = []): void {
  if (Object.hasOwn(type, DEPENDENCIES_METADATA)) return;
  Object.defineProperty(type, DEPENDENCIES_METADATA, {
    value: () => ({
      version: 1,
      dependencies: dependencies.map((token, index) => ({ kind: "token", index, token })),
    }),
  });
}

class GreetingService {
  greeting(name: string): string {
    return `hello ${name}`;
  }
}
localMetadata(GreetingService);

@Controller("/users")
class UsersController {
  constructor(private readonly greetings: GreetingService) {}

  @Get("/:id")
  find(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, message: this.greetings.greeting(ctx.params.id) };
  }

  @Get("/")
  list() {
    return [{ id: "1" }, { id: "2" }];
  }
}
localMetadata(UsersController, [GreetingService]);

function setup(
  controller: object,
  providers: readonly ProviderLike[],
  options: HttpModuleOptions = {},
) {
  const feature: ModuleDefinition = {
    name: "Feature",
    providers: [...providers, controller as never],
  };
  const http = HttpModule.forRoot({
    ...options,
    controllers: [{ controller: controller as never, module: feature }],
    server: { port: 0, ...options.server },
  });
  const app = createApp({ name: "Root", imports: [feature, http] });
  apps.push(app);
  return { app, feature };
}

async function started(
  controller: object,
  providers: readonly ProviderLike[],
  options: HttpModuleOptions = {},
) {
  const setupResult = setup(controller, providers, options);
  await setupResult.app.init();
  await setupResult.app.start();
  return { ...setupResult, server: setupResult.app.get(HttpServer) };
}

describe("@sunxjs/http v1", () => {
  test("routes controller methods with constructor DI and returns JSON", async () => {
    const { server } = await started(UsersController, [GreetingService]);
    const response = await fetch(`${server.url!}/users/42`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "42", message: "hello 42" });
    expect(server.routes).toEqual([
      expect.objectContaining({
        method: "GET",
        path: "/users/:id",
        controller: "UsersController",
        handler: "find",
        module: "Feature",
      }),
      expect.objectContaining({
        method: "GET",
        path: "/users",
        controller: "UsersController",
        handler: "list",
      }),
    ]);
  });

  test("supports middleware ordering, metadata, cookies and errors", async () => {
    class Middleware implements HttpMiddleware {
      handle(ctx: HttpContext, next: () => Promise<Response>): Promise<Response> {
        return next().then((response) => {
          const headers = new Headers(response.headers);
          headers.set(
            "x-middleware",
            `${ctx.route.metadata.get(KEY) ?? "none"}:${ctx.cookies.get("incoming") ?? "none"}`,
          );
          return new Response(response.body, { status: response.status, headers });
        });
      }
    }

    localMetadata(Middleware);

    @Controller("/demo")
    class DemoController {
      constructor(readonly middleware: Middleware) {}

      @Get("/")
      async index(ctx: HttpContext) {
        ctx.cookies.set("outgoing", "yes", { httpOnly: true });
        return { metadata: ctx.route.metadata.get(KEY) };
      }

      @Get("/missing")
      missing() {
        throw new HttpError(404, "missing demo");
      }
    }

    localMetadata(DemoController, [Middleware]);
    const feature = defineModule({
      name: "Demo",
      providers: [Middleware, DemoController],
    });
    const http = HttpModule.forRoot({
      middleware: [{ middleware: Middleware, module: feature }],
      controllers: [{ controller: DemoController, module: feature }],
      server: { port: 0 },
    });
    const app = createApp({ name: "Root", imports: [feature, http] });
    apps.push(app);
    await app.init();
    await app.start();
    const server = app.get(HttpServer);
    const response = await fetch(`${server.url!}/demo`, { headers: { cookie: "incoming=1" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware")).toBe("none:1");
    expect(response.headers.getSetCookie()).toContainEqual(expect.stringContaining("outgoing=yes"));
    const missing = await fetch(`${server.url!}/demo/missing`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ statusCode: 404, message: "missing demo" });
  });

  test("module-bound request scopes isolate private scoped services", async () => {
    @Controller("/scope")
    class ScopeController {
      @Get("/")
      async read(ctx: HttpContext) {
        const first = await ctx.scope.resolve(REQUEST_VALUE);
        const second = await ctx.scope.resolve(REQUEST_VALUE);
        return { first, second, same: first === second };
      }
    }

    localMetadata(ScopeController);
    let calls = 0;
    const REQUEST_VALUE = createToken<object>("request-value");
    const feature = defineModule({
      name: "ScopeFeature",
      providers: [
        { provide: REQUEST_VALUE, scope: "scoped", useFactory: () => ({ id: ++calls }) },
        ScopeController,
      ],
    });
    const http = HttpModule.forRoot({
      controllers: [{ controller: ScopeController, module: feature }],
      server: { port: 0 },
    });
    const app = createApp({ name: "Root", imports: [feature, http] });
    apps.push(app);
    await app.init();
    await app.start();
    const server = app.get(HttpServer);
    const one = await (await fetch(`${server.url!}/scope`)).json();
    const two = await (await fetch(`${server.url!}/scope`)).json();
    expect(one).toEqual({ first: { id: 1 }, second: { id: 1 }, same: true });
    expect(two).toEqual({ first: { id: 2 }, second: { id: 2 }, same: true });
  });

  test("enforces the global request timeout and exposes 504", async () => {
    @Controller("/slow")
    class SlowController {
      @Get("/")
      async slow(_ctx: HttpContext) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        return { done: true };
      }
    }
    localMetadata(SlowController);
    const { server } = await started(SlowController, [], { timeout: 15, server: { port: 0 } });
    const response = await fetch(`${server.url!}/slow`, { signal: AbortSignal.timeout(2_000) });
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ statusCode: 504, message: "Request timed out" });
  });

  test("returns 404 for unmatched routes", async () => {
    const { server } = await started(UsersController, [GreetingService]);
    const response = await fetch(`${server.url!}/not-found`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ statusCode: 404, message: "Not Found" });
  });

  test("supports ctx.has/delete and fluent CookieJar chaining", async () => {
    const TRACE_KEY = createStateKey<string>("test:trace");
    @Controller("/ergonomics")
    class ErgonomicsController {
      @Get("/")
      handle(ctx: HttpContext) {
        const before = ctx.has(TRACE_KEY);
        ctx.set(TRACE_KEY, "trace-1");
        const during = ctx.has(TRACE_KEY);
        const value = ctx.get(TRACE_KEY);
        const deleted = ctx.delete(TRACE_KEY);
        const after = ctx.has(TRACE_KEY);
        ctx.cookies.set("a", "1", { path: "/" }).set("b", "2", { httpOnly: true }).delete("old");
        return { before, during, value, deleted, after };
      }
    }
    localMetadata(ErgonomicsController);
    const { server } = await started(ErgonomicsController, []);
    const response = await server.fetch("/ergonomics");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      before: false,
      during: true,
      value: "trace-1",
      deleted: true,
      after: false,
    });
    const setCookies = response.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith("a=1"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("b=2"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("old="))).toBe(true);
  });
});
