import { afterEach, expect, test } from "bun:test";
import { createLogger, defineModule, type LogContext, type Logger } from "@sunxjs/core";
import {
  Controller,
  defineController,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  HttpServer,
  OnOpen,
  Sse,
  WebSocket,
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

function createRecordingLogger(): {
  readonly logger: Logger;
  readonly entries: Array<{
    readonly level: string;
    readonly message: string;
    readonly context: LogContext;
  }>;
} {
  const entries: Array<{
    readonly level: string;
    readonly message: string;
    readonly context: LogContext;
  }> = [];
  const make = (base: LogContext): Logger => ({
    level: "info",
    debug: (message, details) =>
      entries.push({ level: "debug", message, context: { ...base, ...details } }),
    info: (message, details) =>
      entries.push({ level: "info", message, context: { ...base, ...details } }),
    warn: (message, details) =>
      entries.push({ level: "warn", message, context: { ...base, ...details } }),
    error: (message, _err, details) =>
      entries.push({ level: "error", message, context: { ...base, ...details } }),
    child: (details) => make({ ...base, ...details }),
  });
  return { logger: make({}), entries };
}

test("listen() logs Sunx framework name and registered HTTP/SSE/WS routes by default, and respects logRoutes: false", async () => {
  @Controller("/users")
  class UsersStartupCtrl {
    @Get("/")
    list() {
      return [];
    }

    @Sse("/events")
    async *events() {
      yield { data: "tick" };
    }
  }
  localMetadata(UsersStartupCtrl);

  @WebSocket("/ws-chat")
  class ChatStartupGw {
    @OnOpen()
    open() {}
  }
  localMetadata(ChatStartupGw);

  const HealthCtrl = defineController("/health", (r) => {
    r.get(() => ({ ok: true }));
  });

  const feature = defineModule({
    name: "StartupLogs",
    providers: [UsersStartupCtrl, ChatStartupGw, HealthCtrl],
  });

  // 1. 默认开启 logRoutes：打印每条 HTTP / SSE / WS 路由与包含 "Sunx" 框架名的监听日志
  const recDefault = createRecordingLogger();
  const appDefault = await HttpFactory.create(
    defineModule({
      name: "RootDefault",
      imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
    }),
    { logger: recDefault.logger },
  );
  const srvDefault = await appDefault.listen();
  servers.push(srvDefault);

  expect(srvDefault.logRoutes).toBe(true);
  expect(recDefault.entries.map((e) => e.message)).toEqual([
    "Mapped GET /users -> UsersStartupCtrl.list",
    "Mapped SSE /users/events -> UsersStartupCtrl.events",
    "Mapped GET /health -> HealthController.get",
    "Mapped WS /ws-chat -> ChatStartupGw",
    `Sunx HTTP server listening on ${srvDefault.url}`,
  ]);
  expect(recDefault.entries.at(-1)?.context).toMatchObject({
    package: "http",
    event: "http.server.listening",
    url: srvDefault.url,
    routes: 3,
    gateways: 1,
  });

  // 2. HttpModule.forRoot({ logRoutes: false })：不打印路由明细，仍打印 Sunx 监听日志
  const recModuleOff = createRecordingLogger();
  const appModuleOff = await HttpFactory.create(
    defineModule({
      name: "RootModuleOff",
      imports: [feature, HttpModule.forRoot({ server: { port: 0 }, logRoutes: false })],
    }),
    { logger: recModuleOff.logger },
  );
  const srvModuleOff = await appModuleOff.listen();
  servers.push(srvModuleOff);

  expect(srvModuleOff.logRoutes).toBe(false);
  expect(recModuleOff.entries.map((e) => e.message)).toEqual([
    `Sunx HTTP server listening on ${srvModuleOff.url}`,
  ]);

  // 3. HttpFactory.create(..., { logRoutes: false }) 覆盖模块默认配置
  const recFactoryOff = createRecordingLogger();
  const appFactoryOff = await HttpFactory.create(
    defineModule({
      name: "RootFactoryOff",
      imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
    }),
    { logger: recFactoryOff.logger, logRoutes: false },
  );
  const srvFactoryOff = await appFactoryOff.listen();
  servers.push(srvFactoryOff);

  expect(srvFactoryOff.logRoutes).toBe(false);
  expect(recFactoryOff.entries.map((e) => e.message)).toEqual([
    `Sunx HTTP server listening on ${srvFactoryOff.url}`,
  ]);

  // 4. logger: false 关闭全部输出，且非法 logRoutes 立即报错
  const silentApp = await HttpFactory.create(appModule(), { logger: false });
  expect(silentApp.logger.level).toBe("silent");
  await silentApp.close();

  await expect(
    HttpFactory.create({
      imports: [HttpModule.forRoot({ logRoutes: "no" as never })],
    }),
  ).rejects.toThrow(/logRoutes must be a boolean/i);

  await expect(HttpFactory.create(appModule(), { logRoutes: "no" as never })).rejects.toThrow(
    /logRoutes must be a boolean/i,
  );
});

test("listen() prints startup banner when banner is enabled and validates banner option", async () => {
  @Controller("/banner")
  class BannerController {
    @Get("/ping")
    ping() {
      return "pong";
    }
  }
  localMetadata(BannerController);

  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;

  try {
    const app = await HttpFactory.create(
      {
        name: "BannerApp",
        imports: [HttpModule.forRoot({ server: { port: 0 }, banner: true, logRoutes: false })],
        providers: [BannerController],
      },
      { logger: false },
    );
    try {
      const srv = await app.listen(0);
      expect(srv.banner).toBe(true);
      const output = chunks.join("");
      expect(output).toContain("Sunx");
      expect(output).toContain("ready in");
      expect(output).toContain("Local:");
      expect(output).toContain(srv.url ?? "");
      expect(output).toContain(Bun.version);
      expect(output).toContain("1 HTTP");
    } finally {
      await app.close();
    }

    chunks.length = 0;
    const overrideApp = await HttpFactory.create(
      {
        name: "BannerOverrideApp",
        imports: [HttpModule.forRoot({ server: { port: 0 }, banner: true, logRoutes: false })],
        providers: [BannerController],
      },
      { logger: false, banner: false },
    );
    try {
      const srvOff = await overrideApp.listen(0);
      expect(srvOff.banner).toBe(false);
      expect(chunks.join("")).toBe("");
    } finally {
      await overrideApp.close();
    }
  } finally {
    process.stdout.write = origWrite;
  }

  await expect(
    HttpFactory.create({
      imports: [HttpModule.forRoot({ banner: "yes" as never })],
    }),
  ).rejects.toThrow(/banner must be a boolean/i);
});
