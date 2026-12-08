import { expect, test } from "bun:test";
import {
  createApp,
  defineModule,
  MODULE_METADATA,
  Module,
  ModuleDefinitionError,
  readModuleDefinition,
  type ModuleClass,
} from "../index.ts";

class Repository {
  static readonly inject = [] as const;
}
class Service {
  static readonly inject = [Repository] as const;
  constructor(readonly repository: Repository) {}
}

@Module({
  providers: [Repository, Service],
  exports: [Service],
})
class FeatureModule {}

@Module({ imports: [FeatureModule], exports: [FeatureModule] })
class FacadeModule {}

@Module({
  imports: [FacadeModule],
  providers: [
    { provide: "consumer", inject: [Service], useFactory: (service: Service) => service },
  ],
})
class RootModule {}

test("@Module classes are module definitions with identity, imports and re-exports", async () => {
  const app = createApp(RootModule);
  try {
    await app.init();
    const service = app.get<Service>("consumer");
    expect(service).toBeInstanceOf(Service);
    expect(app.module(FeatureModule).get(Service)).toBe(service);
    expect(
      app
        .graph()
        .modules.map((module) => module.name)
        .filter((name) => name !== "Core"),
    ).toEqual(["FeatureModule", "FacadeModule", "RootModule"]);
  } finally {
    await app.close();
  }
});

test("@Module exposes static module fields and metadata", () => {
  expect(typeof MODULE_METADATA).toBe("symbol");
  expect(MODULE_METADATA.description).toBe("sunx:module");
  expect(FeatureModule.name).toBe("FeatureModule");
  expect(readModuleDefinition(FeatureModule).providers).toEqual([Repository, Service]);
  expect(readModuleDefinition(FeatureModule).exports).toEqual([Service]);
  expect(readModuleDefinition(FeatureModule).imports).toBeUndefined();
  expect(readModuleDefinition(FacadeModule).imports).toEqual([FeatureModule]);
  const typed: ModuleClass = FeatureModule;
  expect(typed).toBe(FeatureModule);
});

test("@Module classes combine with defineModule and dedupe by class identity", async () => {
  const wrapper = defineModule({ name: "Wrapper", imports: [FeatureModule, FeatureModule] });
  const app = createApp({ name: "Root", imports: [wrapper] });
  try {
    await app.init();
    expect(app.module(FeatureModule).get(Service)).toBeInstanceOf(Service);
    expect(
      app
        .graph()
        .modules.map((module) => module.name)
        .filter((name) => name !== "Core"),
    ).toEqual(["FeatureModule", "Wrapper", "Root"]);
  } finally {
    await app.close();
  }
});

test("@Module rejects invalid options and double decoration", () => {
  expect(() => Module({ providers: {} as never })).toThrow(ModuleDefinitionError);
  @Module()
  class AlreadyDecorated {}
  expect(() => Module({})(AlreadyDecorated, {} as ClassDecoratorContext)).toThrow(
    /already decorated/,
  );
});

test("dynamic modules can merge an @Module class as their base", async () => {
  const dynamic = {
    module: FeatureModule,
    providers: [{ provide: "dynamic", useValue: 42 }],
    exports: ["dynamic"],
  } as const;
  const app = createApp({ name: "Root", imports: [dynamic] });
  try {
    await app.init();
    expect(app.module(dynamic).get<number>("dynamic")).toBe(42);
    expect(app.module(dynamic).get(Service)).toBeInstanceOf(Service);
  } finally {
    await app.close();
  }
});
