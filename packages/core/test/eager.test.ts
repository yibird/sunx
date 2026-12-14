import { expect, test } from "bun:test";
import { createApp, createToken, ProviderCreationError, ProviderNotFoundError } from "../index.ts";

test("eager async factories are awaited during init and reused", async () => {
  let calls = 0;
  const RESOURCE = createToken<object>("resource");
  const app = createApp({
    providers: [
      {
        provide: RESOURCE,
        useFactory: async () => {
          calls++;
          return { ready: true };
        },
      },
    ],
  });
  await app.init();
  expect(calls).toBe(1);
  expect(await app.resolve(RESOURCE)).toEqual({ ready: true });
  expect(await app.resolve(RESOURCE)).toBe(await app.resolve(RESOURCE));
  expect(calls).toBe(1);
  await app.close();
});

test("an eager async failure aborts init and rolls back earlier instances", async () => {
  let disposed = 0;
  const EARLY = createToken<object>("early");
  const FAILING = createToken<object>("failing");
  const app = createApp({
    providers: [
      {
        provide: EARLY,
        useFactory: () => ({
          dispose: () => {
            disposed++;
          },
        }),
      },
      {
        provide: FAILING,
        useFactory: async () => {
          throw new Error("async failed");
        },
      },
    ],
  });
  try {
    await expect(app.init()).rejects.toBeInstanceOf(ProviderCreationError);
    expect(app.state).toBe("failed");
    expect(disposed).toBe(1);
  } finally {
    await app.close();
  }
});

test("eager providers fall back to the async path for transient and lazy dependencies", async () => {
  const TRANSIENT = createToken<object>("transient");
  const LAZY = createToken<object>("lazy");
  let transientCalls = 0,
    lazyCalls = 0;
  const app = createApp({
    providers: [
      { provide: TRANSIENT, scope: "transient", useFactory: () => ({ id: ++transientCalls }) },
      { provide: LAZY, eager: false, useFactory: () => ({ id: ++lazyCalls }) },
      {
        provide: "with-transient",
        inject: [TRANSIENT],
        useFactory: (value: object) => ({ value }),
      },
      { provide: "with-lazy", inject: [LAZY], useFactory: (value: object) => ({ value }) },
    ],
  });
  await app.init();
  expect(transientCalls).toBe(1);
  expect(lazyCalls).toBe(1);
  expect(await app.resolve("with-transient")).toEqual({ value: { id: 1 } });
  expect(await app.resolve("with-lazy")).toEqual({ value: { id: 1 } });
  await app.close();
});

test("async lazy and transient factories use the synchronous dependency assembly path", async () => {
  const READY = createToken<number>("ready");
  const MISSING = createToken<string>("missing");
  const LAZY = createToken<object>("lazy");
  const TRANSIENT = createToken<object>("transient");
  const app = createApp({
    providers: [
      { provide: READY, useValue: 1 },
      {
        provide: LAZY,
        eager: false,
        inject: [READY, { token: MISSING, optional: true }],
        useFactory: async (ready: number, missing?: string) => ({ ready, missing }),
      },
      { provide: TRANSIENT, scope: "transient", useFactory: async () => ({ fresh: true }) },
    ],
  });
  await app.init();
  expect(await app.resolve(LAZY)).toEqual({ ready: 1, missing: undefined });
  const scope = app.createScope();
  const first = await scope.resolve(TRANSIENT);
  const second = await scope.resolve(TRANSIENT);
  await scope.dispose();
  expect(first).not.toBe(second);
  await app.close();
});

test("an async transient failure propagates as a provider creation error", async () => {
  const TRANSIENT = createToken<object>("transient");
  const app = createApp({
    providers: [
      {
        provide: TRANSIENT,
        scope: "transient",
        useFactory: async () => {
          throw new Error("transient failed");
        },
      },
    ],
  });
  await app.init();
  await expect(app.createScope().resolve(TRANSIENT)).rejects.toBeInstanceOf(ProviderCreationError);
  await app.close();
});

test("the async fallback only waits for pending dependencies", async () => {
  const READY = createToken<number>("ready");
  const PENDING = createToken<number>("pending");
  const MISSING = createToken<string>("missing");
  const app = createApp({
    providers: [
      { provide: READY, useValue: 1 },
      { provide: PENDING, eager: false, useFactory: async () => 2 },
      {
        provide: "target",
        eager: false,
        inject: [READY, { token: MISSING, optional: true }, PENDING],
        useFactory: (ready: number, missing: string | undefined, pending: number) => ({
          ready,
          missing,
          pending,
        }),
      },
    ],
  });
  await app.init();
  expect(await app.resolve("target")).toEqual({ ready: 1, missing: undefined, pending: 2 });
  await app.close();
});

test("missing tokens are returned as rejections, not synchronous throws", async () => {
  const app = createApp({});
  await app.init();
  let promise: Promise<unknown> | undefined;
  expect(() => {
    promise = app.resolve("missing");
  }).not.toThrow();
  await expect(promise!).rejects.toBeInstanceOf(ProviderNotFoundError);
  await app.close();
});
