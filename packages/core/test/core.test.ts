import { describe, expect, test } from "bun:test";
import {
  AppError,
  CircularDependencyError,
  createApp,
  createToken,
  defineModule,
  DependencyMetadataError,
  ModuleCircularDependencyError,
  ProviderNotExportedError,
  ProviderNotFoundError,
} from "../index.ts";

const metadataKey = Symbol.for("sunx:deps");
function dependencies(type: Function, tokens: readonly unknown[]) {
  Object.defineProperty(type, metadataKey, {
    value: () => ({
      version: 1,
      dependencies: tokens.map((token, index) => ({ kind: "token", token, index })),
    }),
  });
}
function emptyMetadata(type: Function) {
  Object.defineProperty(type, metadataKey, { value: () => ({ version: 1, dependencies: [] }) });
}

describe("@sunxjs/core", () => {
  test("exposes AppError as the base class for provider errors", () => {
    const error = new ProviderNotFoundError("Service", "Root");
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(ProviderNotFoundError);
    expect(error.name).toBe("ProviderNotFoundError");
  });

  test("resolves constructor dependencies and reuses a singleton only in its application", async () => {
    class Repository {}
    class Service {
      constructor(readonly repository: Repository) {}
    }
    emptyMetadata(Repository);
    dependencies(Service, [Repository]);
    const feature = defineModule({ providers: [Repository, Service], exports: [Service] });
    const root = defineModule({ imports: [feature] });
    const first = createApp(root);
    const second = createApp(root);

    await Promise.all([first.init(), second.init()]);
    const one = await first.resolve(Service);
    const two = await first.resolve(Service);
    const other = await second.resolve(Service);

    expect(one).toBe(two);
    expect(one).not.toBe(other);
    expect(one.repository).toBeInstanceOf(Repository);
    await Promise.all([first.close(), first.close(), second.close()]);
  });

  test("creates eager singletons during init and shares aliases with their target", async () => {
    const VALUE = createToken<object>("value");
    const ALIAS = createToken<object>("alias");
    const value = { source: "external" };
    let created = 0;
    const app = createApp(
      defineModule({
        providers: [
          { provide: VALUE, useValue: value },
          { provide: ALIAS, useAlias: VALUE },
          {
            provide: "service",
            useFactory: () => {
              created++;
              return {};
            },
          },
        ],
      }),
    );
    await app.init();
    expect(created).toBe(1);
    expect(await app.resolve(ALIAS)).toBe(value);
    expect(await app.resolve("service")).toBe(await app.resolve("service"));
    await app.close();
  });

  test("resolves value, alias, and explicit factory dependencies", async () => {
    const VALUE = createToken<string>("value");
    const ALIAS = createToken<string>("alias");
    const RESULT = createToken<string>("result");
    const app = createApp(
      defineModule({
        providers: [
          { provide: VALUE, useValue: "ok" },
          { provide: ALIAS, useAlias: VALUE },
          { provide: RESULT, inject: [ALIAS], useFactory: (value: string) => `${value}!` },
        ],
      }),
    );
    await app.init();
    expect(await app.resolve(ALIAS)).toBe("ok");
    expect(await app.resolve(RESULT)).toBe("ok!");
    await app.close();
  });

  test("resolves module imports/exports and rejects private dependencies", async () => {
    const PRIVATE = createToken<number>("private");
    const Service = class Service {
      constructor(readonly value: number) {}
    };
    dependencies(Service, [PRIVATE]);
    const feature = defineModule({
      providers: [{ provide: PRIVATE, useValue: 42 }, Service],
      exports: [Service],
    });
    const app = createApp(defineModule({ imports: [feature] }));
    await app.init();
    expect(await app.resolve(Service)).toMatchObject({ value: 42 });
    await expect(app.resolve(PRIVATE)).rejects.toBeInstanceOf(ProviderNotExportedError);
    await app.close();

    const badExport = createApp(
      defineModule({
        providers: [{ provide: PRIVATE, useValue: 42 }],
        exports: [createToken("absent")],
      }),
    );
    await expect(badExport.init()).rejects.toThrow("can only export tokens");
  });

  test("rejects provider and module cycles", async () => {
    const A = class A {
      constructor(readonly b: unknown) {}
    };
    const B = class B {
      constructor(readonly a: unknown) {}
    };
    dependencies(A, [B]);
    dependencies(B, [A]);
    const cycle = createApp(defineModule({ providers: [A, B] }));
    await expect(cycle.init()).rejects.toBeInstanceOf(CircularDependencyError);

    const aModule: { imports?: readonly object[]; name: string } = { name: "A" };
    const bModule = defineModule({ name: "B", imports: [aModule as never] });
    aModule.imports = [bModule];
    await expect(createApp(aModule as never).init()).rejects.toBeInstanceOf(
      ModuleCircularDependencyError,
    );
  });

  test("reports missing, invalid, and unresolved metadata", async () => {
    class NoMetadata {
      constructor(readonly value: string) {}
    }
    const missing = createApp(defineModule({ providers: [NoMetadata] }));
    await expect(missing.init()).rejects.toBeInstanceOf(DependencyMetadataError);

    class Invalid {}
    Object.defineProperty(Invalid, metadataKey, {
      value: () => ({ version: 9, dependencies: [] }),
    });
    const invalid = createApp(defineModule({ providers: [Invalid] }));
    await expect(invalid.init()).rejects.toThrow("Unsupported constructor metadata version");

    class Unresolved {}
    Object.defineProperty(Unresolved, metadataKey, {
      value: () => ({
        version: 1,
        dependencies: [{ kind: "unresolved", index: 0, typeName: "Port", reason: "interface" }],
      }),
    });
    const unresolved = createApp(defineModule({ providers: [Unresolved] }));
    await expect(unresolved.init()).rejects.toThrow("interface");
  });
});
