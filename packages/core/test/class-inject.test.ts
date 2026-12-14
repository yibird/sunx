import { expect, test } from "bun:test";
import { createApp, DEPENDENCIES_METADATA } from "../index.ts";

test("explicit class inject works without Transform metadata and preserves argument order", async () => {
  class Client {
    constructor(
      readonly endpoint: string,
      readonly port: number,
    ) {}
  }
  const app = createApp({
    providers: [
      { provide: "endpoint", useValue: "db" },
      { provide: "port", useValue: 5432 },
      { provide: Client, useClass: Client, inject: ["endpoint", "port"] },
    ],
  });
  await app.init();
  expect(await app.resolve(Client)).toMatchObject({ endpoint: "db", port: 5432 });
  await app.close();
});

test("explicit inject overrides Transform metadata", async () => {
  const PRIMARY = Symbol("primary");
  const SECONDARY = Symbol("secondary");
  class Service {
    constructor(readonly source: unknown) {}
  }
  Object.defineProperty(Service, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [{ kind: "token", index: 0, token: PRIMARY }] }),
  });
  const app = createApp({
    providers: [
      { provide: PRIMARY, useValue: "primary" },
      { provide: SECONDARY, useValue: "secondary" },
      { provide: Service, useClass: Service, inject: [SECONDARY] },
    ],
  });
  await app.init();
  expect(await app.resolve(Service)).toMatchObject({ source: "secondary" });
  await app.close();
});

test("classes with default parameters may receive explicit inject values", async () => {
  class Defaulted {
    constructor(readonly value = "default") {}
  }
  const app = createApp({
    providers: [
      { provide: "value", useValue: "explicit" },
      { provide: Defaulted, useClass: Defaulted, inject: ["value"] },
    ],
  });
  await app.init();
  expect(await app.resolve(Defaulted)).toMatchObject({ value: "explicit" });
  await app.close();
});

test("explicit inject validates missing and invalid entries", async () => {
  class Pair {
    constructor(
      readonly left: string,
      readonly right: string,
    ) {}
  }
  const missing = createApp({ providers: [{ provide: Pair, useClass: Pair, inject: ["left"] }] });
  await expect(missing.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringContaining("missing inject tokens"),
  });
  await missing.close();

  const invalid = createApp({
    providers: [{ provide: Pair, useClass: Pair, inject: ["left", {} as never, "right"] }],
  });
  await expect(invalid.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringContaining("optional dependencies"),
  });
  await invalid.close();
});
