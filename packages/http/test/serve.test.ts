import { afterEach, expect, test } from "bun:test";
import { createLogger, defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  HttpServer,
  type ListeningHttpServer,
} from "../index.ts";
import { localMetadata } from "./support.ts";

const servers: ListeningHttpServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch {
      /* already closed */
    }
  }
});

@Controller("/hello")
class BootstrapController {
  @Get("/")
  read() {
    return { ready: true };
  }
}
localMetadata(BootstrapController);

function appModule(reusePort?: boolean): ReturnType<typeof defineModule> {
  const feature = defineModule({
    name: "BootstrapFeature",
    providers: [BootstrapController],
  });
  const http = HttpModule.forRoot({
    modules: [feature],
    server: {
      port: 0,
      ...(reusePort === undefined ? {} : { reusePort }),
    },
  });
  return defineModule({ name: "Root", imports: [feature, http] });
}

test("HttpFactory.create + listen initializes, starts, returns ListeningHttpServer and closes idempotently", async () => {
  const app = await HttpFactory.create(appModule(false), {
    logger: createLogger({ level: "silent" }),
  });
  const server = await app.listen();
  servers.push(server);

  expect(server).toBeInstanceOf(HttpServer);
  expect(server.app).toBe(app);
  expect(server.app.get(HttpServer)).toBe(server);
  expect(server.state).toBe("listening");
  expect(server.port).toBeGreaterThan(0);
  expect(await (await fetch(new URL("/hello", server.url))).json()).toEqual({ ready: true });

  await server.close();
  await server.close();
  expect(server.state).toBe("stopped");
  expect(server.app.state).toBe("stopped");
});

test("HttpModule.server validates reusePort boolean option", async () => {
  await expect(
    HttpFactory.create({
      imports: [HttpModule.forRoot({ server: { port: 0, reusePort: "yes" as never } })],
    }),
  ).rejects.toThrow(/reusePort must be a boolean/i);
});

test("HttpFactory.create installs and removes signal handlers only when shutdownHooks is enabled", async () => {
  const sigint = process.listenerCount("SIGINT");
  const sigterm = process.listenerCount("SIGTERM");
  const existing = new Set(process.listeners("SIGINT"));

  const withoutSignalsApp = await HttpFactory.create(appModule());
  const withoutSignals = await withoutSignalsApp.listen();
  servers.push(withoutSignals);
  expect(process.listenerCount("SIGINT")).toBe(sigint);
  expect(process.listenerCount("SIGTERM")).toBe(sigterm);

  const withSignalsApp = await HttpFactory.create(appModule(), { shutdownHooks: true });
  const withSignals = await withSignalsApp.listen();
  servers.push(withSignals);
  expect(process.listenerCount("SIGINT")).toBe(sigint + 1);
  expect(process.listenerCount("SIGTERM")).toBe(sigterm + 1);

  const added = process.listeners("SIGINT").filter((listener) => !existing.has(listener));
  expect(added).toHaveLength(1);
  (added[0] as () => void)(); // 模拟 SIGINT：handler 内部调用 close()
  await withSignals.close();
  expect(process.listenerCount("SIGINT")).toBe(sigint);
  expect(process.listenerCount("SIGTERM")).toBe(sigterm);
});

test("HttpFactory.create closes the application and explains a root module without HttpModule", async () => {
  const feature = defineModule({
    name: "NoHttp",
    providers: [BootstrapController],
  });
  await expect(HttpFactory.create(feature)).rejects.toBeInstanceOf(HttpDefinitionError);
});

test("HttpFactory shutdown signal handler isolates and logs close failures", async () => {
  class ShutdownFailure {
    static readonly inject = [] as const;
    onApplicationShutdown(): void {
      throw new Error("shutdown failed");
    }
  }
  const existing = new Set(process.listeners("SIGINT"));
  const feature = defineModule({ providers: [ShutdownFailure] });
  const http = HttpModule.forRoot({ server: { port: 0 } });
  const app = await HttpFactory.create(defineModule({ name: "Root", imports: [feature, http] }), {
    shutdownHooks: true,
  });
  const server = await app.listen();
  servers.push(server);

  const added = process.listeners("SIGINT").filter((listener) => !existing.has(listener));
  expect(added).toHaveLength(1);
  (added[0] as () => void)();
  await expect(server.close()).rejects.toBeInstanceOf(AggregateError);
});

test("HttpFactory.create and listen() close the application when init or bootstrap fails", async () => {
  class InitFailure {
    static readonly inject = [] as const;
    constructor() {
      throw new Error("init failed");
    }
  }
  await expect(HttpFactory.create(defineModule({ providers: [InitFailure] }))).rejects.toThrow(
    "init failed",
  );

  let destroyed = false;
  class BootstrapFailure {
    static readonly inject = [] as const;
    onApplicationBootstrap(): void {
      throw new Error("bootstrap failed");
    }
    onModuleDestroy(): void {
      destroyed = true;
    }
  }
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const feature = defineModule({ providers: [BootstrapFailure] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
    }),
    { shutdownHooks: true },
  );
  await expect(app.listen()).rejects.toThrow("bootstrap failed");
  expect(destroyed).toBe(true);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
});

test("HttpFactory.create closes initialized singletons when factory port option is invalid", async () => {
  let destroyed = false;
  class TrackedResource {
    static readonly inject = [] as const;
    onModuleDestroy(): void {
      destroyed = true;
    }
  }
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const feature = defineModule({
    name: "Tracked",
    providers: [TrackedResource, BootstrapController],
  });
  const rootModule = defineModule({
    name: "Root",
    imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
  });

  await expect(
    HttpFactory.create(rootModule, { port: 70_000, shutdownHooks: true }),
  ).rejects.toBeInstanceOf(HttpDefinitionError);
  expect(destroyed).toBe(true);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
});
