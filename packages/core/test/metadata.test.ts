import { expect, test } from "bun:test";
import { createApp, DEPENDENCIES_METADATA } from "../index.ts";

const version1 = (dependencies: unknown) => ({ version: 1, dependencies });
const token = (index: number) => ({ kind: "token", index, token: "dependency" });
const malformed: [string, unknown, string][] = [
  ["null metadata", null, "version"],
  ["missing dependencies", { version: 1 }, "dependencies array"],
  ["invalid dependency list", version1({}), "dependencies array"],
  ["missing descriptor", version1([null]), "parameter index"],
  ["fractional index", version1([token(0.5)]), "parameter index"],
  ["negative index", version1([token(-1)]), "parameter index"],
  ["gap in indices", version1([token(1)]), "parameter index"],
  ["repeated index", version1([token(0), token(0)]), "parameter index"],
  ["invalid token", version1([{ ...token(0), token: {} }]), "descriptor at parameter 0"],
  ["unknown kind", version1([{ ...token(0), kind: "other" }]), "descriptor at parameter 0"],
  [
    "incomplete unresolved descriptor",
    version1([{ kind: "unresolved", index: 0, reason: "interface" }]),
    "descriptor at parameter 0",
  ],
];
test.each(malformed)(
  "init rejects %s without constructing an instance",
  async (_, payload, detail) => {
    let calls = 0;
    class Service {
      constructor() {
        calls++;
      }
    }
    Object.defineProperty(Service, DEPENDENCIES_METADATA, { value: () => payload });
    const app = createApp({ name: "Feature", providers: [Service] });
    try {
      await expect(app.init()).rejects.toMatchObject({
        name: "DependencyMetadataError",
        message: expect.stringContaining(detail),
      });
      expect(calls).toBe(0);
    } finally {
      await app.close();
    }
  },
);

test("a thunk throwing during compilation preserves the cause, class and module", async () => {
  const cause = new ReferenceError("not initialized");
  class Client {}
  Object.defineProperty(Client, DEPENDENCIES_METADATA, {
    value: () => {
      throw cause;
    },
  });
  const app = createApp({ name: "Store", providers: [Client] });
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "DependencyMetadataError",
      cause,
      message: expect.stringMatching(/Client.*Store/),
    });
  } finally {
    await app.close();
  }
});

test("neither an inherited thunk nor Function.length of zero stands in for own metadata", async () => {
  class Parent {}
  Object.defineProperty(Parent, DEPENDENCIES_METADATA, { value: () => version1([]) });
  class Child extends Parent {
    constructor(readonly dep = "default") {
      super();
    }
  }
  const app = createApp({ providers: [Child] });
  try {
    expect(Child.length).toBe(0);
    await expect(app.init()).rejects.toMatchObject({
      name: "DependencyMetadataError",
      message: expect.stringMatching(/Child.*preload/),
    });
  } finally {
    await app.close();
  }
});

test("metadata cannot omit a required constructor parameter", async () => {
  class Client {
    constructor(readonly required: string) {}
  }
  Object.defineProperty(Client, DEPENDENCIES_METADATA, { value: () => version1([]) });
  const app = createApp({ providers: [Client] });
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "DependencyMetadataError",
      message: expect.stringContaining("missing required constructor parameters"),
    });
  } finally {
    await app.close();
  }
});

test("metadata is read once per class per application; explicit indices set argument order", async () => {
  let reads = 0;
  class Pair {
    constructor(
      readonly left: string,
      readonly right: string,
    ) {}
  }
  Object.defineProperty(Pair, DEPENDENCIES_METADATA, {
    value: () => {
      reads++;
      return version1([
        { ...token(1), token: "r" },
        { ...token(0), token: "l" },
      ]);
    },
  });
  const app = createApp({
    providers: [
      Pair,
      { provide: "other", useClass: Pair },
      { provide: "l", useValue: "left" },
      { provide: "r", useValue: "right" },
    ],
  });
  try {
    await app.init();
    expect(reads).toBe(1);
    const pair = await app.resolve(Pair);
    expect(pair).toMatchObject({ left: "left", right: "right" });
    expect(await app.resolve("other")).not.toBe(pair);
    expect(reads).toBe(1);
  } finally {
    await app.close();
  }
});
