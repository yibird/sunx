import { expect, test } from "bun:test";
import {
  CircularDependencyError,
  createApp,
  createToken,
  defineModule,
  inject,
  InjectionContextError,
  ProviderCreationError,
  ProviderNotReadyError,
  ScopeViolationError,
} from "../index.ts";

const key = Symbol.for("sunx:deps");
function metadata(type: Function) {
  Object.defineProperty(type, key, { value: () => ({ version: 1, dependencies: [] }) });
}

test("inject() reads private tokens from the declaring module during construction", async () => {
  const CONFIG = createToken<{ name: string }>("config");
  class Service {
    readonly config = inject(CONFIG);
  }
  metadata(Service);
  const feature = defineModule({
    name: "Feature",
    providers: [{ provide: CONFIG, useValue: { name: "feature" } }, Service],
    exports: [Service],
  });
  const app = createApp({ imports: [feature] });
  await app.init();
  expect(app.get(Service).config).toEqual({ name: "feature" });
  await app.close();
});

test("inject() is only valid during container construction", () => {
  expect(() => inject(createToken("outside"))).toThrow(InjectionContextError);
});

test("inject() works during scoped construction with the active scope", async () => {
  const SCOPED = createToken<object>("scoped");
  class ScopedClient {
    readonly dependency = inject(SCOPED);
  }
  metadata(ScopedClient);
  const feature = defineModule({
    name: "Feature",
    providers: [
      { provide: SCOPED, scope: "scoped", useFactory: () => ({ value: 1 }) },
      { provide: ScopedClient, useClass: ScopedClient, scope: "scoped" },
    ],
    exports: [SCOPED, ScopedClient],
  });
  const app = createApp({ imports: [feature] });
  await app.init();
  const scope = app.createScope();
  const client = await scope.resolve(ScopedClient);
  expect(client.dependency).toBe(await scope.resolve(SCOPED));
  await scope.dispose();
  await app.close();
});

test("inject() of a transient or async value fails with a clear cause", async () => {
  const TRANSIENT = createToken<object>("transient");
  class WantsTransient {
    readonly dependency = inject(TRANSIENT);
  }
  metadata(WantsTransient);
  const transient = createApp({
    providers: [{ provide: TRANSIENT, scope: "transient", useFactory: () => ({}) }, WantsTransient],
  });
  await expect(transient.init()).rejects.toMatchObject({
    name: "ProviderCreationError",
    cause: expect.any(ProviderNotReadyError),
  });
  await transient.close();

  const TOKEN = createToken<string>("factory-token");
  const factory = createApp({
    providers: [
      { provide: TOKEN, useValue: "value" },
      { provide: "from-factory", useFactory: () => inject(TOKEN) },
    ],
  });
  await expect(factory.init()).rejects.toMatchObject({
    name: "ProviderCreationError",
    cause: expect.any(InjectionContextError),
  });
  await factory.close();
});

test("inject() reports missing scoped context and construction cycles", async () => {
  const SCOPED = createToken<object>("scoped");
  class WantsScoped {
    readonly dependency = inject(SCOPED);
  }
  metadata(WantsScoped);
  const scoped = createApp({
    providers: [{ provide: SCOPED, scope: "scoped", useFactory: () => ({}) }, WantsScoped],
  });
  await expect(scoped.init()).rejects.toMatchObject({
    name: "ProviderCreationError",
    cause: expect.any(ScopeViolationError),
  });
  await scoped.close();

  class SelfReferencing {
    readonly self = inject(SelfReferencing);
  }
  metadata(SelfReferencing);
  const cyclic = createApp({
    providers: [{ provide: SelfReferencing, useClass: SelfReferencing, eager: false }],
  });
  await cyclic.init();
  let failure: unknown;
  try {
    cyclic.get(SelfReferencing);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProviderCreationError);
  expect((failure as ProviderCreationError).cause).toBeInstanceOf(CircularDependencyError);
  await cyclic.close();
});

test("inject() supports lazy synchronous construction through app.get()", async () => {
  const TOKEN = createToken<string>("token");
  class LazyClient {
    readonly value = inject(TOKEN);
  }
  metadata(LazyClient);
  const app = createApp({
    providers: [
      { provide: TOKEN, useValue: "ready" },
      { provide: LazyClient, useClass: LazyClient, eager: false },
    ],
  });
  await app.init();
  expect(app.get(LazyClient).value).toBe("ready");
  await app.close();
});
