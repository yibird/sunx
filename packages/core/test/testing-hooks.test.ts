import { describe, expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  inject,
  Injectable,
  Module,
  ModuleDefinitionError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  type DynamicModule,
} from "../index.ts";

describe("ApplicationOptions.moduleOverrides", () => {
  test("swaps @Module class and preserves parent re-export", async () => {
    const DB = createToken<{ kind: string }>("test:db");

    @Module({
      providers: [{ provide: DB, useValue: { kind: "real" } }],
      exports: [DB],
    })
    class RealDbModule {}

    @Module({
      providers: [{ provide: DB, useValue: { kind: "memory" } }],
      exports: [DB],
    })
    class MemDbModule {}

    @Injectable(DB)
    class Repo {
      constructor(readonly db: { kind: string }) {}
    }

    @Module({
      imports: [RealDbModule],
      providers: [Repo],
      exports: [Repo, RealDbModule],
    })
    class AppModule {}

    await using app = createApp(AppModule, {
      moduleOverrides: [{ target: RealDbModule, replacement: MemDbModule }],
    });
    await app.init();

    expect(app.get(Repo).db).toEqual({ kind: "memory" });
    expect(app.get(DB)).toEqual({ kind: "memory" });
    expect(app.module(RealDbModule).get(DB)).toEqual({ kind: "memory" });
  });

  test("swaps defineModule object and DynamicModule by exact ref or base module", async () => {
    const CFG = createToken<string>("test:cfg");
    const BaseDynamic = defineModule({ name: "BaseDynamic" });
    const makeDynamic = (val: string): DynamicModule => ({
      module: BaseDynamic,
      providers: [{ provide: CFG, useValue: val }],
      exports: [CFG],
    });
    const exactDyn = makeDynamic("exact-real");
    const baseDyn = makeDynamic("base-real");
    const fakeMod = defineModule({
      name: "FakeMod",
      providers: [{ provide: CFG, useValue: "fake" }],
      exports: [CFG],
    });

    const app1 = createApp(
      defineModule({ name: "Root1", imports: [exactDyn], exports: [exactDyn] }),
      { moduleOverrides: [{ target: exactDyn, replacement: fakeMod }] },
    );
    await app1.init();
    expect(app1.get(CFG)).toBe("fake");
    await app1.close();

    const app2 = createApp(
      defineModule({ name: "Root2", imports: [baseDyn], exports: [baseDyn] }),
      { moduleOverrides: [{ target: BaseDynamic, replacement: fakeMod }] },
    );
    await app2.init();
    expect(app2.get(CFG)).toBe("fake");
    await app2.close();
  });

  test("rejects unused, duplicate, or self-targeting moduleOverrides", async () => {
    const A = defineModule({ name: "A" });
    const B = defineModule({ name: "B" });
    const C = defineModule({ name: "C" });

    const unused = createApp(A, {
      moduleOverrides: [{ target: B, replacement: C }],
    });
    await expect(unused.init()).rejects.toThrow(ModuleDefinitionError);
    await unused.close();

    const dup = createApp(A, {
      moduleOverrides: [
        { target: B, replacement: C },
        { target: B, replacement: A },
      ],
    });
    await expect(dup.init()).rejects.toThrow(ModuleDefinitionError);
    await dup.close();

    const same = createApp(A, {
      moduleOverrides: [{ target: A, replacement: A }],
    });
    await expect(same.init()).rejects.toThrow(ModuleDefinitionError);
    await same.close();
  });
});

describe("ApplicationOptions.mocker", () => {
  test("mocks missing constructor, factory, inject(), and app.get() tokens as singletons", async () => {
    const MISSING_A = createToken<{ id: string }>("test:missing-a");
    const MISSING_B = createToken<{ id: string }>("test:missing-b");
    const OPTIONAL_C = createToken<string>("test:optional-c");
    const FACTORY_OUT = createToken<{ a: { id: string }; opt: string | undefined }>("test:out");
    const calls = new Map<unknown, number>();

    @Injectable(MISSING_A)
    class Consumer {
      readonly b = inject(MISSING_B);
      constructor(readonly a: { id: string }) {}
    }

    const Root = defineModule({
      name: "Root",
      providers: [
        Consumer,
        {
          provide: FACTORY_OUT,
          inject: [MISSING_A, { token: OPTIONAL_C, optional: true }] as const,
          useFactory: (a, opt) => ({ a, opt }),
        },
      ],
    });

    await using app = createApp(Root, {
      mocker: (token) => {
        calls.set(token, (calls.get(token) ?? 0) + 1);
        if (token === MISSING_A) return { id: "mock-a" };
        if (token === MISSING_B) return { id: "mock-b" };
        return undefined;
      },
    });
    await app.init();

    const consumer = app.get(Consumer);
    expect(consumer.a).toEqual({ id: "mock-a" });
    expect(consumer.b).toEqual({ id: "mock-b" });
    // Cached as singleton across constructor, factory, and direct app.get()
    expect(app.get(MISSING_A)).toBe(consumer.a);
    expect(app.get(FACTORY_OUT).a).toBe(consumer.a);
    expect(app.get(FACTORY_OUT).opt).toBeUndefined();
    expect(calls.get(MISSING_A)).toBe(1);
    expect(calls.get(MISSING_B)).toBe(1);
    expect(calls.has(OPTIONAL_C)).toBe(false);
    expect(() => app.get(OPTIONAL_C)).toThrow(ProviderNotFoundError);
  });

  test("does not bypass ProviderNotExportedError for private providers", async () => {
    const SECRET = createToken<string>("test:secret");
    const Child = defineModule({
      name: "Child",
      providers: [{ provide: SECRET, useValue: "hidden" }],
    });

    @Injectable(SECRET)
    class Reader {
      constructor(readonly secret: string) {}
    }

    const Root = defineModule({
      name: "Root",
      imports: [Child],
      providers: [Reader],
    });

    const app = createApp(Root, {
      mocker: () => "leaked",
    });
    await expect(app.init()).rejects.toThrow(ProviderNotExportedError);
    await app.close();
  });
});
