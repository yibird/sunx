import { expect, test } from "bun:test";
import {
  ApplicationStateError,
  createApp,
  createToken,
  ProviderCreationError,
  ProviderNotReadyError,
  ProviderNotFoundError,
  ScopeViolationError,
} from "../index.ts";

test("app.get reads settled values and singletons without creating promises", async () => {
  const VALUE = createToken<{ id: number }>("value");
  const SINGLETON = createToken<object>("singleton");
  const value = { id: 1 };
  let calls = 0;
  const app = createApp({
    providers: [
      { provide: VALUE, useValue: value },
      {
        provide: SINGLETON,
        useFactory: () => {
          calls++;
          return {};
        },
      },
    ],
  });
  expect(() => app.get(VALUE)).toThrow(ApplicationStateError);
  await app.init();
  expect(app.get(VALUE)).toBe(value);
  expect(app.get(VALUE)).toBe(value);
  expect(app.get(SINGLETON)).toBe(app.get(SINGLETON));
  expect(calls).toBe(1);
  await app.close();
  expect(() => app.get(VALUE)).toThrow(ApplicationStateError);
});

test("app.get creates a lazy synchronous singleton and its dependencies on demand", async () => {
  const DEPENDENCY = createToken<string>("dependency");
  const LAZY = createToken<{ dependency: string }>("lazy");
  let calls = 0;
  const app = createApp({
    providers: [
      { provide: DEPENDENCY, useValue: "dependency" },
      {
        provide: LAZY,
        eager: false,
        inject: [DEPENDENCY],
        useFactory: (dependency: string) => {
          calls++;
          return { dependency };
        },
      },
    ],
  });
  await app.init();
  expect(calls).toBe(0);
  const first = app.get(LAZY);
  expect(first).toEqual({ dependency: "dependency" });
  expect(app.get(LAZY)).toBe(first);
  expect(calls).toBe(1);
  await app.close();
});

test("app.get reports pending async creation while resolve completes it", async () => {
  const gate = Promise.withResolvers<void>();
  const ASYNC = createToken<object>("async");
  let calls = 0;
  const app = createApp({
    providers: [
      {
        provide: ASYNC,
        eager: false,
        useFactory: async () => {
          calls++;
          await gate.promise;
          return { ready: true };
        },
      },
    ],
  });
  await app.init();
  expect(() => app.get(ASYNC)).toThrow(ProviderNotReadyError);
  expect(() => app.get(ASYNC)).toThrow(ProviderNotReadyError);
  expect(calls).toBe(1);
  gate.resolve();
  const value = await app.resolve(ASYNC);
  expect(value).toEqual({ ready: true });
  expect(app.get(ASYNC)).toBe(value);
  expect(calls).toBe(1);
  await app.close();
});

test("a failed async creation started by get is cleaned up and can be retried", async () => {
  const RESOURCE = createToken<object>("resource");
  let attempts = 0;
  const app = createApp({
    providers: [
      {
        provide: RESOURCE,
        eager: false,
        useFactory: async () => {
          attempts++;
          if (attempts === 1) throw new Error("first failure");
          return { attempt: attempts };
        },
      },
    ],
  });
  await app.init();
  expect(() => app.get(RESOURCE)).toThrow(ProviderNotReadyError);
  await expect(app.resolve(RESOURCE)).rejects.toBeInstanceOf(ProviderCreationError);
  const value = await app.resolve(RESOURCE);
  expect(value).toEqual({ attempt: 2 });
  expect(app.get(RESOURCE)).toBe(value);
  await app.close();
});

test("app.get rejects scoped, transient, aliased scoped and unknown tokens", async () => {
  const SCOPED = createToken<object>("scoped");
  const TRANSIENT = createToken<object>("transient");
  const app = createApp({
    name: "Root",
    providers: [
      { provide: SCOPED, scope: "scoped", useFactory: () => ({}) },
      { provide: TRANSIENT, scope: "transient", useFactory: () => ({}) },
      { provide: "aliased", useAlias: SCOPED },
    ],
  });
  await app.init();
  expect(() => app.get(SCOPED)).toThrow(ScopeViolationError);
  expect(() => app.get("aliased")).toThrow(ScopeViolationError);
  expect(() => app.get(TRANSIENT)).toThrow(ProviderNotReadyError);
  expect(() => app.get("missing")).toThrow(ProviderNotFoundError);
  await app.close();
});

test("module refs expose the same synchronous read for their visible providers", async () => {
  const SINGLETON = createToken<object>("singleton");
  const SCOPED = createToken<object>("scoped");
  const feature = {
    name: "Feature",
    providers: [
      { provide: SINGLETON, useFactory: () => ({}) },
      { provide: SCOPED, scope: "scoped", useFactory: () => ({}) },
    ],
  } as const;
  const app = createApp({ name: "Root", imports: [feature] });
  await app.init();
  const ref = app.module(feature);
  expect(ref.get(SINGLETON)).toBe(ref.get(SINGLETON));
  expect(() => ref.get(SCOPED)).toThrow(ScopeViolationError);
  await app.close();
});
