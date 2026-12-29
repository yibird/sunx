import { expect, test } from "bun:test";
import {
  Config,
  createApp,
  createToken,
  defineModule,
  DependencyMetadataError,
  Global,
  inject,
  LOGGER,
  Module,
  ProviderCreationError,
  ScopeViolationError,
} from "../index.ts";

test("global modules expose exports across siblings without overriding local or direct imports", async () => {
  const TOKEN = createToken<string>("shared");
  const BUILTIN_TEST = createToken<string>("builtin-like");

  @Global()
  @Module({
    providers: [
      { provide: TOKEN, useValue: "global" },
      { provide: BUILTIN_TEST, useValue: "global-builtin" },
    ],
    exports: [TOKEN, BUILTIN_TEST],
  })
  class SharedModule {}

  class Consumer {
    readonly value = inject(TOKEN);
  }
  const ConsumerModule = defineModule({
    name: "ConsumerModule",
    providers: [Consumer],
    exports: [Consumer],
  });

  const LocalOverride = defineModule({
    name: "LocalOverride",
    providers: [{ provide: TOKEN, useValue: "local" }],
    exports: [TOKEN],
  });

  class OverrideReader {
    readonly value = inject(TOKEN);
  }
  const DirectImportModule = defineModule({
    name: "DirectImportModule",
    imports: [LocalOverride],
    providers: [OverrideReader],
    exports: [OverrideReader],
  });

  const app = createApp(
    defineModule({
      name: "Root",
      imports: [SharedModule, ConsumerModule, DirectImportModule],
    }),
  );
  await app.init();
  try {
    expect(app.get(Consumer).value).toBe("global");
    expect(app.get(OverrideReader).value).toBe("local");
    const snap = app.graph();
    expect(snap.modules.find((m) => m.name === "SharedModule")?.global).toBe(true);
    expect(snap.modules.find((m) => m.name === "ConsumerModule")?.global).toBeUndefined();
    expect("global" in snap.modules.find((m) => m.name === "ConsumerModule")!).toBe(false);
  } finally {
    await app.close();
  }
});

test("dynamic module global: false overrides @Global() class metadata and rejects ambiguous globals", async () => {
  const TOKEN = createToken<string>("tok");

  @Global()
  @Module({
    providers: [{ provide: TOKEN, useValue: "one" }],
    exports: [TOKEN],
  })
  class GlobalOne {}

  const nonGlobal = defineModule({ module: GlobalOne, global: false });
  class Reader {
    readonly value = inject(TOKEN);
  }
  const app1 = createApp(
    defineModule({
      imports: [nonGlobal, defineModule({ providers: [Reader] })],
    }),
  );
  await expect(app1.init()).rejects.toThrow(/tok/);
  await app1.close();

  const GlobalTwo = defineModule({
    name: "GlobalTwo",
    global: true,
    providers: [{ provide: TOKEN, useValue: "two" }],
    exports: [TOKEN],
  });
  // 通过两个独立分支模块引入，触发受控全局导出歧义校验（而非直接导入冲突）
  const app2 = createApp(
    defineModule({
      imports: [
        defineModule({ name: "BranchOne", imports: [GlobalOne] }),
        defineModule({ name: "BranchTwo", imports: [GlobalTwo] }),
      ],
    }),
  );
  await expect(app2.init()).rejects.toThrow(/Ambiguous global token/);
  await app2.close();
});

test("user module overriding LOGGER becomes app.logger and receives diagnostics and flush", async () => {
  const flushed: number[] = [];
  const entries: string[] = [];
  const customLogger = {
    level: "debug" as const,
    debug(message: string) {
      entries.push(`debug:${message}`);
    },
    info(message: string) {
      entries.push(`info:${message}`);
    },
    warn(message: string) {
      entries.push(`warn:${message}`);
    },
    error(message: string) {
      entries.push(`error:${message}`);
    },
    child() {
      return customLogger;
    },
    flush() {
      flushed.push(1);
    },
  };
  const LoggerMod = defineModule({
    name: "LoggerMod",
    global: true,
    providers: [{ provide: LOGGER, useValue: customLogger }],
    exports: [LOGGER],
  });

  const app = createApp(defineModule({ imports: [LoggerMod] }));
  await app.init();
  expect(app.logger).toBe(customLogger);
  expect(app.get(LOGGER)).toBe(customLogger);
  expect(entries.some((line) => line.includes("application.state.changed"))).toBe(true);
  await app.close();
  expect(flushed).toEqual([1]);

  // M08: Lazy async singleton LOGGER must be adopted consistently (never silently dropping logs)
  const asyncEntries: string[] = [];
  let asyncFlushed = 0;
  const lazyAsyncLogger = {
    level: "debug" as const,
    debug: (m: string) => void asyncEntries.push(`d:${m}`),
    info: (m: string) => void asyncEntries.push(`i:${m}`),
    warn: (m: string) => void asyncEntries.push(`w:${m}`),
    error: (m: string) => void asyncEntries.push(`e:${m}`),
    child() {
      return this;
    },
    async flush() {
      asyncFlushed++;
    },
  };
  const lazyAsyncApp = createApp(
    defineModule({
      providers: [
        {
          provide: LOGGER,
          eager: false,
          useFactory: async () => {
            await Bun.sleep(5);
            return lazyAsyncLogger;
          },
        },
      ],
    }),
  );
  await lazyAsyncApp.init();
  expect(lazyAsyncApp.logger).toBe(lazyAsyncLogger);
  expect(lazyAsyncApp.get(LOGGER)).toBe(lazyAsyncLogger);
  expect(asyncEntries.some((line) => line.includes("application.state.changed"))).toBe(true);
  await lazyAsyncApp.close();
  expect(asyncFlushed).toBe(1);

  // M08: Non-singleton LOGGER or invalid LOGGER value fails fast with clear ProviderRegistrationError
  const scopedLoggerApp = createApp({
    providers: [{ provide: LOGGER, scope: "scoped", useFactory: () => customLogger }],
  });
  await expect(scopedLoggerApp.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringContaining('scope "singleton"'),
  });
  await scopedLoggerApp.close();

  const incompleteLoggers: readonly unknown[] = [
    {},
    // Missing level
    {
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    },
    // Invalid level
    {
      level: "verbose",
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    },
    // Missing child
    {
      level: "info",
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    // Non-function child
    {
      level: "info",
      debug() {},
      info() {},
      warn() {},
      error() {},
      child: "invalid",
    },
  ];
  for (const candidate of incompleteLoggers) {
    const invalidLoggerApp = createApp({
      providers: [{ provide: LOGGER, useValue: candidate as never }],
    });
    await expect(invalidLoggerApp.init()).rejects.toMatchObject({
      name: "ProviderRegistrationError",
      message: expect.stringContaining("invalid Logger instance"),
    });
    await invalidLoggerApp.close();
  }
});

test("factory inject: undefined enforces no-injection while preserving default params and optional inject boundary", async () => {
  const OUT = createToken<string>("factory:out");
  const OPT = createToken<string>("factory:opt");

  // Default parameter has Function.length === 0 and works with explicit inject: undefined
  const defaultParamApp = createApp({
    providers: [
      {
        provide: OUT,
        inject: undefined,
        useFactory: (fallback = "default-ok") => fallback,
      },
    ],
  });
  try {
    await defaultParamApp.init();
    expect(defaultParamApp.get(OUT)).toBe("default-ok");
  } finally {
    await defaultParamApp.close();
  }

  // TS optional param (arg?: string) still has Function.length === 1 at runtime and is rejected without inject
  const optionalWithoutInjectApp = createApp({
    providers: [
      {
        provide: OUT,
        inject: undefined,
        useFactory: (opt?: string) => opt ?? "fallback",
      },
    ],
  });
  try {
    await expect(optionalWithoutInjectApp.init()).rejects.toMatchObject({
      name: "ProviderRegistrationError",
      message: expect.stringContaining("Function.length"),
    });
  } finally {
    await optionalWithoutInjectApp.close();
  }

  // Explicit optional dependency in inject allows TS optional param cleanly
  const optionalWithInjectApp = createApp({
    providers: [
      {
        provide: OUT,
        inject: [{ token: OPT, optional: true }],
        useFactory: (opt?: string) => opt ?? "from-optional",
      },
    ],
  });
  try {
    await optionalWithInjectApp.init();
    expect(optionalWithInjectApp.get(OUT)).toBe("from-optional");
  } finally {
    await optionalWithInjectApp.close();
  }
});

test("zero-arg base classes omit @Injectable while default/destructured/rest params still require metadata", async () => {
  class EmptyRepo {
    find() {
      return "ok";
    }
  }
  class ExplicitEmptyCtor {
    // constructor(x)
    readonly label = "constructor(y)";
    constructor(/* comment only */) {}
    helper() {
      return {
        constructor(a: number) {
          return a;
        },
      };
    }
  }
  class WithDefault {
    constructor(readonly value = 1) {}
  }
  class WithDestructured {
    constructor({ a }: { a?: number } = {}) {
      void a;
    }
  }
  class WithRest {
    constructor(...args: unknown[]) {
      void args;
    }
  }

  const app = createApp(defineModule({ providers: [EmptyRepo, ExplicitEmptyCtor] }));
  await app.init();
  expect(app.get(EmptyRepo).find()).toBe("ok");
  expect(app.get(ExplicitEmptyCtor).label).toBe("constructor(y)");
  await app.close();

  for (const Cls of [WithDefault, WithDestructured, WithRest]) {
    const failing = createApp(defineModule({ providers: [Cls] }));
    await expect(failing.init()).rejects.toBeInstanceOf(DependencyMetadataError);
    await failing.close();
  }
});

test("inject() records dynamic edges in graph() and blocks Singleton->Scoped (direct and via Transient)", async () => {
  const DEP = createToken<string>("dep");
  class Service {
    readonly dep = inject(DEP);
  }
  const okApp = createApp(
    defineModule({
      name: "Root",
      providers: [{ provide: DEP, useValue: "hello" }, Service],
    }),
  );
  await okApp.init();
  expect(okApp.get(Service).dep).toBe("hello");
  const edges = okApp.graph().edges;
  expect(edges.some((e) => e.from === "Root.Service" && e.to === "Root.dep")).toBe(true);
  await okApp.close();

  const SCOPED = createToken<object>("scoped");
  class DirectBad {
    readonly scoped = inject(SCOPED);
  }
  const directApp = createApp(
    defineModule({
      name: "Root",
      providers: [{ provide: SCOPED, scope: "scoped", useFactory: () => ({}) }, DirectBad],
    }),
  );
  let directErr: unknown;
  try {
    await directApp.init();
  } catch (err) {
    directErr = err;
  } finally {
    await directApp.close();
  }
  expect(directErr).toBeInstanceOf(ProviderCreationError);
  expect((directErr as ProviderCreationError).cause).toBeInstanceOf(ScopeViolationError);

  const TRANSIENT = createToken<object>("transient");
  class IndirectBad {
    static inject = [TRANSIENT];
    constructor(readonly child: object) {}
  }
  class TransientHolder {
    readonly scoped = inject(SCOPED);
  }
  const indirectApp = createApp(
    defineModule({
      name: "Root",
      providers: [
        { provide: SCOPED, scope: "scoped", useFactory: () => ({}) },
        { provide: TRANSIENT, scope: "transient", useClass: TransientHolder },
        IndirectBad,
      ],
    }),
  );
  let indirectErr: unknown;
  try {
    await indirectApp.init();
  } catch (err) {
    indirectErr = err;
  } finally {
    await indirectApp.close();
  }
  expect(indirectErr).toBeInstanceOf(ProviderCreationError);
  expect((indirectErr as ProviderCreationError).cause).toBeInstanceOf(ScopeViolationError);
});

test("Config supports 5-segment typed paths and select/selectOrThrow", () => {
  interface DeepConfig {
    a: {
      b: { c: { d: { e: number; zero: number; empty: string; flag: boolean; missing?: string } } };
    };
    deep?: { l1?: { l2: { l3: { l4: { l5: string } } } } };
  }
  const config = new Config<DeepConfig>({
    a: { b: { c: { d: { e: 42, zero: 0, empty: "", flag: false } } } },
  });
  expect(config.get("a.b.c.d.e")).toBe(42);
  expect(config.getOrThrow("a.b.c.d.e")).toBe(42);
  expect(config.getOrThrow("a.b.c.d.zero")).toBe(0);
  expect(config.getOrThrow("a.b.c.d.empty")).toBe("");
  expect(config.getOrThrow("a.b.c.d.flag")).toBe(false);
  expect(config.get("a.b.c.d.missing")).toBeUndefined();
  expect(() => config.getOrThrow("a.b.c.d.missing")).toThrow(/a\.b\.c\.d\.missing/);

  expect(config.select((v) => v.deep?.l1?.l2.l3.l4.l5)).toBeUndefined();
  expect(config.selectOrThrow((v) => v.a.b.c.d.flag, "flag")).toBe(false);
  expect(config.selectOrThrow((v) => v.a.b.c.d.zero, "zero")).toBe(0);
  expect(config.selectOrThrow((v) => v.a.b.c.d.empty, "empty")).toBe("");
  expect(() => config.selectOrThrow((v) => v.deep?.l1?.l2.l3.l4.l5, "deep.l5")).toThrow(/deep\.l5/);
});

test("derived zero-arg classes omit @Injectable and inject(token, { optional: true }) handles missing/private tokens", async () => {
  const REQUIRED = createToken<string>("required");
  const OPTIONAL_MISSING = createToken<string>("optional-missing");
  const OPTIONAL_PRIVATE = createToken<string>("optional-private");

  class BaseService {
    readonly required = inject(REQUIRED);
  }
  class DerivedService extends BaseService {
    readonly missing = inject(OPTIONAL_MISSING, { optional: true });
    readonly hidden = inject(OPTIONAL_PRIVATE, { optional: true });
    readonly present = inject(REQUIRED, { optional: true });
  }
  class BaseWithParam {
    constructor(readonly prefix: string) {}
  }
  class ExplicitZeroArgDerived extends BaseWithParam {
    constructor() {
      super(inject(REQUIRED));
    }
  }

  const PrivateMod = defineModule({
    name: "PrivateMod",
    providers: [{ provide: OPTIONAL_PRIVATE, useValue: "secret" }],
  });

  const app = createApp(
    defineModule({
      name: "Root",
      imports: [PrivateMod],
      providers: [{ provide: REQUIRED, useValue: "bound" }, DerivedService, ExplicitZeroArgDerived],
    }),
  );
  await app.init();
  try {
    const derived = app.get(DerivedService);
    expect(derived.required).toBe("bound");
    expect(derived.present).toBe("bound");
    expect(derived.missing).toBeUndefined();
    expect(derived.hidden).toBeUndefined();
    expect(app.get(ExplicitZeroArgDerived).prefix).toBe("bound");
  } finally {
    await app.close();
  }

  // Implicit constructor subclass extending a base class with constructor args must still fail fast
  class UnsafeDerived extends BaseWithParam {}
  const badApp = createApp(defineModule({ providers: [UnsafeDerived] }));
  await expect(badApp.init()).rejects.toBeInstanceOf(DependencyMetadataError);
  await badApp.close();
});

test("AOT --no-compile-function-source compatibility: [native code] Function.toString still resolves zero-arg classes and rejects required-arg classes", async () => {
  const TOKEN = createToken<string>("aot-token");
  class AotBase {
    readonly val = inject(TOKEN);
  }
  class AotDerived extends AotBase {}
  class AotNeedsDep {
    constructor(readonly dep: string) {}
  }

  const origToString = Function.prototype.toString;
  Function.prototype.toString = function (this: Function) {
    if (this === AotBase || this === AotDerived || this === AotNeedsDep) {
      return `function ${this.name}() {\n    [native code]\n}`;
    }
    return origToString.call(this);
  };
  try {
    const app = createApp(
      defineModule({
        name: "AotRoot",
        providers: [{ provide: TOKEN, useValue: "aot-ok" }, AotDerived],
      }),
    );
    await app.init();
    expect(app.get(AotDerived).val).toBe("aot-ok");
    await app.close();

    const bad = createApp(defineModule({ providers: [AotNeedsDep] }));
    await expect(bad.init()).rejects.toBeInstanceOf(DependencyMetadataError);
    await bad.close();
  } finally {
    Function.prototype.toString = origToString;
  }
});
