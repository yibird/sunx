import { afterEach, expect, test } from "bun:test";
import { createApp, defineModule, DEPENDENCIES_METADATA, type Application } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpModule,
  HttpServer,
  type HttpContext,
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

function localMetadata(type: Function, dependencies: readonly unknown[] = []): void {
  Object.defineProperty(type, DEPENDENCIES_METADATA, {
    value: () => ({
      version: 1,
      dependencies: dependencies.map((token, index) => ({ kind: "token", index, token })),
    }),
  });
}

async function start(controller: object, options: HttpModuleOptions) {
  const feature = defineModule({ name: "Lifecycle", providers: [controller as never] });
  const http = HttpModule.forRoot({
    ...options,
    controllers: [{ controller: controller as never, module: feature }],
    server: { port: 0 },
  });
  const app = createApp({ name: "Root", imports: [feature, http] });
  apps.push(app);
  await app.init();
  await app.start();
  return { app, server: app.get(HttpServer), feature };
}

test("HTTP listens only after every bootstrap hook has completed", async () => {
  let stateDuringBootstrap: string | undefined;
  const observer = {
    provide: "observer",
    inject: [HttpServer],
    useFactory: (server: HttpServer) => ({
      onApplicationBootstrap() {
        stateDuringBootstrap = server.state;
      },
    }),
  };
  const http = HttpModule.forRoot({ server: { port: 0 } });
  const app = createApp({ name: "Root", imports: [http], providers: [observer] });
  apps.push(app);
  await app.init();
  await app.start();
  expect(stateDuringBootstrap).toBe("idle");
  expect(app.get(HttpServer).state).toBe("listening");
  await app.close();
});

test("stop drains in-flight requests, rejects new ones and then closes the server", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  @Controller("/life")
  class LifecycleController {
    @Get("/slow")
    async slow(_ctx: HttpContext) {
      entered.resolve();
      await release.promise;
      return "done";
    }

    @Get("/fast")
    fast() {
      return "fast";
    }
  }
  localMetadata(LifecycleController);

  const { app, server } = await start(LifecycleController, {
    shutdown: { drainDelay: 100, timeout: 1_000 },
  });
  const url = server.url!;
  const slow = fetch(`${url}/life/slow`);
  await entered.promise;
  const stopping = app.stop();
  while (!server.draining) await Bun.sleep(1);

  const duringDrain = await fetch(`${url}/life/fast`);
  expect(duringDrain.status).toBe(503);
  let stopped = false;
  void stopping.then(() => {
    stopped = true;
  });
  await Bun.sleep(10);
  expect(stopped).toBe(false);

  release.resolve();
  expect(await (await slow).text()).toBe("done");
  await stopping;
  expect(server.state).toBe("stopped");
  await expect(fetch(`${url}/life/fast`)).rejects.toThrow();
  await app.close();
});

test("a shutdown that exceeds its timeout force-closes the server and reports the failure", async () => {
  const entered = Promise.withResolvers<void>();

  @Controller("/hang")
  class HangingController {
    @Get("/")
    async hang(_ctx: HttpContext) {
      entered.resolve();
      await new Promise<void>(() => {});
    }
  }
  localMetadata(HangingController);

  const { app, server } = await start(HangingController, {
    timeout: 0,
    shutdown: { timeout: 50 },
  });
  const pending = fetch(`${server.url!}/hang`).catch(() => null);
  await entered.promise;
  await expect(app.stop()).rejects.toBeInstanceOf(AggregateError);
  expect(server.state).toBe("stopped");
  await app.close();
  void pending;
});

test("drainDelay >= shutdown.timeout succeeds cleanly when no requests are active", async () => {
  @Controller("/idle-drain")
  class IdleDrainController {
    @Get("/")
    ok() {
      return "ok";
    }
  }
  localMetadata(IdleDrainController);

  const { app, server } = await start(IdleDrainController, {
    shutdown: { drainDelay: 50, timeout: 50 },
  });
  await app.stop();
  expect(server.state).toBe("stopped");
  await app.close();
});
