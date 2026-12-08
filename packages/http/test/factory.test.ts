import { afterEach, expect, test } from "bun:test";
import { ApplicationStateError, defineModule } from "@sunx/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpApp,
} from "../index.ts";
import { localMetadata } from "./support.ts";

const apps: HttpApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

@Controller("/factory")
class FactoryController {
  @Get("/")
  read() {
    return "factory";
  }
}
localMetadata(FactoryController);

function root() {
  const feature = defineModule({ name: "Factory", providers: [FactoryController] });
  const http = HttpModule.forRoot({ server: { port: 0 } });
  return defineModule({ name: "Root", imports: [feature, http] });
}

test("HttpFactory.create initializes without listening; listen returns the server", async () => {
  const app = await HttpFactory.create(root());
  apps.push(app);
  expect(app.state).toBe("initialized");
  expect(app.server.state).toBe("idle");

  const server = await app.listen();
  const url = server.url!;
  expect(server).toBe(app.server);
  expect(server.app).toBe(app);
  expect(typeof server.close).toBe("function");
  expect(app.state).toBe("running");
  expect(server.state).toBe("listening");
  expect(url).toContain("http://");
  expect(new URL("/factory", url).href).toBe(`${url.replace(/\/$/, "")}/factory`);

  expect(await (await fetch(new URL("/factory", url))).text()).toBe("factory");
  expect(await app.listen()).toBe(server);

  await server.close();
  expect(app.state).toBe("stopped");
  expect(server.state).toBe("stopped");
});

test("HttpFactory.create rejects a root without HttpModule", async () => {
  await expect(HttpFactory.create(defineModule({ name: "Empty" }))).rejects.toBeInstanceOf(
    HttpDefinitionError,
  );
});

test("listen rejects invalid port overrides and states without touching the container", async () => {
  const app = await HttpFactory.create(root());
  apps.push(app);
  await expect(app.listen(70_000)).rejects.toBeInstanceOf(HttpDefinitionError);
  expect(app.state).toBe("initialized");
  const server = await app.listen();
  expect(server.url).toContain("http://");
  await app.close();
  await expect(app.listen()).rejects.toBeInstanceOf(ApplicationStateError);
});

test("enableShutdownHooks installs once and close removes the handlers", async () => {
  const before = process.listenerCount("SIGTERM");
  const app = await HttpFactory.create(root());
  apps.push(app);

  expect(app.enableShutdownHooks({ signals: ["SIGTERM"] })).toBe(app);
  expect(process.listenerCount("SIGTERM")).toBe(before + 1);
  expect(app.enableShutdownHooks({ signals: ["SIGTERM"] })).toBe(app);
  expect(process.listenerCount("SIGTERM")).toBe(before + 1);

  await app.listen();
  await app.close();
  expect(process.listenerCount("SIGTERM")).toBe(before);
});

test("shutdownHooks: true in factory options is installed immediately", async () => {
  const before = process.listenerCount("SIGINT");
  const app = await HttpFactory.create(root(), { shutdownHooks: { signals: ["SIGINT"] } });
  apps.push(app);
  expect(process.listenerCount("SIGINT")).toBeGreaterThanOrEqual(before + 1);
  await app.close();
  expect(process.listenerCount("SIGINT")).toBeLessThanOrEqual(before);
});

test("close() called while listen() is still starting waits for startup and stops cleanly", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  class SlowBootstrap {
    static readonly inject = [] as const;
    async onApplicationBootstrap(): Promise<void> {
      entered.resolve();
      await release.promise;
    }
  }

  const feature = defineModule({
    name: "SlowFactory",
    providers: [SlowBootstrap, FactoryController],
  });
  const http = HttpModule.forRoot({ server: { port: 0 } });
  const app = await HttpFactory.create(defineModule({ name: "Root", imports: [feature, http] }));
  apps.push(app);

  const listenPromise = app.listen();
  await entered.promise;
  expect(app.state).toBe("starting");

  const closePromise = app.close();
  release.resolve();

  await listenPromise;
  await closePromise;
  expect(app.state).toBe("stopped");
  expect(app.server.state).toBe("stopped");
});
