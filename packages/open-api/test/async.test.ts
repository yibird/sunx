import { afterEach, expect, test } from "bun:test";
import {
  createApp,
  createToken,
  createLogger,
  defineModule,
  DEPENDENCIES_METADATA,
  type Application,
} from "@sunx/core";
import { Controller, Get, HttpModule, HttpServer } from "@sunx/http";
import {
  OpenApiExplorer,
  OpenApiModule,
  type DocsRenderer,
  type OpenApiControllerEntry,
  type OpenApiDocument,
  type PageOptions,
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

const localMetadata = (type: Function): void => {
  if (Object.hasOwn(type, DEPENDENCIES_METADATA)) return;
  Object.defineProperty(type, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [] }),
  });
};

class FakeRenderer implements DocsRenderer {
  async page(_document: OpenApiDocument, options: PageOptions): Promise<string> {
    return `<!doctype html><p>${options.mountedAt}|${options.jsonHref}</p>`;
  }

  async asset(): Promise<Response> {
    return new Response("Not found", { status: 404 });
  }
}

@Controller("/async")
class AsyncController {
  @Get("/")
  list() {
    return [];
  }
}
localMetadata(AsyncController);

const feature = defineModule({ name: "Async", providers: [AsyncController] });
const controllers = [
  { controller: AsyncController, module: feature },
] as const satisfies readonly OpenApiControllerEntry[];

interface AsyncConfig {
  readonly title: string;
  readonly version: string;
  readonly docsToken: string;
}

const CONFIG = createToken<AsyncConfig>("test:async-config");
const configModule = defineModule({
  name: "AsyncConfig",
  providers: [
    { provide: CONFIG, useValue: { title: "Async API", version: "2.0.0", docsToken: "secret" } },
  ],
  exports: [CONFIG],
});

const start = async (
  setup: ReturnType<typeof OpenApiModule.forRoot | typeof OpenApiModule.forRootAsync>,
) => {
  const http = HttpModule.forRoot({
    controllers: [...controllers, ...setup.controllers],
    server: { port: 0 },
  });
  const app = createApp(
    { name: "Root", imports: [feature, http, setup.module] },
    { logger: createLogger({ level: "silent" }) },
  );
  apps.push(app);
  await app.init();
  await app.start();
  const server = app.get(HttpServer);
  if (server.url === undefined) throw new Error("HTTP server did not start");
  return { app, server, base: server.url };
};

test("forRootAsync reads info, authorize and contributors from injected config", async () => {
  const openApi = OpenApiModule.forRootAsync({
    controllers,
    path: "/reference",
    jsonPath: "/spec.json",
    renderer: new FakeRenderer(),
    imports: [configModule],
    inject: [CONFIG],
    useFactory: async (config: AsyncConfig) => ({
      title: config.title,
      version: config.version,
      specVersion: "3.2.0",
      authorize: (request) => request.headers.get("x-docs") === config.docsToken,
      contribute: [
        async () => ({
          paths: {
            "/external": {
              get: { operationId: "external", responses: { "200": { description: "OK" } } },
            },
          },
          tags: [{ name: "External" }],
        }),
      ],
    }),
  });

  const { app, base } = await start(openApi);

  expect((await fetch(new URL("/spec.json", base))).status).toBe(404);
  const response = await fetch(new URL("/spec.json", base), {
    headers: { "x-docs": "secret" },
  });
  expect(response.status).toBe(200);
  const document = (await response.json()) as OpenApiDocument;
  expect(document.openapi).toBe("3.2.0");
  expect(document.info).toMatchObject({ title: "Async API", version: "2.0.0" });
  expect(document.paths["/external"]).toBeDefined();
  expect(document.paths["/async"]).toBeDefined();

  const page = await fetch(new URL("/reference", base), { headers: { "x-docs": "secret" } });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("/reference|/spec.json");

  expect(app.get(OpenApiExplorer).document.info.title).toBe("Async API");
});

test("forRootAsync supports a synchronous factory result", async () => {
  const openApi = OpenApiModule.forRootAsync({
    controllers,
    imports: [configModule],
    inject: [CONFIG],
    useFactory: (config: AsyncConfig) => ({
      title: config.title,
      version: config.version,
      authorize: (request) => request.headers.get("x-docs") === config.docsToken,
    }),
  });
  const { base } = await start(openApi);

  expect((await fetch(new URL("/openapi.json", base))).status).toBe(404);
  const allowed = await fetch(new URL("/openapi.json", base), {
    headers: { "x-docs": "secret" },
  });
  expect(((await allowed.json()) as OpenApiDocument).info.title).toBe("Async API");
});

test("forRoot supports asynchronous contributors through an async explorer", async () => {
  const openApi = OpenApiModule.forRoot({
    title: "API",
    version: "1",
    controllers,
    contribute: [
      async () => ({
        paths: {
          "/async-contribution": {
            get: { operationId: "asyncContribution", responses: { "200": { description: "OK" } } },
          },
        },
      }),
    ],
  });
  const { base } = await start(openApi);

  const document = (await (await fetch(new URL("/openapi.json", base))).json()) as OpenApiDocument;
  expect(document.paths["/async-contribution"]).toBeDefined();
});

test("forRootAsync validates static paths, routes and factory wiring", () => {
  @Controller("/reference/conflict")
  class ConflictController {
    @Get("/")
    index() {
      return null;
    }
  }
  const conflictFeature = defineModule({ name: "Conflict", providers: [ConflictController] });

  expect(() =>
    OpenApiModule.forRootAsync({
      controllers: [{ controller: ConflictController, module: conflictFeature }],
      path: "/reference",
      renderer: new FakeRenderer(),
      useFactory: () => ({ title: "API", version: "1" }),
    }),
  ).toThrow(/conflicts with the OpenAPI page\/assets path/);

  expect(() =>
    OpenApiModule.forRootAsync({
      controllers,
      useFactory: ((a: string, b: string) => ({ title: a, version: b })) as never,
    }),
  ).toThrow(/useFactory expects 2 argument\(s\) but inject has 0/);

  expect(() =>
    OpenApiModule.forRootAsync({
      controllers,
      path: "/docs",
      jsonPath: "/docs/openapi.json",
      renderer: new FakeRenderer(),
      useFactory: () => ({ title: "API", version: "1" }),
    }),
  ).toThrow(/cannot live under the docs page path/);
});

test("forRootAsync rejects invalid info from the factory at init", async () => {
  const openApi = OpenApiModule.forRootAsync({
    controllers,
    useFactory: () => ({ title: "", version: "1" }),
  });
  const http = HttpModule.forRoot({
    controllers: [...controllers, ...openApi.controllers],
    server: { port: 0 },
  });
  const app = createApp({ name: "Root", imports: [feature, http, openApi.module] });
  apps.push(app);
  await expect(app.init()).rejects.toThrow(/title must be a non-empty string/);
});
