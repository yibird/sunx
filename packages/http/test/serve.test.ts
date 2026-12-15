import { afterEach, expect, test } from "bun:test";
import { createLogger, defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpModule,
  HttpServer,
  serve,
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
class ServeController {
  @Get("/")
  read() {
    return { serve: true };
  }
}
localMetadata(ServeController);

function appModule(): ReturnType<typeof defineModule> {
  const feature = defineModule({
    name: "ServeFeature",
    providers: [ServeController],
  });
  const http = HttpModule.forRoot({
    modules: [feature],
    server: { port: 0 },
  });
  return defineModule({ name: "Root", imports: [feature, http] });
}

test("serve initializes, starts, returns the HttpServer and closes idempotently", async () => {
  const server = await serve(appModule(), {
    application: { logger: createLogger({ level: "silent" }) },
  });
  servers.push(server);

  expect(server).toBeInstanceOf(HttpServer);
  expect(server.app.get(HttpServer)).toBe(server);
  expect(server.state).toBe("listening");
  expect(server.port).toBeGreaterThan(0);
  expect(await (await fetch(new URL("/hello", server.url))).json()).toEqual({ serve: true });

  await server.close();
  await server.close();
  expect(server.state).toBe("stopped");
  expect(server.app.state).toBe("stopped");
});

test("serve installs and removes signal handlers only when requested", async () => {
  const sigint = process.listenerCount("SIGINT");
  const sigterm = process.listenerCount("SIGTERM");
  const existing = new Set(process.listeners("SIGINT"));

  const withoutSignals = await serve(appModule());
  servers.push(withoutSignals);
  expect(process.listenerCount("SIGINT")).toBe(sigint);
  expect(process.listenerCount("SIGTERM")).toBe(sigterm);

  const withSignals = await serve(appModule(), { signals: true });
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

test("serve closes the application and explains a root module without HttpModule", async () => {
  const feature = defineModule({
    name: "NoHttp",
    providers: [ServeController],
  });
  await expect(serve(feature)).rejects.toBeInstanceOf(HttpDefinitionError);
});

test("serve isolates and logs close failures triggered by a signal", async () => {
  class ShutdownFailure {
    static readonly inject = [] as const;
    onApplicationShutdown(): void {
      throw new Error("shutdown failed");
    }
  }
  const existing = new Set(process.listeners("SIGINT"));
  const feature = defineModule({ providers: [ShutdownFailure] });
  const http = HttpModule.forRoot({ server: { port: 0 } });
  const server = await serve(defineModule({ name: "Root", imports: [feature, http] }), {
    signals: true,
  });
  servers.push(server);

  const added = process.listeners("SIGINT").filter((listener) => !existing.has(listener));
  expect(added).toHaveLength(1);
  (added[0] as () => void)();
  await expect(server.close()).rejects.toBeInstanceOf(AggregateError);
});

test("serve closes the application when init or bootstrap fails", async () => {
  class InitFailure {
    static readonly inject = [] as const;
    constructor() {
      throw new Error("init failed");
    }
  }
  await expect(serve(defineModule({ providers: [InitFailure] }))).rejects.toThrow("init failed");

  class BootstrapFailure {
    static readonly inject = [] as const;
    onApplicationBootstrap(): void {
      throw new Error("bootstrap failed");
    }
  }
  const feature = defineModule({ providers: [BootstrapFailure] });
  await expect(
    serve(
      defineModule({
        name: "Root",
        imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
      }),
    ),
  ).rejects.toThrow("bootstrap failed");
});

test("serve closes initialized singletons and removes signal listeners when listen() rejects", async () => {
  let destroyed = false;
  class TrackedResource {
    static readonly inject = [] as const;
    onModuleDestroy(): void {
      destroyed = true;
    }
  }
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const feature = defineModule({ name: "Tracked", providers: [TrackedResource, ServeController] });
  const rootModule = defineModule({
    name: "Root",
    imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
  });

  await expect(serve(rootModule, { port: 70_000, signals: true })).rejects.toBeInstanceOf(
    HttpDefinitionError,
  );
  expect(destroyed).toBe(true);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
});
