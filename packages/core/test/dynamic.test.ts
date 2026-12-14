import { expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  type DynamicModule,
  type ModuleDefinition,
} from "../index.ts";

const CONFIG = createToken<string>("config");

function databaseForRoot(url: string): DynamicModule {
  const base = defineModule({
    name: "Database",
    providers: [{ provide: "client", inject: [CONFIG], useFactory: (url: string) => ({ url }) }],
    exports: ["client"],
  });
  return { module: base, providers: [{ provide: CONFIG, useValue: url }] };
}

test("dynamic modules merge base providers, exports and injected configuration", async () => {
  const dynamic = databaseForRoot("postgres://primary");
  const app = createApp({ imports: [dynamic] });
  await app.init();
  expect(await app.resolve("client")).toEqual({ url: "postgres://primary" });
  expect(app.module(dynamic).name).toBe("Database");
  await app.close();
});

test("the same dynamic object is compiled once; distinct instances stay separate", async () => {
  const shared = databaseForRoot("shared");
  const consumer = (name: string, definition: ModuleDefinition) =>
    defineModule({
      name,
      imports: [definition],
      providers: [{ provide: name, useAlias: "client" }],
      exports: [name],
    });

  const deduped = createApp({ imports: [consumer("left", shared), consumer("right", shared)] });
  await deduped.init();
  const left = await deduped.resolve("left");
  expect(await deduped.resolve("right")).toBe(left);
  await deduped.close();

  const first = databaseForRoot("first");
  const second = databaseForRoot("second");
  const separate = createApp({ imports: [consumer("first", first), consumer("second", second)] });
  await separate.init();
  expect(await separate.resolve("first")).toEqual({ url: "first" });
  expect(await separate.resolve("second")).toEqual({ url: "second" });
  await separate.close();
});

test("rootToken rejects separate registrations across private branches, not repeated imports or independent apps", async () => {
  const shared: DynamicModule = { module: {}, rootToken: CONFIG };
  for (let i = 0; i < 2; i++) {
    const app = createApp({ imports: [{ imports: [shared] }, { imports: [shared] }] });
    await app.init();
    await app.close();
  }
  const duplicate = createApp({ imports: [{ imports: [shared] }, { imports: [{ ...shared }] }] });
  try {
    await expect(duplicate.init()).rejects.toThrow(/Duplicate forRoot registration/);
  } finally {
    await duplicate.close();
  }
});

test("module references use the dynamic definition identity, not the base definition", async () => {
  const dynamic = databaseForRoot("identity");
  const app = createApp({ name: "Root", imports: [dynamic] });
  await app.init();
  expect(await app.module(dynamic).resolve("client")).toEqual({ url: "identity" });
  expect(() => app.module(dynamic.module)).toThrow("not part of this application");
  await app.close();
});

test("dynamic modules reject nested bases and duplicate provider tokens", async () => {
  const nested = { module: { module: defineModule({ name: "Base" }) } };
  const invalidNested = createApp({ imports: [nested as never] });
  await expect(invalidNested.init()).rejects.toMatchObject({
    name: "ModuleDefinitionError",
    message: expect.stringContaining("module definition or an @Module class"),
  });
  await invalidNested.close();

  const base = defineModule({ name: "Base", providers: [{ provide: "value", useValue: 1 }] });
  const duplicate = createApp({
    imports: [{ module: base, providers: [{ provide: "value", useValue: 2 }] } as DynamicModule],
  });
  await expect(duplicate.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringContaining("Duplicate token"),
  });
  await duplicate.close();
});

test("dynamic module field arrays are validated on both base and instance", async () => {
  const base = defineModule({ name: "Base" });
  const badBase = createApp({
    imports: [{ module: { ...base, providers: "service" } as never } as DynamicModule],
  });
  await expect(badBase.init()).rejects.toMatchObject({
    name: "ModuleDefinitionError",
    message: expect.stringContaining("providers array"),
  });
  await badBase.close();

  const badDynamic = createApp({ imports: [{ module: base, imports: {} } as never] });
  await expect(badDynamic.init()).rejects.toMatchObject({
    name: "ModuleDefinitionError",
    message: expect.stringContaining("imports array"),
  });
  await badDynamic.close();
});
