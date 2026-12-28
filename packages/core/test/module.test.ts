import { expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  type ModuleDefinition,
  type Provider,
} from "../index.ts";

const invalidProviders: [string, unknown, string][] = [
  ["non-provider", null, "token"],
  ["object token", { provide: {}, useValue: 1 }, "token"],
  ["missing recipe", { provide: "p" }, "exactly one"],
  ["multiple recipes", { provide: "p", useValue: undefined, useAlias: "q" }, "exactly one"],
  ["invalid scope", { provide: "p", useFactory: () => 1, scope: "request" }, "scope must be"],
  [
    "scope on a value",
    { provide: "p", useValue: 1, scope: "scoped" },
    "only supported on class and factory",
  ],
  ["inject on a value", { provide: "p", useValue: 1, inject: [] }, "inject is only supported"],
  ["eager on a value", { provide: "p", useValue: 1, eager: false }, "eager is only supported"],
  [
    "eager on a scoped provider",
    { provide: "p", scope: "scoped", useFactory: () => 1, eager: true },
    "eager is only supported on singleton",
  ],
  [
    "non-boolean eager",
    { provide: "p", useFactory: () => 1, eager: "yes" },
    "eager must be a boolean",
  ],
  ["non-constructible class", { provide: "p", useClass: () => 1 }, "constructor"],
  ["invalid alias token", { provide: "p", useAlias: 123 }, "alias token"],
  ["non-callable factory", { provide: "p", useFactory: 1 }, "factory function"],
  ["sparse inject list", { provide: "p", useFactory: () => 1, inject: Array(1) }, "only tokens"],
  [
    "invalid optional dependency",
    { provide: "p", useFactory: () => 1, inject: [{ token: "q", optional: false }] },
    "only tokens or optional dependencies",
  ],
  ["missing factory argument", { provide: "p", useFactory: (x: number) => x }, "missing inject"],
  [
    "missing class argument",
    {
      provide: "p",
      useClass: class {
        constructor(_a: string, _b: string) {}
      },
      inject: ["a"],
    },
    "missing inject",
  ],
];
test.each(invalidProviders)("init rejects %s", async (_, raw, detail) => {
  const app = createApp({ name: "Feature", providers: [raw as Provider] });
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "ProviderRegistrationError",
      message: expect.stringContaining(detail),
    });
    expect(app.state).toBe("failed");
  } finally {
    await app.close();
  }
});

const invalidModules: [string, unknown, string][] = [
  ["array definition", [], "module definition"],
  ["non-string name", { name: 7 }, "name"],
  ["invalid imports", { imports: {} }, "imports array"],
  ["invalid providers", { providers: "service" }, "providers array"],
  ["invalid exports", { exports: {} }, "exports array"],
];
test.each(invalidModules)("init rejects module with %s", async (_, raw, detail) => {
  const app = createApp(raw as ModuleDefinition);
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "ModuleDefinitionError",
      message: expect.stringContaining(detail),
    });
  } finally {
    await app.close();
  }
});

test("token identity, not the description, determines duplicate registration", async () => {
  const a = createToken<number>("config"),
    b = createToken<number>("config");
  const providers = [
    { provide: a, useValue: 0 },
    { provide: b, useValue: 2 },
  ];
  const valid = createApp({ providers });
  const duplicate = createApp({ providers: [...providers, { provide: a, useValue: 3 }] });
  try {
    await valid.init();
    expect(await valid.resolve(a)).toBe(0);
    expect(await valid.resolve(b)).toBe(2);
    await expect(duplicate.init()).rejects.toMatchObject({
      name: "ProviderRegistrationError",
      message: expect.stringContaining("config"),
    });
  } finally {
    await Promise.all([valid.close(), duplicate.close()]);
  }
});

test("a diamond import shares the declaring module, even if module names coincide", async () => {
  const shared = { source: "shared" };
  let calls = 0;
  const base = defineModule({
    name: "Base",
    providers: [
      {
        provide: "private",
        useFactory: () => {
          calls++;
          return shared;
        },
      },
    ],
    exports: ["private"],
  });
  const consumer = (name: string) =>
    defineModule({
      name: "Consumer",
      imports: [base],
      providers: [{ provide: name, useAlias: "private" }],
      exports: [name],
    });
  const app = createApp({
    imports: [consumer("left"), consumer("right")],
    providers: [{ provide: "private", useValue: "root" }],
  });
  try {
    await app.init();
    expect(calls).toBe(1);
    const [left, right] = await Promise.all([app.resolve("left"), app.resolve("right")]);
    expect(left).toBe(shared);
    expect(right).toBe(left);
    expect(await app.resolve("private")).toBe("root");
    expect(calls).toBe(1);
  } finally {
    await app.close();
  }
});

test("conflicting imports require a local binding; listing the same import twice is unambiguous", async () => {
  const feature = (name: string) =>
    defineModule({ name, providers: [{ provide: "store", useValue: name }], exports: ["store"] });
  const first = feature("First"),
    second = feature("Second");
  const ambiguous = createApp({ name: "Root", imports: [first, second] });
  const repeated = createApp({ imports: [first, first] });
  const local = createApp({
    imports: [first, second],
    providers: [{ provide: "store", useValue: "local" }],
  });
  try {
    await expect(ambiguous.init()).rejects.toMatchObject({
      name: "ModuleDefinitionError",
      message: expect.stringMatching(/store.*Root.*First.*Second/),
    });
    await Promise.all([repeated.init(), local.init()]);
    expect(await repeated.resolve("store")).toBe("First");
    expect(await local.resolve("store")).toBe("local");
  } finally {
    await Promise.all([ambiguous.close(), repeated.close(), local.close()]);
  }
});

test("a module can explicitly re-export an imported token without creating a new instance", async () => {
  const shared = { source: "database" };
  const database = defineModule({
    name: "Database",
    providers: [{ provide: "connection", useValue: shared }],
    exports: ["connection"],
  });
  const bridge = defineModule({ name: "Bridge", imports: [database], exports: ["connection"] });
  const app = createApp({ name: "Root", imports: [bridge] });
  try {
    await app.init();
    expect(await app.resolve("connection")).toBe(shared);
  } finally {
    await app.close();
  }

  const broken = createApp({
    name: "Broken",
    imports: [bridge],
    providers: [{ provide: "own", useValue: 1 }],
    exports: ["absent"],
  });
  await expect(broken.init()).rejects.toMatchObject({
    name: "ModuleDefinitionError",
    message: expect.stringContaining("absent"),
  });
  await broken.close();
});

test("a module can re-export every export of an imported module", async () => {
  const feature = defineModule({
    name: "Feature",
    providers: [
      { provide: "left", useValue: 1 },
      { provide: "right", useValue: 2 },
    ],
    exports: ["left", "right"],
  });
  const facade = defineModule({ name: "Facade", imports: [feature], exports: [feature] });
  const app = createApp({ name: "Root", imports: [facade] });
  try {
    await app.init();
    expect(app.get("left")).toBe(1);
    expect(app.get("right")).toBe(2);
  } finally {
    await app.close();
  }

  const unimported = defineModule({
    name: "Other",
    providers: [{ provide: "x", useValue: 1 }],
    exports: ["x"],
  });
  const invalid = createApp({ name: "Broken", exports: [unimported] });
  await expect(invalid.init()).rejects.toMatchObject({
    name: "ModuleDefinitionError",
    message: expect.stringContaining("re-export a module it imports"),
  });
  await invalid.close();

  const malformed = createApp({ name: "Malformed", exports: [42 as never] });
  await expect(malformed.init()).rejects.toMatchObject({
    name: "ModuleDefinitionError",
    message: expect.stringContaining("tokens or imported modules"),
  });
  await malformed.close();
});

test("a missing dependency is diagnosed at init with its full alias path", async () => {
  const app = createApp({
    name: "Root",
    providers: [
      { provide: "service", useAlias: "client" },
      { provide: "client", useAlias: "port" },
    ],
  });
  try {
    await expect(app.init()).rejects.toMatchObject({
      name: "ProviderNotFoundError",
      message: expect.stringMatching(/Root\.service\s+-> Root\.client\s+-> Root\.port/),
    });
  } finally {
    await app.close();
  }
});

test("ProviderNotFoundError hints when the token is exported or defined in another module", async () => {
  const AUTH_SVC = createToken<string>("AuthService");
  const PRIVATE_SVC = createToken<string>("PrivateService");

  const authMod = defineModule({
    name: "AuthModule",
    providers: [
      { provide: AUTH_SVC, useValue: "auth" },
      { provide: PRIVATE_SVC, useValue: "secret" },
    ],
    exports: [AUTH_SVC],
  });

  const missingImport = defineModule({
    name: "HttpAuthModule",
    providers: [{ provide: "mw", inject: [AUTH_SVC], useFactory: (a: string) => a }],
  });

  const appExported = createApp({
    name: "Root",
    imports: [authMod, missingImport],
  });
  try {
    await expect(appExported.init()).rejects.toMatchObject({
      name: "ProviderNotFoundError",
      message: expect.stringContaining(
        'Hint: "AuthService" is exported by module "AuthModule". Import it into "HttpAuthModule" or configure it with { global: true }.',
      ),
    });
  } finally {
    await appExported.close();
  }

  const missingPrivate = defineModule({
    name: "ConsumerModule",
    providers: [{ provide: "usePrivate", inject: [PRIVATE_SVC], useFactory: (p: string) => p }],
  });
  const appPrivate = createApp({
    name: "Root",
    imports: [authMod, missingPrivate],
  });
  try {
    await expect(appPrivate.init()).rejects.toMatchObject({
      name: "ProviderNotFoundError",
      message: expect.stringContaining(
        'Hint: "PrivateService" is registered privately in module "AuthModule".',
      ),
    });
  } finally {
    await appPrivate.close();
  }
});
