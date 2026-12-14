import { expect, test } from "bun:test";
import { createApp, createToken, defineModule, ProviderCreationError } from "../index.ts";

const MISSING = createToken<string>("missing");

test("optional factory dependencies resolve undefined when missing or not exported", async () => {
  const app = createApp({
    providers: [
      {
        provide: "service",
        inject: [{ token: MISSING, optional: true }],
        useFactory: (missing: unknown) => ({ missing }),
      },
    ],
  });
  await app.init();
  expect(await app.resolve("service")).toEqual({ missing: undefined });
  await app.close();

  const hidden = createApp({
    name: "Root",
    imports: [defineModule({ providers: [{ provide: "private", useValue: 1 }] })],
    providers: [
      {
        provide: "service",
        inject: [{ token: "private", optional: true }],
        useFactory: (value: unknown) => value,
      },
    ],
  });
  await hidden.init();
  expect(await hidden.resolve("service")).toBeUndefined();
  await hidden.close();
});

test("optional dependencies pass through when present", async () => {
  const app = createApp({
    providers: [
      { provide: "port", useValue: 5432 },
      {
        provide: "service",
        inject: [{ token: "port", optional: true }],
        useFactory: (port: number) => port,
      },
    ],
  });
  await app.init();
  expect(await app.resolve("service")).toBe(5432);
  await app.close();
});

test("class providers can declare an optional missing parameter without Transform", async () => {
  class Client {
    constructor(
      readonly endpoint: string,
      readonly port: unknown,
    ) {}
  }
  const app = createApp({
    providers: [
      { provide: "endpoint", useValue: "db" },
      {
        provide: Client,
        useClass: Client,
        inject: ["endpoint", { token: MISSING, optional: true }],
      },
    ],
  });
  await app.init();
  expect(await app.resolve(Client)).toMatchObject({ endpoint: "db", port: undefined });
  await app.close();
});

test("optional only suppresses availability; creation failures still propagate", async () => {
  const app = createApp({
    providers: [
      {
        provide: "broken",
        eager: false,
        useFactory: () => {
          throw new Error("offline");
        },
      },
      {
        provide: "service",
        eager: false,
        inject: [{ token: "broken", optional: true }],
        useFactory: (value: unknown) => value,
      },
    ],
  });
  await app.init();
  await expect(app.resolve("service")).rejects.toBeInstanceOf(ProviderCreationError);
  await app.close();
});

test("required missing dependencies still fail with their path", async () => {
  const app = createApp({
    name: "Root",
    providers: [{ provide: "service", inject: [MISSING], useFactory: (value: unknown) => value }],
  });
  await expect(app.init()).rejects.toMatchObject({
    name: "ProviderNotFoundError",
    message: expect.stringContaining("Root.service"),
  });
  await app.close();
});
