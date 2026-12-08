import { expect, test } from "bun:test";
import {
  createApp,
  createLogger,
  defineModule,
  LOGGER,
  packageLogger,
  type Logger,
  type LogLevel,
} from "../index.ts";

type Call = { method: "debug" | "info" | "warn" | "error"; args: unknown[] };

function recordingLogger(level: LogLevel = "debug") {
  const calls: Call[] = [];
  const sink = {
    debug: (message: string, ...args: unknown[]) => {
      calls.push({ method: "debug", args: [message, ...args] });
    },
    info: (message: string, ...args: unknown[]) => {
      calls.push({ method: "info", args: [message, ...args] });
    },
    warn: (message: string, ...args: unknown[]) => {
      calls.push({ method: "warn", args: [message, ...args] });
    },
    error: (message: string, ...args: unknown[]) => {
      calls.push({ method: "error", args: [message, ...args] });
    },
  } as unknown as Pick<Console, "debug" | "info" | "warn" | "error">;
  return { calls, logger: createLogger({ level, console: sink }) };
}

const key = Symbol.for("sunx:deps");
function metadata(type: Function) {
  Object.defineProperty(type, key, { value: () => ({ version: 1, dependencies: [] }) });
}

test("the default logger filters levels and merges child context", () => {
  const { calls, logger } = recordingLogger("warn");
  expect(logger.level).toBe("warn");
  logger.debug("hidden");
  logger.info("hidden");
  logger.warn("w", { a: 1 });
  const child = logger.child({ requestId: "r1" });
  child.warn("cw", { requestId: "r2", step: 2 });
  logger.error("e", new Error("boom"), { code: 500 });
  expect(calls).toEqual([
    { method: "warn", args: ["w", { a: 1 }] },
    { method: "warn", args: ["cw", { requestId: "r2", step: 2 }] },
    { method: "error", args: ["e", { code: 500, error: expect.any(Error) }] },
  ]);
});

test("omits the payload when no context or error is supplied", () => {
  const { calls, logger } = recordingLogger("debug");
  logger.info("plain");
  logger.error("plain-error");
  expect(calls).toEqual([
    { method: "info", args: ["plain"] },
    { method: "error", args: ["plain-error"] },
  ]);
});

test("silent disables every level", () => {
  const { calls, logger } = recordingLogger("silent");
  logger.debug("no");
  logger.info("no");
  logger.warn("no");
  logger.error("no", new Error("no"));
  expect(calls).toEqual([]);
});

test("applications use a silent default logger and expose it", async () => {
  const app = createApp({});
  expect(app.logger.level).toBe("silent");
  await app.init();
  await app.close();
});

test("a custom logger receives diagnostics and lifecycle failures", async () => {
  const { calls, logger } = recordingLogger("debug");
  const app = createApp(
    { name: "App", providers: [{ provide: "resource", useFactory: () => ({}) }] },
    { logger },
  );
  expect(app.logger).toBe(logger);
  await app.init();
  await app.start();
  await app.close();
  expect(calls).toContainEqual({
    method: "debug",
    args: [
      "application.state.changed",
      expect.objectContaining({ from: "created", to: "initializing" }),
    ],
  });
  expect(calls).toContainEqual({
    method: "debug",
    args: ["module.compiled", { event: "module.compiled", type: "module.compiled", module: "App" }],
  });
  expect(calls).toContainEqual({
    method: "debug",
    args: ["provider.instance.created", expect.objectContaining({ provider: "App.resource" })],
  });

  const failure = recordingLogger("info");
  class Broken {
    onModuleInit() {
      throw new Error("boom");
    }
  }
  metadata(Broken);
  const broken = createApp({ name: "App", providers: [Broken] }, { logger: failure.logger });
  await expect(broken.init()).rejects.toThrow("boom");
  expect(failure.calls).toContainEqual({
    method: "error",
    args: [
      expect.stringContaining('"onModuleInit"'),
      {
        event: "lifecycle.hook.failed",
        hook: "onModuleInit",
        provider: expect.stringContaining("Broken"),
        error: expect.any(Error),
      },
    ],
  });
  await broken.close();
});

test("LOGGER is visible to nested modules and resolves to the custom logger", async () => {
  const custom = createLogger({ level: "silent" });
  const feature = defineModule({
    name: "Feature",
    providers: [{ provide: "adapter", inject: [LOGGER], useFactory: (logger: Logger) => logger }],
    exports: ["adapter"],
  });
  const app = createApp({ name: "Root", imports: [feature] }, { logger: custom });
  await app.init();
  expect(await app.resolve("adapter")).toBe(custom);
  await app.close();
});

test("packageLogger adds a package field and falls back when child() throws", () => {
  const { calls, logger } = recordingLogger("debug");
  packageLogger(logger, "cache").warn("w", { event: "cache.test" });
  expect(calls).toEqual([
    { method: "warn", args: ["w", { package: "cache", event: "cache.test" }] },
  ]);

  const throwing: Logger = {
    level: "debug",
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      throw new Error("no child");
    },
  };
  expect(packageLogger(throwing, "http")).toBe(throwing);
});

test("a throwing custom logger cannot break the application", async () => {
  const throwing: Logger = {
    level: "debug",
    debug() {
      throw new Error("logger failed");
    },
    info() {
      throw new Error("logger failed");
    },
    warn() {
      throw new Error("logger failed");
    },
    error() {
      throw new Error("logger failed");
    },
    child() {
      return this;
    },
  };
  const app = createApp({ providers: [{ provide: "value", useValue: 1 }] }, { logger: throwing });
  await app.init();
  await app.start();
  expect(await app.resolve("value")).toBe(1);
  await app.close();
  expect(app.state).toBe("stopped");
});
