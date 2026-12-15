import { afterEach, expect, test } from "bun:test";
import { ApplicationStateError, defineModule } from "@sunxjs/core";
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

test("listen checks explicit ports after direct start and during concurrent startup", async () => {
  for (const directStart of [true, false]) {
    const app = await HttpFactory.create(root());
    apps.push(app);
    if (directStart) await app.start();
    if (directStart) {
      const server = app.server;
      expect(await app.listen(server.port)).toBe(server);
      expect(await app.listen(0)).toBe(server);
      const other = server.port === 32001 ? 32002 : 32001;
      await expect(app.listen(other)).rejects.toBeInstanceOf(HttpDefinitionError);
      continue;
    }
    const first = app.listen(0);
    const invalid = expect(app.listen(70_000)).rejects.toBeInstanceOf(HttpDefinitionError);
    const server = await first;
    await invalid;
    expect(await app.listen(server.port)).toBe(server);
    expect(await app.listen(0)).toBe(server);
    const other = server.port === 32001 ? 32002 : 32001;
    await expect(app.listen(other)).rejects.toBeInstanceOf(HttpDefinitionError);
    expect(await (await fetch(new URL("/factory", server.url))).text()).toBe("factory");
  }
});

test("listen(0) cannot silently reuse a fixed module or factory port", async () => {
  const dynamic = await HttpFactory.create(root());
  apps.push(dynamic);
  const port = (await dynamic.listen(0)).port!;
  await dynamic.close();
  for (const factoryPort of [false, true]) {
    const app = await HttpFactory.create(
      { imports: [HttpModule.forRoot({ server: { port: factoryPort ? 0 : port } })] },
      factoryPort ? { port } : {},
    );
    apps.push(app);
    if (factoryPort) await app.start();
    else await app.listen();
    await expect(app.listen(0)).rejects.toBeInstanceOf(HttpDefinitionError);
    expect(await app.listen(port)).toBe(app.server);
    await app.close();
  }
});

test("inject and TCP agree on methods, trailing and repeated slashes", async () => {
  const app = await HttpFactory.create(root());
  apps.push(app);
  const server = await app.listen(0);
  for (const method of ["GET", "HEAD", "POST"]) {
    for (const path of ["/factory", "/factory/", "/factory//", "/missing"]) {
      const live = await fetch(new URL(path, server.url), { method });
      const injected = await app.inject({ method, path });
      expect([injected.status, await injected.text()]).toEqual([live.status, await live.text()]);
    }
  }
});

test("TCP and inject prefer the first literal segment and match Unicode route declarations", async () => {
  @Controller("/")
  class Overlap {
    @Get("/:group/view") broad() {
      return "group";
    }
    @Get("/docs/:name") docs() {
      return "docs";
    }
    @Get("/café") cafe() {
      return "cafe";
    }
    @Get("/菜单/:id") menu() {
      return "menu";
    }
  }
  localMetadata(Overlap);
  const app = await HttpFactory.create({ imports: [HttpModule.forRoot()], providers: [Overlap] });
  apps.push(app);
  const server = await app.listen(0);
  for (const [path, expected] of [
    ["/docs/view", "docs"],
    ["/other/view", "group"],
    ["/café", "cafe"],
    ["/菜单/1", "menu"],
  ] as const) {
    expect(await (await app.inject(path)).text()).toBe(expected);
    expect(await (await fetch(new URL(path, server.url))).text()).toBe(expected);
  }
});

test("invalid HTTP settings fail before any listener is started", async () => {
  await expect(HttpFactory.create(root(), { prot: 4000 } as never)).rejects.toThrow(
    /unknown option "prot"/i,
  );
  await expect(
    HttpFactory.create({ imports: [HttpModule.forRoot({ server: { prot: 4000 } as never })] }),
  ).rejects.toThrow(/unknown option "prot"/i);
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
