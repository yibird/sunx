import { afterEach, expect, test } from "bun:test";
import { createApp, createToken, defineModule } from "@sunxjs/core";
import { Controller, Get, HttpModule, HttpServer } from "../index.ts";
import { apps, closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

test("HttpModuleOptions.imports supplies controller modules without root imports", async () => {
  @Controller("/imported")
  class ImportedController {
    @Get("/")
    read() {
      return "ok";
    }
  }
  localMetadata(ImportedController);
  const feature = defineModule({ name: "Imported", providers: [ImportedController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: ImportedController, module: feature }],
    options: { imports: [feature] },
    rootImports: [],
  });
  expect(await (await fetch(`${server.url!}/imported`)).text()).toBe("ok");
});

test("HttpModule discovers decorated controllers across the whole app by default", async () => {
  @Controller("/auto")
  class AutoController {
    @Get("/")
    read() {
      return "auto";
    }
  }
  localMetadata(AutoController);
  const feature = defineModule({ name: "Auto", providers: [AutoController] });
  const http = HttpModule.forRoot({ server: { port: 0 } });
  const app = createApp({ name: "Root", imports: [feature, http] });
  apps.push(app);
  await app.init();
  await app.start();
  const server = app.get(HttpServer);
  expect(await (await fetch(`${server.url!}/auto`)).text()).toBe("auto");
  await app.close();
});

test("HttpModule.forRoot exposes a dynamic module and the default settings listen on port 0", async () => {
  const definition = HttpModule.forRoot();
  expect(definition.module.name).toBe("HttpModule");
  expect(definition.exports).toEqual([HttpServer]);
  expect(new HttpModule()).toBeInstanceOf(HttpModule);

  const http = HttpModule.forRoot({
    server: {
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 10,
      maxRequestBodySize: 1_024,
      development: false,
    },
  });
  const app = createApp({ name: "Root", imports: [http] });
  apps.push(app);
  await app.init();
  await app.start();
  const server = app.get(HttpServer);
  expect(server.state).toBe("listening");
  expect(server.draining).toBe(false);
  expect(server.port).toBeGreaterThan(0);
  expect(server.url).toBe(`http://127.0.0.1:${server.port}/`);
  expect(server.routes).toEqual([]);
  expect(server.gatewayPaths).toEqual([]);
  expect(server.activeRequests).toBe(0);
  const response = await fetch(`${server.url!}missing`);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ statusCode: 404, message: "Not Found" });

  await app.stop();
  expect(server.state).toBe("stopped");
  expect(server.url).toBeUndefined();
  expect(server.port).toBeUndefined();
  await app.close();
});

test("HttpModule.forRootAsync reads options from container providers", async () => {
  @Controller("/async")
  class AsyncController {
    @Get("/")
    read() {
      return { async: true };
    }
  }
  localMetadata(AsyncController);
  const feature = defineModule({ name: "Async", providers: [AsyncController] });
  const CONFIG = createToken<{ port: number }>("test:http-config");
  const configModule = defineModule({
    name: "HttpConfig",
    providers: [{ provide: CONFIG, useValue: { port: 0 } }],
    exports: [CONFIG],
  });
  const http = HttpModule.forRootAsync({
    imports: [configModule],
    inject: [CONFIG],
    useFactory: async (config: { port: number }) => ({
      controllers: [AsyncController],
      server: { port: config.port },
    }),
  });
  const app = createApp({ name: "Root", imports: [feature, http] });
  apps.push(app);

  await app.init();
  await app.start();
  const server = app.get(HttpServer);
  expect(await (await fetch(`${server.url!}async`)).json()).toEqual({ async: true });
});

test("tracks active requests while handlers are in flight", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  @Controller("/active")
  class ActiveController {
    @Get("/")
    async slow() {
      entered.resolve();
      await release.promise;
      return "ok";
    }
  }
  localMetadata(ActiveController);
  const feature = defineModule({ name: "Active", providers: [ActiveController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: ActiveController, module: feature }],
  });
  const pending = fetch(`${server.url!}/active`);
  await entered.promise;
  for (let attempt = 0; attempt < 50 && server.activeRequests !== 1; attempt++) await Bun.sleep(5);
  expect(server.activeRequests).toBe(1);
  release.resolve();
  expect(await (await pending).text()).toBe("ok");
  for (let attempt = 0; attempt < 50 && server.activeRequests !== 0; attempt++) await Bun.sleep(5);
  expect(server.activeRequests).toBe(0);
});
