import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPLICATION_LIFECYCLE,
  ApplicationStateError,
  CircularDependencyError,
  Config,
  ConfigError,
  createApp,
  createEventBus,
  createLogger,
  createToken,
  defineModule,
  DependencyMetadataError,
  ERROR_CODES,
  inject,
  Injectable,
  LifecycleError,
  loadConfig,
  Module,
  ModuleCircularDependencyError,
  ModuleDefinitionError,
  MODULES,
  ProviderCreationError,
  ProviderNotExportedError,
  readModuleDefinition,
  ScopeViolationError,
  ShutdownTimeoutError,
  type ApplicationLifecycle,
  type DiagnosticEvent,
  type ModuleRegistry,
} from "../index.ts";

async function catchRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    throw new Error("Expected promise to reject");
  } catch (error) {
    return error;
  }
}

test("lazy singleton resolved inside a scope cannot capture scoped dependencies", async () => {
  const SCOPED = createToken<object>("scoped");
  const LAZY = createToken<object>("lazy");

  class LazySingleton {
    static inject = [];
    readonly leaked = inject(SCOPED);
  }

  const app = createApp({
    name: "App",
    providers: [
      { provide: SCOPED, scope: "scoped", useFactory: () => ({ req: 1 }) },
      { provide: LAZY, useClass: LazySingleton, eager: false },
    ],
  });

  await app.init();
  const scope = app.createScope("request");
  try {
    const err = await catchRejection(scope.resolve(LAZY));
    expect(err).toBeInstanceOf(ProviderCreationError);
    expect((err as ProviderCreationError).cause).toBeInstanceOf(ScopeViolationError);
  } finally {
    await scope.dispose();
    await app.close();
  }
});

test("compile rejects transitive singleton -> transient -> scoped dependency chain", async () => {
  const SCOPED = createToken<object>("scoped");
  const TRANSIENT = createToken<object>("transient");
  const SINGLETON = createToken<object>("singleton");

  const app = createApp({
    name: "App",
    providers: [
      { provide: SCOPED, scope: "scoped", useFactory: () => ({}) },
      {
        provide: TRANSIENT,
        scope: "transient",
        inject: [SCOPED],
        useFactory: (s: object) => ({ s }),
      },
      { provide: SINGLETON, inject: [TRANSIENT], useFactory: (t: object) => ({ t }) },
    ],
  });

  const err = await catchRejection(app.init());
  expect(err).toBeInstanceOf(ScopeViolationError);
  expect((err as Error).message).toContain("App.singleton");
  expect((err as Error).message).toContain("App.transient");
  expect((err as Error).message).toContain("App.scoped");
  await app.close();
});

test("eager singleton calling inject() on a later eager singleton does not double-instantiate", async () => {
  let bCreations = 0;
  let bInits = 0;
  let bDisposes = 0;

  class LaterB {
    static inject = [];
    readonly id = ++bCreations;
    onModuleInit() {
      bInits++;
    }
    dispose() {
      bDisposes++;
    }
  }

  class EarlyA {
    static inject = [];
    readonly b = inject(LaterB);
  }

  const app = createApp({ providers: [EarlyA, LaterB] });
  await app.init();
  expect(bCreations).toBe(1);
  expect(bInits).toBe(1);
  expect(app.get(EarlyA).b).toBe(app.get(LaterB));
  await app.close();
  expect(bDisposes).toBe(1);
});

test("APPLICATION_LIFECYCLE.onReady errors throw LifecycleError with diagnostic and preserve re-entrant order", async () => {
  const order: string[] = [];
  const okApp = createApp({
    providers: [
      {
        provide: "runner",
        inject: [APPLICATION_LIFECYCLE],
        useFactory(lc: ApplicationLifecycle) {
          lc.onReady(() => {
            order.push("first");
            lc.onReady(() => {
              order.push("reentrant");
            });
          });
          lc.onReady(() => {
            order.push("second");
          });
          return {};
        },
      },
    ],
  });
  await okApp.init();
  await okApp.start();
  expect(order).toEqual(["first", "second", "reentrant"]);

  // Already ready: runs immediately
  let immediate = false;
  okApp.get(APPLICATION_LIFECYCLE).onReady(() => {
    immediate = true;
  });
  expect(immediate).toBe(true);
  expect(() => okApp.get(APPLICATION_LIFECYCLE).onReady(null as never)).toThrow(TypeError);
  await okApp.close();

  const events: DiagnosticEvent[] = [];
  const boom = new Error("ready boom");
  const failApp = createApp(
    {
      providers: [
        {
          provide: "bad",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lc: ApplicationLifecycle) {
            lc.onReady(() => {
              throw boom;
            });
            return {};
          },
        },
      ],
    },
    {
      diagnostics: (e) => {
        events.push(e);
      },
    },
  );
  await failApp.init();
  const lc = failApp.get(APPLICATION_LIFECYCLE);
  const err = await catchRejection(failApp.start());
  expect(err).toBeInstanceOf(LifecycleError);
  expect((err as LifecycleError).code).toBe(ERROR_CODES.Lifecycle);
  expect((err as LifecycleError).hook).toBe("onReady");
  expect((err as LifecycleError).cause).toBe(boom);
  expect(events).toContainEqual({
    type: "lifecycle.hook.failed",
    hook: "onReady",
    provider: undefined,
    error: boom,
  });

  let afterAbort = false;
  lc.onReady(() => {
    afterAbort = true;
  });
  expect(afterAbort).toBe(false);
  await failApp.close();
});

test("scope.dispose and app.close wait for in-flight async transient factories and dispose them", async () => {
  const gate = Promise.withResolvers<void>();
  let disposed = 0;
  const ASYNC_T = createToken<{ dispose(): void }>("async-transient");
  const app = createApp({
    providers: [
      {
        provide: ASYNC_T,
        scope: "transient",
        useFactory: async () => {
          await gate.promise;
          return {
            dispose() {
              disposed++;
            },
          };
        },
      },
    ],
  });
  await app.init();
  const scope = app.createScope("request");
  const pending = scope.resolve(ASYNC_T);
  const disposing = scope.dispose();
  gate.resolve();
  await pending;
  await disposing;
  expect(disposed).toBe(1);
  await app.close();
});

test("inject() detects cycles on eager, lazy resolve, and scoped resolve, and reports ProviderNotExportedError", async () => {
  class EagerSelf {
    static inject = [];
    static calls = 0;
    readonly self: EagerSelf;
    constructor() {
      EagerSelf.calls++;
      this.self = inject(EagerSelf);
    }
  }
  const eagerApp = createApp({ providers: [EagerSelf] });
  const eagerErr = await catchRejection(eagerApp.init());
  expect(eagerErr).toBeInstanceOf(ProviderCreationError);
  expect((eagerErr as ProviderCreationError).cause).toBeInstanceOf(CircularDependencyError);
  expect(EagerSelf.calls).toBe(1);
  await eagerApp.close();

  class LazySelf {
    static inject = [];
    readonly self = inject(LazySelf);
  }
  const lazyApp = createApp({
    providers: [{ provide: LazySelf, useClass: LazySelf, eager: false }],
  });
  await lazyApp.init();
  const lazyErr = await catchRejection(lazyApp.resolve(LazySelf));
  expect(lazyErr).toBeInstanceOf(ProviderCreationError);
  expect((lazyErr as ProviderCreationError).cause).toBeInstanceOf(CircularDependencyError);
  await lazyApp.close();

  const SECRET = createToken<string>("secret");
  const inner = defineModule({
    name: "Inner",
    providers: [{ provide: SECRET, useValue: "hidden" }],
  });
  class Consumer {
    static inject = [];
    readonly secret = inject(SECRET);
  }
  const privateApp = createApp({ name: "Root", imports: [inner], providers: [Consumer] });
  const privateErr = await catchRejection(privateApp.init());
  expect(privateErr).toBeInstanceOf(ProviderCreationError);
  expect((privateErr as ProviderCreationError).cause).toBeInstanceOf(ProviderNotExportedError);
  await privateApp.close();
});

test("a thenable class provider initializes and resolves synchronously without Promise assimilation", async () => {
  class ThenableService {
    static inject = [];
    readonly kind = "service";
    then() {
      throw new Error("should not be treated as Promise");
    }
  }
  const app = createApp({
    providers: [ThenableService, { provide: "lazy", useClass: ThenableService, eager: false }],
  });
  await app.init();
  expect(app.get(ThenableService).kind).toBe("service");
  expect(app.get<ThenableService>("lazy").kind).toBe("service");
  await app.close();
});

test("close() waits for in-progress stop(), clears MODULES on timeout, and init/start rollback disposes open scopes", async () => {
  const shutdownGate = Promise.withResolvers<void>();
  const events: string[] = [];
  const app = createApp({
    providers: [
      {
        provide: "svc",
        useFactory: () => ({
          async onApplicationShutdown() {
            events.push("shutdown:start");
            await shutdownGate.promise;
            events.push("shutdown:end");
          },
          onModuleDestroy() {
            events.push("destroy");
          },
        }),
      },
    ],
  });
  await app.init();
  await app.start();
  const stopP = app.stop();
  const closeP = app.close();
  await Promise.resolve();
  expect(events).toEqual(["shutdown:start"]);
  shutdownGate.resolve();
  await Promise.all([stopP, closeP]);
  expect(events).toEqual(["shutdown:start", "shutdown:end", "destroy"]);

  // Close timeout clears MODULES and graph
  const hang = new Promise<void>(() => {});
  const timeoutApp = createApp(
    {
      providers: [
        { provide: "hang", useFactory: () => ({ onApplicationShutdown: () => hang }) },
        { provide: "reg", inject: [MODULES], useFactory: (m: ModuleRegistry) => m },
      ],
    },
    { closeTimeout: 15 },
  );
  await timeoutApp.init();
  await timeoutApp.start();
  const reg = timeoutApp.get<ModuleRegistry>("reg");
  await expect(timeoutApp.close()).rejects.toBeInstanceOf(ShutdownTimeoutError);
  expect(() => timeoutApp.graph()).toThrow(ApplicationStateError);
  expect(() => reg.classProviders()).toThrow(ApplicationStateError);
  expect(() => reg.module({} as never)).toThrow(ApplicationStateError);

  // Open scope disposed when start() fails
  let scopeDisposed = false;
  const SCOPED = createToken<object>("scoped");
  const rollbackApp = createApp({
    providers: [
      {
        provide: SCOPED,
        scope: "scoped",
        useFactory: () => ({
          dispose() {
            scopeDisposed = true;
          },
        }),
      },
      {
        provide: "bad",
        useFactory: () => ({
          onApplicationBootstrap() {
            throw new Error("boot fail");
          },
        }),
      },
    ],
  });
  await rollbackApp.init();
  const openScope = rollbackApp.createScope("request");
  await openScope.resolve(SCOPED);
  await expect(rollbackApp.start()).rejects.toBeInstanceOf(LifecycleError);
  expect(scopeDisposed).toBe(true);
  await rollbackApp.close();
});

test("EventBus.clear() stops remaining snapshotted listeners in emit and emitAsync", async () => {
  const bus = createEventBus<{ ping: number }>();
  const seen: string[] = [];
  bus.on("ping", () => {
    seen.push("sync-1");
    bus.clear();
  });
  bus.on("ping", () => {
    seen.push("sync-2");
  });
  bus.emit("ping", 1);
  expect(seen).toEqual(["sync-1"]);

  seen.length = 0;
  bus.on("ping", async () => {
    seen.push("async-1");
    await Promise.resolve();
    bus.clear();
  });
  bus.on("ping", () => {
    seen.push("async-2");
  });
  await bus.emitAsync("ping", 2);
  expect(seen).toEqual(["async-1"]);
});

test("@Module supports subclass decoration, readModuleDefinition edge cases, and order-independent re-export precedence", async () => {
  @Module({ providers: [{ provide: "a", useValue: 1 }], exports: ["a"] })
  class BaseMod {}

  @Module({ providers: [{ provide: "b", useValue: 2 }], exports: ["b"] })
  class ChildMod extends BaseMod {}

  class PlainChild extends BaseMod {}

  expect(readModuleDefinition(BaseMod).exports).toEqual(["a"]);
  expect(readModuleDefinition(ChildMod).exports).toEqual(["b"]);
  expect(() => readModuleDefinition(PlainChild)).toThrow(ModuleDefinitionError);
  expect(readModuleDefinition({ name: "Plain" }).name).toBe("Plain");
  expect((BaseMod as unknown as { exports: unknown }).exports).toEqual(["a"]);

  expect(() => Module(null as never)).toThrow(ModuleDefinitionError);
  expect(() => Module()((() => {}) as never)).toThrow(ModuleDefinitionError);

  class Locked {}
  Object.defineProperty(Locked, "imports", { value: [], configurable: false });
  expect(() => Module()(Locked)).toThrow(ModuleDefinitionError);

  const badDynamic = createApp({ module: PlainChild } as never);
  await expect(badDynamic.init()).rejects.toBeInstanceOf(ModuleDefinitionError);
  await badDynamic.close();

  // Order-independent re-export precedence
  const modA = defineModule({
    name: "ModA",
    providers: [
      { provide: "x", useValue: "A" },
      { provide: "y", useValue: "AY" },
    ],
    exports: ["x", "y"],
  });
  const modB = defineModule({
    name: "ModB",
    providers: [{ provide: "x", useValue: "B" }],
    exports: ["x"],
  });
  const facade1 = defineModule({
    name: "F1",
    imports: [modA, modB],
    providers: [{ provide: "x", useValue: "LOCAL" }],
    exports: [modA, modB, "x"],
  });
  const facade2 = defineModule({
    name: "F2",
    imports: [modA, modB],
    providers: [{ provide: "x", useValue: "LOCAL" }],
    exports: ["x", modA, modB],
  });
  const app1 = createApp({ imports: [facade1] });
  const app2 = createApp({ imports: [facade2] });
  await Promise.all([app1.init(), app2.init()]);
  expect(app1.get("x")).toBe("LOCAL");
  expect(app1.get("y")).toBe("AY");
  expect(app2.get("x")).toBe("LOCAL");
  await Promise.all([app1.close(), app2.close()]);

  // Ambiguous module re-export without explicit token disambiguation
  const ambiguous = createApp({
    imports: [
      defineModule({
        name: "Amb",
        imports: [modA, modB],
        providers: [{ provide: "x", useValue: "LOCAL" }],
        exports: [modA, modB],
      }),
    ],
  });
  await expect(ambiguous.init()).rejects.toBeInstanceOf(ModuleDefinitionError);
  await ambiguous.close();

  // Dynamic module cycle reports base name
  const dynA: { module: { name: string }; imports?: unknown[] } = { module: { name: "DynA" } };
  const dynB = { module: { name: "DynB" }, imports: [dynA] };
  dynA.imports = [dynB];
  const cycleApp = createApp(dynA as never);
  const cycleErr = await catchRejection(cycleApp.init());
  expect(cycleErr).toBeInstanceOf(ModuleCircularDependencyError);
  expect((cycleErr as Error).message).toContain("DynA");
  expect((cycleErr as Error).message).toContain("DynB");
  await cycleApp.close();
});

test("static get inject(), sparse static inject, legacy @Injectable, and undefined inject on value providers", async () => {
  const VAL = createToken<number>("val");
  class GetterInjected {
    static get inject() {
      return [VAL];
    }
    constructor(readonly value: number) {}
  }
  class LegacyDecorated {
    constructor(readonly value: number) {}
  }
  Injectable(VAL)(LegacyDecorated);

  const app = createApp({
    providers: [
      { provide: VAL, useValue: 7, inject: undefined } as never,
      GetterInjected,
      LegacyDecorated,
    ],
  });
  await app.init();
  expect(app.get(GetterInjected).value).toBe(7);
  expect(app.get(LegacyDecorated).value).toBe(7);
  await app.close();

  class SparseInject {
    // eslint-disable-next-line no-sparse-arrays
    static inject = [VAL, , VAL] as never;
    constructor(_a: number, _b: number, _c: number) {}
  }
  const sparseApp = createApp({ providers: [{ provide: VAL, useValue: 1 }, SparseInject] });
  await expect(sparseApp.init()).rejects.toBeInstanceOf(DependencyMetadataError);
  await sparseApp.close();

  class ThrowingGetter {
    static get inject(): readonly never[] {
      throw new Error("getter boom");
    }
  }
  const throwApp = createApp({ providers: [ThrowingGetter] });
  const throwErr = await catchRejection(throwApp.init());
  expect(throwErr).toBeInstanceOf(DependencyMetadataError);
  expect((throwErr as Error).message).toContain("getter boom");
  await throwApp.close();
});

test("Config throws ConfigError, loader guards nested prototype pollution and preserves non-plain objects", async () => {
  const cfg = new Config({ ok: true });
  expect(() => cfg.getOrThrow("missing" as never)).toThrow(ConfigError);

  const nullConfigApp = createApp({}, { config: null as never });
  await expect(nullConfigApp.init()).rejects.toBeInstanceOf(ConfigError);
  await nullConfigApp.close();

  const dir = await mkdtemp(join(tmpdir(), "sunx-config-review-"));
  try {
    // Nested __proto__ inside first file must be rejected
    await Bun.write(join(dir, "config.json"), `{"nested":{"__proto__":{"polluted":true}}}`);
    await expect(loadConfig({ directory: dir, extensions: [".json"] })).rejects.toBeInstanceOf(
      ConfigError,
    );

    // Non-plain objects (Date, RegExp, Map) survive merge without turning into {}
    const dir2 = await mkdtemp(join(tmpdir(), "sunx-config-obj-"));
    try {
      await Bun.write(
        join(dir2, "config.ts"),
        `export default { created: new Date("2026-01-01T00:00:00Z"), pattern: /^abc$/i, items: new Map([["a", 1]]) };`,
      );
      await Bun.write(
        join(dir2, "config.prod.ts"),
        `export default { created: new Date("2026-06-01T00:00:00Z") };`,
      );
      const loaded = await loadConfig({
        directory: dir2,
        environment: "prod",
        extensions: [".ts"],
      });
      expect(loaded.config.get("created")).toBeInstanceOf(Date);
      expect((loaded.config.get("created") as Date)?.toISOString()).toBe(
        "2026-06-01T00:00:00.000Z",
      );
      expect(loaded.config.get("pattern")).toBeInstanceOf(RegExp);
      expect((loaded.config.get("items") as Map<string, number>)?.get("a")).toBe(1);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }

    // export default null rejected
    const dir3 = await mkdtemp(join(tmpdir(), "sunx-config-null-"));
    try {
      await Bun.write(join(dir3, "config.ts"), `export default null;`);
      await expect(loadConfig({ directory: dir3, extensions: [".ts"] })).rejects.toBeInstanceOf(
        ConfigError,
      );
    } finally {
      await rm(dir3, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createLogger validates level, non-constructible bound functions are rejected as tokens, empty Symbol formats cleanly, and graph snapshot is frozen", async () => {
  expect(() => createLogger({ level: "verbose" as never })).toThrow(RangeError);

  const boundArrow = (() => {}).bind(null);
  expect(() => Module()(boundArrow as never)).toThrow(ModuleDefinitionError);

  const emptySym = Symbol("");
  const app = createApp({ name: "App", providers: [{ provide: emptySym, useValue: 1 }] });
  await app.init();
  const snap = app.graph();
  expect(Object.isFrozen(snap)).toBe(true);
  expect(Object.isFrozen(snap.providers)).toBe(true);
  expect(snap.providers.find((p) => p.token === "Symbol()")).toBeDefined();
  await app.close();
});
