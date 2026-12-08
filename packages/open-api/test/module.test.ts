import { afterEach, expect, test } from "bun:test";
import {
  createApp,
  createLogger,
  defineModule,
  DEPENDENCIES_METADATA,
  type Application,
} from "@sunx/core";
import {
  Controller,
  Get,
  HttpModule,
  HttpServer,
  Post,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type StandardSchemaV1,
} from "@sunx/http";
import {
  isOpenApiDocsRoute,
  OpenApiExplorer,
  OpenApiModule,
  type DocsRenderer,
  type OpenApiControllerEntry,
  type OpenApiDocument,
  type PageOptions,
} from "../index.ts";

const apps: Application[] = [];

/** 测试回调中声明的类不会被 Transform 处理；无构造参数时写入空依赖元数据。 */
const localMetadata = (type: Function): void => {
  if (Object.hasOwn(type, DEPENDENCIES_METADATA)) return;
  Object.defineProperty(type, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [] }),
  });
};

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

class FakeRenderer implements DocsRenderer {
  calls = 0;

  async page(_document: OpenApiDocument, options: PageOptions): Promise<string> {
    this.calls += 1;
    return `<!doctype html><title>docs</title><p>${options.mountedAt}|${options.jsonHref}|${options.warnings.length}</p>`;
  }

  async asset(name: string): Promise<Response> {
    return name === "asset.txt"
      ? new Response(`asset:${name}`, { headers: { "content-type": "text/plain" } })
      : new Response("Not found", { status: 404 });
  }
}

class DocsAwareMiddleware implements HttpMiddleware {
  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    const response = await next();
    if (!isOpenApiDocsRoute(ctx.route)) return response;
    const headers = new Headers(response.headers);
    headers.set("x-docs-route", "1");
    return new Response(response.body, { status: response.status, headers });
  }
}

@Controller("/users")
class UsersController {
  @Get("/:id")
  find(ctx: HttpContext<{ id: string }>) {
    return { id: ctx.params.id };
  }

  @Get("/")
  list() {
    return [];
  }
}

localMetadata(UsersController);
localMetadata(DocsAwareMiddleware);

const feature = defineModule({ name: "Users", providers: [UsersController, DocsAwareMiddleware] });
const controllers = [
  { controller: UsersController, module: feature },
] as const satisfies readonly OpenApiControllerEntry[];

const start = async (
  options: Omit<
    Parameters<typeof OpenApiModule.forRoot>[0],
    "title" | "version" | "controllers"
  > = {},
) => {
  const openApi = OpenApiModule.forRoot({
    title: "Payments",
    version: "1.4.0",
    controllers,
    ...options,
  });
  const http = HttpModule.forRoot({
    controllers: [...controllers, ...openApi.controllers],
    middleware: [{ middleware: DocsAwareMiddleware, module: feature }],
    server: { port: 0 },
  });
  const app = createApp({
    name: "Root",
    imports: [feature, http, openApi.module],
  });
  apps.push(app);
  await app.init();
  await app.start();
  const server = app.get(HttpServer);
  if (server.url === undefined) throw new Error("HTTP server did not start");
  return { app, server, openApi, base: server.url };
};

test("serves the JSON document with ETag/304 and excludes its own routes", async () => {
  const renderer = new FakeRenderer();
  const { app, base } = await start({ renderer });

  const response = await fetch(new URL("/openapi.json", base));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
  const etag = response.headers.get("etag");
  expect(etag).toMatch(/^"sha256-/);
  expect(response.headers.get("x-docs-route")).toBe("1");

  const document = (await response.json()) as OpenApiDocument;
  expect(Object.keys(document.paths)).toEqual(["/users", "/users/{id}"]);
  expect(JSON.stringify(document)).not.toContain("/openapi.json");
  expect(JSON.stringify(document)).not.toContain("/docs");

  const cached = await fetch(new URL("/openapi.json", base), {
    headers: { "if-none-match": etag as string },
  });
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");

  const mismatch = await fetch(new URL("/openapi.json", base), {
    headers: { "if-none-match": '"sha256-other"' },
  });
  expect(mismatch.status).toBe(200);

  const wildcard = await fetch(new URL("/openapi.json", base), {
    headers: { "if-none-match": "*" },
  });
  expect(wildcard.status).toBe(304);

  const explorer = app.get(OpenApiExplorer);
  expect(explorer.document).toEqual(document);
  expect(explorer.warnings).toEqual([]);
});

test("serves and caches the page and its assets", async () => {
  const renderer = new FakeRenderer();
  const { base } = await start({ renderer });

  const page = await fetch(new URL("/docs", base));
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const html = await page.text();
  expect(html).toContain("/docs|/openapi.json|0");

  await fetch(new URL("/docs", base));
  expect(renderer.calls).toBe(1);

  const asset = await fetch(new URL("/docs/asset.txt", base));
  expect(asset.status).toBe(200);
  expect(await asset.text()).toBe("asset:asset.txt");

  expect((await fetch(new URL("/docs/missing.txt", base))).status).toBe(404);
  expect((await fetch(new URL("/docs/", base))).status).toBe(404);
});

test("returns an HTML error page when the renderer throws", async () => {
  class BrokenRenderer implements DocsRenderer {
    async page(): Promise<string> {
      throw new Error("renderer exploded </script>");
    }

    async asset(): Promise<Response> {
      throw new Error("asset exploded");
    }
  }

  const { base } = await start({ renderer: new BrokenRenderer() });

  const page = await fetch(new URL("/docs", base));
  expect(page.status).toBe(500);
  const html = await page.text();
  expect(html).toContain("renderer exploded");
  expect(html).toContain("&lt;/script&gt;");
  expect(html).toContain("/openapi.json");

  expect((await fetch(new URL("/openapi.json", base))).status).toBe(200);
  expect((await fetch(new URL("/docs/asset.txt", base))).status).toBe(404);
});

test("only registers the JSON route without a renderer", async () => {
  const { app, base } = await start();

  expect((await fetch(new URL("/openapi.json", base))).status).toBe(200);
  expect((await fetch(new URL("/docs", base))).status).toBe(404);

  const explorer = app.get(OpenApiExplorer);
  expect(() => explorer.page()).toThrow(/No renderer is configured/);
  expect((await explorer.asset("asset.txt")).status).toBe(404);
});

test("authorize gates the document, page and assets", async () => {
  const { base } = await start({
    renderer: new FakeRenderer(),
    authorize: (request) =>
      request.headers.get("x-docs") === "1"
        ? true
        : request.headers.get("accept")?.includes("text/html") === true
          ? new Response(null, { status: 302, headers: { location: "/sign-in" } })
          : false,
  });

  const denied = await fetch(new URL("/openapi.json", base));
  expect(denied.status).toBe(404);

  const allowed = await fetch(new URL("/openapi.json", base), {
    headers: { "x-docs": "1" },
  });
  expect(allowed.status).toBe(200);

  const redirect = await fetch(new URL("/docs", base), {
    headers: { accept: "text/html" },
    redirect: "manual",
  });
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe("/sign-in");

  const asset = await fetch(new URL("/docs/asset.txt", base), {
    headers: { accept: "text/css" },
  });
  expect(asset.status).toBe(404);
});

test("reports generation warnings through the Core logger at bootstrap", async () => {
  const opaque: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "opaque",
      validate: (value) => ({ value }),
    },
  };

  @Controller("/opaque")
  class OpaqueController {
    @Post("/", { body: opaque })
    create() {
      return null;
    }
  }
  localMetadata(OpaqueController);

  const opaqueFeature = defineModule({ name: "Opaque", providers: [OpaqueController] });
  const opaqueControllers = [
    { controller: OpaqueController, module: opaqueFeature },
  ] as const satisfies readonly OpenApiControllerEntry[];

  const openApi = OpenApiModule.forRoot({
    title: "API",
    version: "1",
    controllers: opaqueControllers,
  });
  const http = HttpModule.forRoot({
    controllers: [...opaqueControllers, ...openApi.controllers],
    server: { port: 0 },
  });
  const warnings: unknown[][] = [];
  const noop = (): void => {};
  const app = createApp(
    { name: "Root", imports: [opaqueFeature, http, openApi.module] },
    {
      logger: createLogger({
        level: "warn",
        console: {
          debug: noop,
          info: noop,
          warn: (...args: unknown[]) => {
            warnings.push(args);
          },
          error: noop,
        },
      }),
    },
  );
  apps.push(app);
  await app.init();
  await app.start();

  expect(app.get(OpenApiExplorer).warnings.length).toBeGreaterThan(0);
  expect(warnings.some(([message]) => String(message).startsWith("OpenAPI:"))).toBe(true);
});

test("validates mount and document options", () => {
  const base = { title: "API", version: "1", controllers: [] } as const;

  expect(() => OpenApiModule.forRoot(null as never)).toThrow(/requires an options object/);
  expect(() => OpenApiModule.forRoot({ ...base, path: "docs" })).toThrow(/must start with/);
  expect(() => OpenApiModule.forRoot({ ...base, path: "/docs*" })).toThrow(/cannot contain/);
  expect(() => OpenApiModule.forRoot({ ...base, path: "/" })).toThrow(/application root/);
  expect(() => OpenApiModule.forRoot({ ...base, jsonPath: "/" })).toThrow(/application root/);
  expect(() => OpenApiModule.forRoot({ ...base, path: "/same", jsonPath: "/same" })).toThrow(
    /must be different/,
  );
  expect(() => OpenApiModule.forRoot({ ...base, renderer: { page: () => "" } as never })).toThrow(
    /must implement page\(\) and asset\(\)/,
  );
  expect(() => OpenApiModule.forRoot({ ...base, authorize: true as never })).toThrow(
    /authorize must be a function/,
  );
  expect(() => OpenApiModule.forRoot({ ...base, description: 1 as never })).toThrow(
    /description must be a string/,
  );
  expect(() => OpenApiModule.forRoot({ ...base, servers: [{} as never] })).toThrow(
    /servers\[0\]\.url/,
  );
  expect(() => OpenApiModule.forRoot({ ...base, controllers: "x" as never })).toThrow(
    /controllers must be an array/,
  );
  expect(() => OpenApiModule.forRoot({ ...base, version: "" })).toThrow(
    /version must be a non-empty string/,
  );
});

test("rejects docs route collisions and invalid mount configuration", () => {
  @Controller("/docs/nested")
  class DocsConflictController {
    @Get("/")
    index() {
      return null;
    }
  }
  const conflictFeature = defineModule({
    name: "Conflict",
    providers: [DocsConflictController],
  });

  expect(() =>
    OpenApiModule.forRoot({
      title: "API",
      version: "1",
      renderer: new FakeRenderer(),
      controllers: [{ controller: DocsConflictController, module: conflictFeature }],
    }),
  ).toThrow(/conflicts with the OpenAPI page\/assets path/);

  @Controller("")
  class JsonConflictController {
    @Get("/openapi.json")
    index() {
      return null;
    }
  }
  const jsonFeature = defineModule({ name: "JsonConflict", providers: [JsonConflictController] });

  expect(() =>
    OpenApiModule.forRoot({
      title: "API",
      version: "1",
      controllers: [{ controller: JsonConflictController, module: jsonFeature }],
    }),
  ).toThrow(/conflicts with the OpenAPI document path/);

  expect(() =>
    OpenApiModule.forRoot({
      title: "",
      version: "1",
      controllers: [],
    }),
  ).toThrow(/title must be a non-empty string/);

  expect(() =>
    OpenApiModule.forRoot({
      title: "API",
      version: "1",
      controllers: [],
      path: "/docs",
      jsonPath: "/docs/openapi.json",
      renderer: new FakeRenderer(),
    }),
  ).toThrow(/cannot live under the docs page path/);
});
