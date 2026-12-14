import { expect, test } from "bun:test";
import {
  ApplicationStateError,
  createApp,
  createToken,
  defineModule,
  findClassProviderModules,
  indexClassProviderModules,
  MODULES,
  ModuleDefinitionError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderNotReadyError,
  ScopeViolationError,
  type ModuleRegistry,
} from "../index.ts";

test("module refs resolve private providers in their own visibility context", async () => {
  const PRIVATE = createToken<string>("private");
  const feature = defineModule({
    name: "Feature",
    providers: [
      { provide: PRIVATE, useValue: "private" },
      { provide: "service", inject: [PRIVATE], useFactory: (value: string) => value },
    ],
  });
  const app = createApp({ name: "Root", imports: [feature] });
  await app.init();
  const ref = app.module(feature);
  expect(ref.name).toBe("Feature");
  expect(await ref.resolve("service")).toBe("private");
  expect(await ref.resolve(PRIVATE)).toBe("private");
  expect(await ref.resolve(PRIVATE)).toBe("private");
  await expect(ref.resolve("missing")).rejects.toBeInstanceOf(ProviderNotFoundError);
  await expect(app.resolve(PRIVATE)).rejects.toBeInstanceOf(ProviderNotExportedError);
  await app.close();
  expect(() => app.module(feature)).toThrow(ApplicationStateError);
});

test("unknown modules, inactive states and scoped providers are rejected", async () => {
  const SCOPED = createToken<object>("scoped");
  const feature = defineModule({
    name: "Feature",
    providers: [{ provide: SCOPED, scope: "scoped", useFactory: () => ({}) }],
  });
  const app = createApp({ name: "Root", imports: [feature] });
  expect(() => app.module(feature)).toThrow(ApplicationStateError);
  await app.init();
  expect(() => app.module(defineModule({ name: "Absent" }))).toThrow(ModuleDefinitionError);
  await expect(app.module(feature).resolve(SCOPED)).rejects.toBeInstanceOf(ScopeViolationError);
  await app.close();
});

test("MODULES exposes module refs and module-bound scopes to framework providers", async () => {
  const PRIVATE = createToken<object>("private");
  const feature = defineModule({
    name: "Feature",
    providers: [{ provide: PRIVATE, scope: "scoped", useFactory: () => ({ ok: true }) }],
  });
  const app = createApp({
    name: "Root",
    imports: [feature],
    providers: [
      {
        provide: "registry",
        inject: [MODULES],
        useFactory: (registry: ModuleRegistry) => registry,
      },
    ],
  });
  await app.init();
  const registry = app.get("registry") as ModuleRegistry;
  const ref = registry.module(feature);
  expect(ref.name).toBe("Feature");
  const scope = ref.createScope("request");
  expect(await scope.resolve(PRIVATE)).toEqual({ ok: true });
  await scope.dispose();
  await app.close();
  expect(() => registry.module(feature)).toThrow(ApplicationStateError);
});

test("class discovery lists actual declarations, not instances, aliases or re-exports", async () => {
  let constructions = 0;
  class Original {
    constructor() {
      constructions++;
    }
  }
  class Replacement extends Original {}
  const privateToken = createToken("private");
  const feature = defineModule({
    name: "Feature",
    providers: [
      { provide: privateToken, useClass: Original, inject: [], eager: false },
      { provide: "scoped", useClass: Original, inject: [], scope: "scoped" },
      { provide: "removed", useClass: Original, inject: [], scope: "transient" },
      { provide: "alias", useAlias: privateToken },
      { provide: "factory", useFactory: () => Original },
      { provide: "value", useValue: Original },
    ],
    exports: ["scoped"],
  });
  const bridge = defineModule({ imports: [feature], exports: [feature] });
  const root = defineModule({
    imports: [bridge, feature],
    providers: [
      {
        provide: "discovery",
        inject: [MODULES],
        useFactory: (modules: ModuleRegistry) => modules.classProviders(),
      },
    ],
  });
  const overrides = [
    { provide: privateToken, useClass: Replacement, inject: [], eager: false },
    { provide: "removed", useValue: 0 },
  ];
  const first = createApp(root, { overrides }),
    second = createApp(root);
  try {
    await Promise.all([first.init(), second.init()]);
    const descriptors = first.get<ReturnType<ModuleRegistry["classProviders"]>>("discovery");
    expect(descriptors).toEqual([
      { module: feature, token: privateToken, ctor: Replacement },
      { module: feature, token: "scoped", ctor: Original },
    ]);
    expect(descriptors[0]!.module).toBe(feature);
    expect(descriptors[0]!.ctor.prototype).toBe(Replacement.prototype);
    expect(Object.isFrozen(descriptors)).toBe(true);
    expect(descriptors.every(Object.isFrozen)).toBe(true);
    expect(
      second
        .get(MODULES)
        .classProviders()
        .map(({ token, ctor }) => [token, ctor]),
    ).toEqual([
      [privateToken, Original],
      ["scoped", Original],
      ["removed", Original],
    ]);
    expect(constructions).toBe(0);
    const registry = first.get(MODULES);
    await first.close();
    expect(() => registry.classProviders()).toThrow(ApplicationStateError);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("module ref synchronous get rejects while async creation is in flight", async () => {
  const gate = Promise.withResolvers<void>();
  const ASYNC = createToken<object>("async");
  const feature = defineModule({
    name: "Feature",
    providers: [
      {
        provide: ASYNC,
        eager: false,
        useFactory: async () => {
          await gate.promise;
          return {};
        },
      },
    ],
  });
  const app = createApp({ name: "Root", imports: [feature] });
  await app.init();
  const ref = app.module(feature);
  const pending = ref.resolve(ASYNC);
  expect(() => ref.get(ASYNC)).toThrow(ProviderNotReadyError);
  gate.resolve();
  await pending;
  await app.close();
});

test("module refs can create lazy singletons", async () => {
  let calls = 0;
  const LAZY = createToken<object>("lazy");
  const feature = defineModule({
    name: "Feature",
    providers: [{ provide: LAZY, eager: false, useFactory: () => ({ call: ++calls }) }],
  });
  const app = createApp({ name: "Root", imports: [feature] });
  await app.init();
  expect(calls).toBe(0);
  expect(await app.module(feature).resolve(LAZY)).toMatchObject({ call: 1 });
  expect(calls).toBe(1);
  await app.close();
});

test("findClassProviderModules and indexClassProviderModules resolve owning modules across the graph", async () => {
  class UniqueController {}
  class SharedService {}
  class CustomFilter {}
  const FILTER_A = createToken<CustomFilter>("filter-a");
  const FILTER_B = createToken<CustomFilter>("filter-b");
  const VALUE_TOKEN = createToken<number>("value");
  const modA = defineModule({
    name: "ModA",
    providers: [
      { provide: UniqueController, useClass: UniqueController, inject: [] },
      { provide: SharedService, useClass: SharedService, inject: [] },
      { provide: FILTER_A, useClass: CustomFilter, inject: [] },
      { provide: FILTER_B, useClass: CustomFilter, inject: [] },
      { provide: VALUE_TOKEN, useValue: 1 },
    ],
  });
  const modB = defineModule({
    name: "ModB",
    providers: [{ provide: SharedService, useClass: SharedService, inject: [] }],
  });
  const app = createApp({ name: "Root", imports: [modA, modB] });
  await app.init();
  try {
    const registry = app.get(MODULES);
    const descriptors = registry.classProviders();

    expect(findClassProviderModules(registry, UniqueController)).toEqual([modA]);
    expect(findClassProviderModules(descriptors, SharedService)).toEqual([modA, modB]);
    expect(findClassProviderModules(registry, VALUE_TOKEN)).toEqual([]);
    expect(findClassProviderModules(registry, CustomFilter)).toEqual([]);
    // matchConstructor: true 同时按构造函数匹配并去重同一模块内的多条绑定。
    const byCtor = findClassProviderModules(descriptors, CustomFilter, { matchConstructor: true });
    expect(byCtor).toEqual([modA]);
    expect(Object.isFrozen(byCtor)).toBe(true);

    const indexed = indexClassProviderModules(registry);
    expect(indexed.get(UniqueController)).toEqual([modA]);
    expect(indexed.get(SharedService)).toEqual([modA, modB]);
    expect(indexed.get(FILTER_A)).toEqual([modA]);
    expect(indexed.get(VALUE_TOKEN)).toBeUndefined();
    expect(Object.isFrozen(indexed.get(SharedService))).toBe(true);
    expect(indexClassProviderModules(descriptors).get(SharedService)).toEqual([modA, modB]);
  } finally {
    await app.close();
  }
});
