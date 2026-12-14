import { expect, test } from "bun:test";
import {
  ApplicationStateError,
  createApp,
  createToken,
  defineModule,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ScopeViolationError,
} from "../index.ts";

test("scoped instances require a context and are reused within it; transients are always new", async () => {
  let scopedCalls = 0,
    transientCalls = 0;
  const SCOPED = createToken<object>("scoped");
  const TRANSIENT = createToken<object>("transient");
  const app = createApp({
    providers: [
      { provide: SCOPED, scope: "scoped", useFactory: () => ({ n: ++scopedCalls }) },
      { provide: TRANSIENT, scope: "transient", useFactory: () => ({ n: ++transientCalls }) },
    ],
  });
  await app.init();
  await expect(app.resolve(SCOPED)).rejects.toBeInstanceOf(ScopeViolationError);

  const first = app.createScope("request");
  const second = app.createScope();
  expect(first.kind).toBe("request");
  expect(second.kind).toBe("custom");
  expect(first.id).not.toBe(second.id);

  const [a, b] = await Promise.all([first.resolve(SCOPED), first.resolve(SCOPED)]);
  const other = await second.resolve(SCOPED);
  expect(a).toBe(b);
  expect(other).not.toBe(a);
  expect(scopedCalls).toBe(2);

  const [t1, t2] = await Promise.all([first.resolve(TRANSIENT), first.resolve(TRANSIENT)]);
  expect(t1).not.toBe(t2);
  expect(transientCalls).toBe(2);
  await expect(app.resolve(TRANSIENT)).rejects.toBeInstanceOf(ScopeViolationError);
  expect(transientCalls).toBe(2);

  await first.dispose();
  await first.dispose();
  await expect(first.resolve(SCOPED)).rejects.toBeInstanceOf(ScopeViolationError);
  await second.dispose();
  await app.close();
});

test("disposable transients and aliases require an owner before the factory runs", async () => {
  let created = 0,
    disposed = 0;
  const root = defineModule({
    providers: [
      {
        provide: "resource",
        scope: "transient",
        useFactory: () => {
          created++;
          return {
            dispose() {
              disposed++;
            },
          };
        },
      },
      { provide: "alias", useAlias: "resource" },
    ],
  });
  const app = createApp(root);
  try {
    await app.init();
    await expect(app.resolve("resource")).rejects.toBeInstanceOf(ScopeViolationError);
    await expect(app.module(root).resolve("alias")).rejects.toBeInstanceOf(ScopeViolationError);
    expect(created).toBe(0);
    {
      await using scope = app.createScope();
      await scope.resolve("alias");
    }
    expect(disposed).toBe(1);
  } finally {
    await app.close();
  }
  expect(disposed).toBe(1);
});

test("scope disposal releases only its own instances in reverse creation order", async () => {
  const disposed: string[] = [];
  const A = createToken<object>("a");
  const B = createToken<object>("b");
  const app = createApp({
    providers: [
      {
        provide: A,
        scope: "scoped",
        useFactory: () => ({
          dispose: () => {
            disposed.push("a");
          },
        }),
      },
      {
        provide: B,
        scope: "scoped",
        inject: [A],
        useFactory: () => ({
          dispose: () => {
            disposed.push("b");
          },
        }),
      },
      {
        provide: "singleton",
        useFactory: () => ({
          dispose: () => {
            disposed.push("singleton");
          },
        }),
      },
    ],
  });
  await app.init();
  const scope = app.createScope();
  await scope.resolve(B);
  await scope.dispose();
  expect(disposed).toEqual(["b", "a"]);

  const reopened = app.createScope();
  await reopened.resolve(B);
  await reopened.dispose();
  expect(disposed).toEqual(["b", "a", "b", "a"]);

  await app.close();
  expect(disposed).toEqual(["b", "a", "b", "a", "singleton"]);
});

test("scope disposal waits for in-flight creations and close disposes open scopes", async () => {
  const gate = Promise.withResolvers<void>();
  const RESOURCE = createToken<object>("resource");
  const disposed: string[] = [];
  const app = createApp({
    providers: [
      {
        provide: RESOURCE,
        scope: "scoped",
        useFactory: async () => {
          await gate.promise;
          return {
            dispose: () => {
              disposed.push("scoped");
            },
          };
        },
      },
    ],
  });
  await app.init();
  const scope = app.createScope("job");
  const pending = scope.resolve(RESOURCE);
  const disposing = scope.dispose();
  let finished = false;
  void disposing.then(() => {
    finished = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(finished).toBe(false);
  gate.resolve();
  await pending;
  await disposing;
  expect(finished).toBe(true);
  expect(disposed).toEqual(["scoped"]);

  const open = app.createScope();
  await open.resolve(RESOURCE);
  await app.close();
  expect(disposed).toEqual(["scoped", "scoped"]);
});

test("scope resolution returns a rejected promise for missing tokens", async () => {
  const app = createApp({});
  await app.init();
  const scope = app.createScope();
  await expect(scope.resolve("missing")).rejects.toBeInstanceOf(ProviderNotFoundError);
  await scope.dispose();
  await app.close();
});

test("scoped first resolution is deduplicated and retries after a failure", async () => {
  let attempts = 0;
  const RESOURCE = createToken<object>("resource");
  const app = createApp({
    providers: [
      {
        provide: RESOURCE,
        scope: "scoped",
        useFactory: async () => {
          attempts++;
          await Promise.resolve();
          if (attempts === 1) throw new Error("retry");
          return {};
        },
      },
    ],
  });
  await app.init();
  const scope = app.createScope();
  await expect(Promise.all([scope.resolve(RESOURCE), scope.resolve(RESOURCE)])).rejects.toThrow(
    "retry",
  );
  const [a, b] = await Promise.all([scope.resolve(RESOURCE), scope.resolve(RESOURCE)]);
  expect(a).toBe(b);
  expect(attempts).toBe(2);
  await scope.dispose();
  await app.close();
});

test("module refs create scopes with module visibility and disposal ownership", async () => {
  const PRIVATE = createToken<{ id: number }>("private");
  const SCOPED = createToken<object>("scoped");
  const disposed: string[] = [];
  const feature = defineModule({
    name: "Feature",
    providers: [
      { provide: PRIVATE, useValue: { id: 1 } },
      {
        provide: SCOPED,
        scope: "scoped",
        inject: [PRIVATE],
        useFactory: (config: { id: number }) => ({
          config,
          dispose() {
            disposed.push("scoped");
          },
        }),
      },
    ],
  });
  const app = createApp({ name: "Root", imports: [feature] });
  await app.init();
  const ref = app.module(feature);
  const first = ref.createScope();
  expect(first.kind).toBe("request");
  const a = await first.resolve(SCOPED);
  const b = await first.resolve(SCOPED);
  expect(a).toBe(b);
  expect(a).toMatchObject({ config: { id: 1 } });
  await expect(app.resolve(SCOPED)).rejects.toBeInstanceOf(ProviderNotExportedError);
  await expect(first.resolve("missing")).rejects.toMatchObject({
    name: "ProviderNotFoundError",
    message: expect.stringContaining("Feature"),
  });

  const second = ref.createScope("job");
  expect(second.kind).toBe("job");
  expect(await second.resolve(SCOPED)).not.toBe(a);
  await first.dispose();
  expect(disposed).toEqual(["scoped"]);
  await app.close();
  expect(disposed).toEqual(["scoped", "scoped"]);
  expect(() => ref.createScope()).toThrow(ApplicationStateError);
});

test("the same token in different modules gets separate module-scoped instances", async () => {
  const TOKEN = createToken<object>("token");
  const feature = (name: string, value: number) =>
    defineModule({
      name,
      providers: [{ provide: TOKEN, scope: "scoped", useFactory: () => ({ value }) }],
    });
  const left = feature("Left", 1),
    right = feature("Right", 2);
  const app = createApp({ name: "Root", imports: [left, right] });
  await app.init();
  const leftScope = app.module(left).createScope();
  const rightScope = app.module(right).createScope();
  expect(await leftScope.resolve(TOKEN)).toEqual({ value: 1 });
  expect(await rightScope.resolve(TOKEN)).toEqual({ value: 2 });
  await leftScope.dispose();
  await rightScope.dispose();
  await app.close();
});

test("scope disposal failures are aggregated, and app close still reports them", async () => {
  const RESOURCE = createToken<object>("resource");
  const broken = createApp({
    providers: [
      {
        provide: RESOURCE,
        scope: "scoped",
        useFactory: () => ({
          dispose() {
            throw new Error("dispose failed");
          },
        }),
      },
    ],
  });
  await broken.init();
  const scope = broken.createScope();
  await scope.resolve(RESOURCE);
  await expect(scope.dispose()).rejects.toBeInstanceOf(AggregateError);
  await broken.close();

  const onClose = createApp({
    providers: [
      {
        provide: RESOURCE,
        scope: "scoped",
        useFactory: () => ({
          dispose() {
            throw new Error("dispose failed");
          },
        }),
      },
    ],
  });
  await onClose.init();
  const open = onClose.createScope();
  await open.resolve(RESOURCE);
  await expect(onClose.close()).rejects.toBeInstanceOf(AggregateError);
  expect(onClose.state).toBe("stopped");
  await expect(open.resolve(RESOURCE)).rejects.toBeInstanceOf(ScopeViolationError);
});

test("singleton dependence on scoped providers is rejected at compile time through aliases", async () => {
  const SCOPED = createToken<object>("scoped");
  const app = createApp({
    name: "Root",
    providers: [
      { provide: SCOPED, scope: "scoped", useFactory: () => ({}) },
      { provide: "alias", useAlias: SCOPED },
      { provide: "singleton", inject: ["alias"], useFactory: () => 1 },
    ],
  });
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "ScopeViolationError",
      message: expect.stringMatching(/Root\.singleton.*scoped.*Root\.alias/s),
    });
  } finally {
    await app.close();
  }
});

test("ScopeContext supports Symbol.asyncDispose and disposes standard disposable scoped instances", async () => {
  const events: string[] = [];
  const SYNC_SCOPED = createToken<object>("sync-scoped");
  const ASYNC_SCOPED = createToken<object>("async-scoped");
  const app = createApp({
    providers: [
      {
        provide: SYNC_SCOPED,
        scope: "scoped",
        useFactory: () => ({
          [Symbol.dispose]() {
            events.push("sync");
          },
        }),
      },
      {
        provide: ASYNC_SCOPED,
        scope: "scoped",
        useFactory: () => ({
          async [Symbol.asyncDispose]() {
            events.push("async");
          },
        }),
      },
    ],
  });
  await app.init();
  let scopeRef: ReturnType<typeof app.createScope> | undefined;
  {
    await using scope = app.createScope("request");
    scopeRef = scope;
    await scope.resolve(SYNC_SCOPED);
    await scope.resolve(ASYNC_SCOPED);
  }
  expect(events).toEqual(["async", "sync"]);
  await expect(scopeRef!.resolve(SYNC_SCOPED)).rejects.toBeInstanceOf(ScopeViolationError);
  await app.close();
});
