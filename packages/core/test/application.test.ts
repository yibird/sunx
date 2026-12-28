import { expect, test } from "bun:test";
import {
  ApplicationStateError,
  createApp,
  createToken,
  defineModule,
  DEPENDENCIES_METADATA,
  type DiagnosticEvent,
} from "../index.ts";

function metadata(type: Function) {
  Object.defineProperty(type, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [] }),
  });
}

test("controls state transitions and only resolves while active", async () => {
  const app = createApp({ providers: [{ provide: "answer", useValue: 42 }] });
  expect(app.state).toBe("created");
  await expect(app.resolve("answer")).rejects.toBeInstanceOf(ApplicationStateError);
  expect(() => app.createScope()).toThrow(ApplicationStateError);
  expect(() => app.graph()).toThrow(ApplicationStateError);
  await expect(app.start()).rejects.toBeInstanceOf(ApplicationStateError);
  await expect(app.stop()).rejects.toBeInstanceOf(ApplicationStateError);

  await app.init();
  expect(app.state).toBe("initialized");
  await expect(app.init()).rejects.toBeInstanceOf(ApplicationStateError);
  expect(await app.resolve("answer")).toBe(42);

  await app.start();
  expect(app.state).toBe("running");
  await expect(app.start()).rejects.toBeInstanceOf(ApplicationStateError);
  await app.stop();
  expect(app.state).toBe("stopped");
  await expect(app.resolve("answer")).rejects.toBeInstanceOf(ApplicationStateError);
  await expect(app.stop()).rejects.toBeInstanceOf(ApplicationStateError);

  await app.close();
  expect(app.state).toBe("stopped");
  expect(() => app.createScope()).toThrow(ApplicationStateError);
  await expect(app.init()).rejects.toBeInstanceOf(ApplicationStateError);
});

test("close before init does not read the module definition", async () => {
  const cause = new Error("cannot read imports");
  const definition = {
    get imports(): never {
      throw cause;
    },
  };
  const unused = createApp(definition);
  await unused.close();
  expect(unused.state).toBe("stopped");

  const broken = createApp(definition);
  try {
    await expect(broken.init()).rejects.toMatchObject({ name: "AppError", cause });
    expect(broken.state).toBe("failed");
    await expect(broken.resolve("port")).rejects.toBeInstanceOf(ApplicationStateError);
    await expect(broken.init()).rejects.toBeInstanceOf(ApplicationStateError);
  } finally {
    await broken.close();
  }
  expect(broken.state).toBe("stopped");
});

test("creation failures keep the original cause and provider path", async () => {
  const cause = new RangeError("invalid configuration");
  class Store {
    constructor() {
      throw cause;
    }
  }
  metadata(Store);
  const app = createApp({ name: "App", providers: [Store, { provide: "api", useAlias: Store }] });
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "ProviderCreationError",
      providerPath: ["App.Store"],
      cause,
    });
  } finally {
    await app.close();
  }

  const TRANSIENT = createToken<object>("transient");
  const lazy = createApp({
    name: "App",
    providers: [
      {
        provide: TRANSIENT,
        scope: "transient",
        useFactory: () => {
          throw cause;
        },
      },
    ],
  });
  try {
    await lazy.init();
    await expect(lazy.createScope().resolve(TRANSIENT)).rejects.toMatchObject({
      name: "ProviderCreationError",
      providerPath: ["App.transient"],
      cause,
    });
  } finally {
    await lazy.close();
  }
});

test("overrides only affect the current application and validate their tokens", async () => {
  const value = { id: "real" };
  const fake = { id: "fake" };
  let fakeCalls = 0;
  const feature = defineModule({
    name: "Feature",
    providers: [
      { provide: "service", useValue: value },
      { provide: "count", useValue: 1 },
    ],
    exports: ["service", "count"],
  });
  const real = createApp(feature);
  const overridden = createApp(feature, {
    overrides: [
      { provide: "service", useValue: fake },
      {
        provide: "count",
        useFactory: () => {
          fakeCalls++;
          return 2;
        },
      },
    ],
  });
  try {
    await Promise.all([real.init(), overridden.init()]);
    expect(await real.resolve("service")).toBe(value);
    expect(await real.resolve("count")).toBe(1);
    expect(await overridden.resolve("service")).toBe(fake);
    expect(await overridden.resolve("count")).toBe(2);
    expect(fakeCalls).toBe(1);
  } finally {
    await Promise.all([real.close(), overridden.close()]);
  }

  const unknown = createApp(feature, { overrides: [{ provide: "absent", useValue: 1 }] });
  await expect(unknown.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringContaining("absent"),
  });
  await unknown.close();

  const duplicate = createApp(feature, {
    overrides: [
      { provide: "count", useValue: 2 },
      { provide: "count", useValue: 3 },
    ],
  });
  await expect(duplicate.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringContaining("Duplicate override"),
  });
  await duplicate.close();

  const invalid = createApp(feature, { overrides: [null as never] });
  await expect(invalid.init()).rejects.toMatchObject({ name: "ProviderRegistrationError" });
  await invalid.close();
});

test("reports module and instance diagnostics and isolates callback failures", async () => {
  const events: DiagnosticEvent[] = [];
  const app = createApp(
    { name: "App", providers: [{ provide: "resource", useFactory: () => ({}) }] },
    {
      diagnostics: (event) => {
        events.push(event);
      },
    },
  );
  await app.init();
  await app.start();
  await app.close();
  expect(events).toContainEqual({
    type: "application.state.changed",
    from: "created",
    to: "initializing",
  });
  expect(events).toContainEqual({
    type: "application.state.changed",
    from: "starting",
    to: "running",
  });
  expect(events).toContainEqual({
    type: "application.state.changed",
    from: "stopping",
    to: "stopped",
  });
  expect(events).toContainEqual({ type: "module.compiled", module: "App" });
  expect(events).toContainEqual({ type: "provider.instance.created", provider: "App.resource" });

  const resilient = createApp(
    { providers: [{ provide: "answer", useValue: 42 }] },
    {
      diagnostics: () => {
        throw new Error("diagnostics failed");
      },
    },
  );
  await resilient.init();
  expect(await resilient.resolve("answer")).toBe(42);
  await resilient.close();
});

test("diagnostics observe disposal and dispose failures", async () => {
  const events: DiagnosticEvent[] = [];
  const app = createApp(
    {
      name: "App",
      providers: [
        {
          provide: "bad",
          useFactory: () => ({
            dispose() {
              throw new Error("dispose failed");
            },
          }),
        },
      ],
    },
    {
      diagnostics: (event) => {
        events.push(event);
      },
    },
  );
  await app.init();
  await expect(app.close()).rejects.toBeInstanceOf(AggregateError);
  expect(events).toContainEqual({ type: "provider.instance.disposed", provider: "App.bad" });
  expect(events).toContainEqual({
    type: "lifecycle.hook.failed",
    hook: "dispose",
    provider: "App.bad",
    error: expect.any(Error),
  });
});

test("reports lifecycle hook failures through diagnostics", async () => {
  const events: DiagnosticEvent[] = [];
  class Broken {
    onModuleInit() {
      throw new Error("hook failed");
    }
  }
  metadata(Broken);
  const app = createApp(
    { name: "App", providers: [Broken] },
    {
      diagnostics: (event) => {
        events.push(event);
      },
    },
  );
  await expect(app.init()).rejects.toThrow("hook failed");
  expect(events).toContainEqual({
    type: "lifecycle.hook.failed",
    hook: "onModuleInit",
    provider: "App.Broken",
    error: expect.any(Error),
  });
  await app.close();
});

test("exposes a read-only dependency graph snapshot after init", async () => {
  const app = createApp({
    name: "Root",
    providers: [
      { provide: "a", useValue: 1 },
      { provide: "b", inject: ["a"], useFactory: (a: number) => a + 1 },
      { provide: "c", useAlias: "b" },
    ],
  });
  await app.init();
  const graph = app.graph();
  expect(graph.modules).toEqual([
    { name: "Root", imports: [] },
    { name: "Core", imports: [] },
  ]);
  expect(graph.providers).toEqual([
    { token: "a", module: "Root", scope: "singleton", kind: "value" },
    { token: "b", module: "Root", scope: "singleton", kind: "factory" },
    { token: "c", module: "Root", scope: "singleton", kind: "alias" },
    { token: "sunx:logger", module: "Core", scope: "singleton", kind: "value" },
    { token: "sunx:events", module: "Core", scope: "singleton", kind: "value" },
    { token: "Config", module: "Core", scope: "singleton", kind: "value" },
    { token: "sunx:modules", module: "Core", scope: "singleton", kind: "value" },
    { token: "sunx:application-lifecycle", module: "Core", scope: "singleton", kind: "value" },
  ]);
  expect(graph.edges).toEqual([
    { from: "Root.b", to: "Root.a" },
    { from: "Root.c", to: "Root.b" },
  ]);
  await app.close();
  expect(() => app.graph()).toThrow(ApplicationStateError);
});

test("the graph snapshot records module imports", async () => {
  const feature = defineModule({ name: "Feature", providers: [{ provide: "x", useValue: 1 }] });
  const app = createApp({ name: "Root", imports: [feature] });
  await app.init();
  expect(app.graph().modules).toEqual([
    { name: "Feature", imports: [] },
    { name: "Root", imports: ["Feature"] },
    { name: "Core", imports: [] },
  ]);
  await app.close();
});

test("createApp accepts logger: false to explicitly disable logging (aligned with HttpFactory.create)", async () => {
  const app = createApp(defineModule({ name: "SilentRoot" }), { logger: false });
  await app.init();
  expect(app.logger.level).toBe("silent");
  await app.close();
});
