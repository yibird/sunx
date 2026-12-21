import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Config,
  createApp,
  createEventBus,
  createLogger,
  createToken,
  defineModule,
  DEPENDENCIES_METADATA,
  Injectable,
  loadConfig,
  ProviderRegistrationError,
  type Logger,
  type LogLevel,
} from "../index.ts";

describe("Stage 0 @sunxjs/core audit regressions", () => {
  test("EventBus.emit catches async rejections via onAsyncError and compacts multiple once listeners", async () => {
    const errors: Array<{ error: unknown; event: string }> = [];
    const bus = createEventBus<{ ping: number }>({
      onAsyncError(error, event) {
        errors.push({ error, event });
      },
    });
    const seen: string[] = [];
    bus.once("ping", (n) => {
      seen.push(`once1:${n}`);
    });
    bus.once("ping", async (n) => {
      seen.push(`once2:${n}`);
      throw new Error("async boom");
    });
    bus.on("ping", (n) => {
      seen.push(`on:${n}`);
    });
    bus.once("ping", (n) => {
      seen.push(`once3:${n}`);
    });

    bus.emit("ping", 1);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    bus.emit("ping", 2);

    expect(seen).toEqual(["once1:1", "once2:1", "on:1", "once3:1", "on:2"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.event).toBe("ping");
    expect((errors[0]!.error as Error).message).toBe("async boom");
  });

  test("EventBus.emit compacts fired once listeners even if a later listener throws synchronously", () => {
    const bus = createEventBus<{ ping: number }>();
    let onceCalls = 0;
    bus.once("ping", () => {
      onceCalls++;
    });
    bus.on("ping", () => {
      throw new Error("sync stop");
    });
    expect(() => bus.emit("ping", 1)).toThrow("sync stop");
    expect(() => bus.emit("ping", 2)).toThrow("sync stop");
    expect(onceCalls).toBe(1);
  });

  test("createApp forwards async EventBus listener rejections to logger.error", async () => {
    const logged: Array<{ message: string; error: unknown; context?: unknown }> = [];
    const logger: Logger = {
      level: "error",
      debug() {},
      info() {},
      warn() {},
      error(message, error, context) {
        logged.push({ message, error, context });
      },
      child() {
        return this;
      },
    };
    const app = createApp({}, { logger });
    await app.init();
    app.events.on("job.done", async () => {
      throw new Error("listener crashed");
    });
    app.events.emit("job.done", { id: 1 });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(logged).toHaveLength(1);
    expect(logged[0]!.context).toEqual({
      event: "eventBus.listenerFailed",
      eventName: "job.done",
    });
    await app.close();
  });

  test("createLogger isolates throwing console sink methods", () => {
    const sink = {
      debug() {
        throw new Error("sink debug failed");
      },
      info() {
        throw new Error("sink info failed");
      },
      warn() {
        throw new Error("sink warn failed");
      },
      error() {
        throw new Error("sink error failed");
      },
    };
    const logger = createLogger({ level: "debug", console: sink });
    expect(() => logger.debug("d")).not.toThrow();
    expect(() => logger.info("i", { a: 1 })).not.toThrow();
    expect(() => logger.warn("w")).not.toThrow();
    expect(() => logger.error("e", new Error("cause"), { a: 1 })).not.toThrow();
    expect(() => logger.error("plain")).not.toThrow();
  });

  test("createApp respects dynamic logger.level changes after initialization", async () => {
    let currentLevel: LogLevel = "info";
    const debugMessages: string[] = [];
    const dynamicLogger: Logger = {
      get level() {
        return currentLevel;
      },
      debug(message) {
        if (currentLevel === "debug") debugMessages.push(message);
      },
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const LAZY = createToken<object>("lazy");
    const app = createApp(
      { providers: [{ provide: LAZY, eager: false, useFactory: () => ({ ok: true }) }] },
      { logger: dynamicLogger },
    );
    await app.init();
    expect(debugMessages).toEqual([]);
    currentLevel = "debug";
    await app.resolve(LAZY);
    expect(debugMessages).toContain("provider.instance.created");
    await app.close();
  });

  test("@Injectable, static inject, and v1 metadata support optional dependencies", async () => {
    const REQUIRED = createToken<string>("required");
    const OPTIONAL_MISSING = createToken<string>("optional:missing");
    const OPTIONAL_PRESENT = createToken<string>("optional:present");

    @Injectable(
      REQUIRED,
      { token: OPTIONAL_MISSING, optional: true },
      { token: OPTIONAL_PRESENT, optional: true },
    )
    class DecoratedService {
      constructor(
        readonly req: string,
        readonly missing: string | undefined,
        readonly present: string | undefined,
      ) {}
    }

    class StaticService {
      static readonly inject = [REQUIRED, { token: OPTIONAL_MISSING, optional: true }] as const;
      constructor(
        readonly req: string,
        readonly missing: string | undefined,
      ) {}
    }

    class TransformService {
      constructor(
        readonly req: string,
        readonly missing?: string,
      ) {}
    }
    Object.defineProperty(TransformService, DEPENDENCIES_METADATA, {
      value: () => ({
        version: 1,
        dependencies: [
          { kind: "token", index: 0, token: REQUIRED },
          { kind: "token", index: 1, token: OPTIONAL_MISSING, optional: true },
        ],
      }),
    });

    const app = createApp(
      defineModule({
        providers: [
          { provide: REQUIRED, useValue: "yes" },
          { provide: OPTIONAL_PRESENT, useValue: "here" },
          DecoratedService,
          StaticService,
          TransformService,
        ],
      }),
    );
    try {
      await app.init();
      const decorated = app.get(DecoratedService);
      expect(decorated.req).toBe("yes");
      expect(decorated.missing).toBeUndefined();
      expect(decorated.present).toBe("here");

      const staticSvc = app.get(StaticService);
      expect(staticSvc.req).toBe("yes");
      expect(staticSvc.missing).toBeUndefined();

      const transformSvc = app.get(TransformService);
      expect(transformSvc.req).toBe("yes");
      expect(transformSvc.missing).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  test("non-singleton class providers implementing startup hooks are rejected at compile time", async () => {
    class ScopedWithInit {
      static readonly inject = [] as const;
      onModuleInit() {}
    }
    class TransientWithReady {
      static readonly inject = [] as const;
      onApplicationReady() {}
    }
    for (const [cls, scope] of [
      [ScopedWithInit, "scoped"],
      [TransientWithReady, "transient"],
    ] as const) {
      const app = createApp({
        providers: [{ provide: cls, useClass: cls, scope }],
      });
      await expect(app.init()).rejects.toBeInstanceOf(ProviderRegistrationError);
      await app.close();
    }
  });

  test("Config.get caches dotted paths and loadConfig clones merged plain objects", async () => {
    const cfg = new Config({ db: { pool: { max: 16 } } });
    expect(cfg.get("db.pool.max")).toBe(16);
    expect(cfg.get("db.pool.max")).toBe(16);

    const dir = await mkdtemp(join(tmpdir(), "sunx-cfg-clone-"));
    try {
      await writeFile(
        join(dir, "config.mjs"),
        `export const shared = { list: [1, 2], nested: { ok: true } }; export default { shared };\n`,
      );
      const loaded = await loadConfig({ directory: dir });
      const mod = (await import(Bun.pathToFileURL(join(dir, "config.mjs")).href)) as {
        shared: { list: number[]; nested: { ok: boolean } };
      };
      mod.shared.list.push(999);
      mod.shared.nested.ok = false;
      expect(loaded.values.shared).toEqual({ list: [1, 2], nested: { ok: true } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("pure-singleton scope skips lazy runtime tracking and disposes cleanly", async () => {
    const VAL = createToken<{ ok: boolean }>("val");
    const app = createApp({
      providers: [{ provide: VAL, useValue: { ok: true } }],
    });
    await app.init();
    const scope = app.createScope("request");
    expect(await scope.resolve(VAL)).toEqual({ ok: true });
    expect(await scope.resolve(VAL)).toEqual({ ok: true });
    await scope.dispose();
    await expect(scope.resolve(VAL)).rejects.toThrow();
    await app.close();
  });
});
